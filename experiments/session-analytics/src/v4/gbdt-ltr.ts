// Portable Gradient-Boosted Pairwise Learning-to-Rank (LambdaRank-style GBDT).
// Zero external ML or Node-only dependencies:
// - Trains compact shallow decision trees via histogrammed exact Newton steps
//   over pairwise logistic gradients weighted by |delta-NDCG| and signal confidence.
// - Never treats unobserved/interrupted items as negative dislike: uses explicit skips,
//   down-weighted shuffle skips, and mild exposure contrast items separately.
// - Produces tiny JSON artifacts (~15-45 KiB) with sub-millisecond deterministic inference.

import { roundNum } from '../../../../src/recommendation/v3/normalize.js';
import { buildEngineProfileV3 } from '../../../../src/recommendation/v3/profile-io.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicInteraction,
  IMusicSessionEvent,
} from '../../../../src/recommendation/v3/types.js';
import {
  extractMusicFeatureVector,
  MUSIC_FEATURE_NAMES,
  prepareMusicQueryContext,
  type TMusicFeatureGroup,
  buildFeatureMask,
} from './music-features.js';
import { buildAsOfCatalogIndex, retrieveMusicCandidates } from './retrieval.js';
import { SessionSequenceIndex, trainSessionSequenceModel } from './sequence-model.js';
import { classifyMusicSignal } from './signal-taxonomy.js';

export interface IGbdtTreeNode {
  /** Feature index (-1 indicates leaf) */
  f: number;
  /** Split threshold (unused on leaf) */
  t?: number;
  /** Left child index when x[f] <= t */
  l?: number;
  /** Right child index when x[f] > t */
  r?: number;
  /** Leaf score contribution */
  v?: number;
}

export interface IGbdtFeatureImportance {
  feature: string;
  gain: number;
  gainShare: number;
  splits: number;
}

export interface IGbdtModelArtifact {
  schemaVersion: 1;
  algorithm: 'v4-pairwise-gbdt-ltr';
  featureNames: string[];
  learningRate: number;
  baseScore: number;
  trees: IGbdtTreeNode[][];
  featureImportance: IGbdtFeatureImportance[];
  trainingSummary: {
    totalGroups: number;
    trainGroups: number;
    internalValGroups: number;
    bestIteration: number;
    bestValNdcgAt10: number;
  };
}

export interface ILtrGroupItem {
  features: Float64Array;
  /** Relevance grade: >0 for positive (intentional/repeat/passive), 0 for contrast/skip */
  relevance: number;
  /** Non-negative sample weight distinguishing intentional, repeat, explicit skip, shuffle skip, exposure contrast */
  weight: number;
  /** True for genuine explicit/shuffle skip negatives (higher pairwise contrast than unobserved exposure) */
  isExplicitNegative: boolean;
}

export interface ILtrTrainingGroup {
  groupId: string;
  timestampMs: number;
  items: ILtrGroupItem[];
}

export interface IGbdtTrainOptions {
  numTrees?: number;
  maxDepth?: number;
  learningRate?: number;
  l2Lambda?: number;
  minChildHessian?: number;
  minSplitGain?: number;
  maxBins?: number;
  earlyStoppingRounds?: number;
  featureMask?: Uint8Array;
}

function evalTree(nodes: IGbdtTreeNode[], x: Float64Array): number {
  let idx = 0;
  while (idx >= 0 && idx < nodes.length) {
    const node = nodes[idx]!;
    if (node.f < 0) return node.v ?? 0;
    const val = x[node.f] ?? 0;
    idx = val <= (node.t ?? 0) ? (node.l ?? -1) : (node.r ?? -1);
  }
  return 0;
}

/**
 * Deterministic sub-millisecond inference for a single feature vector.
 */
export function scoreGbdt(artifact: IGbdtModelArtifact, x: Float64Array): number {
  let sum = artifact.baseScore;
  const lr = artifact.learningRate;
  const trees = artifact.trees;
  for (let i = 0; i < trees.length; i += 1) {
    sum += lr * evalTree(trees[i]!, x);
  }
  return sum;
}

function computeGroupNdcgAtK(relevances: number[], scores: Float64Array, k = 10): number {
  const n = relevances.length;
  if (n === 0) return 0;
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => scores[b]! - scores[a]! || a - b,
  );
  const ideal = [...relevances].sort((a, b) => b - a);
  let dcg = 0;
  let idcg = 0;
  const lim = Math.min(k, n);
  for (let i = 0; i < lim; i += 1) {
    const gain = Math.pow(2, relevances[order[i]!]!) - 1;
    const idealGain = Math.pow(2, ideal[i]!) - 1;
    const disc = 1 / Math.log2(i + 2);
    dcg += gain * disc;
    idcg += idealGain * disc;
  }
  return idcg > 0 ? dcg / idcg : 0;
}

/**
 * Computes LambdaRank-style pairwise logistic gradients & Hessians for a ranking group.
 * Strictly respects relevance ordering and explicit-skip vs exposure-contrast weights.
 */
function accumulateGroupLambdaGradients(
  group: ILtrTrainingGroup,
  preds: Float64Array,
  gradsOut: Float64Array,
  hessOut: Float64Array,
  offset: number,
): void {
  const n = group.items.length;
  if (n < 2) return;

  // Current rank order for |delta NDCG| weighting
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => preds[offset + b]! - preds[offset + a]! || a - b,
  );
  const rankOf = new Int32Array(n);
  for (let r = 0; r < n; r += 1) {
    rankOf[order[r]!] = r;
  }

  // Ideal DCG for normalization
  const sortedRel = group.items.map((it) => it.relevance).sort((a, b) => b - a);
  let idcg = 0;
  for (let r = 0; r < Math.min(10, n); r += 1) {
    idcg += (Math.pow(2, sortedRel[r]!) - 1) / Math.log2(r + 2);
  }
  const invIdcg = idcg > 1e-9 ? 1 / idcg : 1;

  for (let i = 0; i < n; i += 1) {
    const itemI = group.items[i]!;
    if (itemI.relevance <= 0) continue;
    const gainI = Math.pow(2, itemI.relevance) - 1;
    const discI = 1 / Math.log2(rankOf[i]! + 2);

    for (let j = 0; j < n; j += 1) {
      const itemJ = group.items[j]!;
      if (itemI.relevance <= itemJ.relevance) continue;

      const gainJ = Math.pow(2, itemJ.relevance) - 1;
      const discJ = 1 / Math.log2(rankOf[j]! + 2);
      const deltaNdcg = Math.max(0.05, Math.abs((gainI - gainJ) * (discI - discJ)) * invIdcg);

      const pairWeight = itemI.weight * itemJ.weight * deltaNdcg;
      const diff = preds[offset + i]! - preds[offset + j]!;
      // Sigmoid P(i > j) = 1 / (1 + exp(-diff)); loss = log(1 + exp(-diff))
      const clampedDiff = Math.max(-18, Math.min(18, diff));
      const pWrong = 1 / (1 + Math.exp(clampedDiff)); // 1 - sigmoid(diff)
      const g = -pairWeight * pWrong;
      const h = pairWeight * pWrong * (1 - pWrong) + 1e-6;

      gradsOut[offset + i] = gradsOut[offset + i]! + g;
      gradsOut[offset + j] = gradsOut[offset + j]! - g;
      hessOut[offset + i] = hessOut[offset + i]! + h;
      hessOut[offset + j] = hessOut[offset + j]! + h;
    }
  }
}

/**
 * Precomputes quantile split candidates per feature for fast exact histogram tree fitting.
 */
function buildQuantileThresholds(
  items: Float64Array[],
  numFeatures: number,
  maxBins: number,
  featureMask?: Uint8Array,
): number[][] {
  const thresholds: number[][] = [];
  const n = items.length;
  const stride = Math.max(1, Math.floor(n / 6000));

  for (let f = 0; f < numFeatures; f += 1) {
    if (featureMask && featureMask[f] === 0) {
      thresholds.push([]);
      continue;
    }
    const vals: number[] = [];
    for (let i = 0; i < n; i += stride) {
      vals.push(items[i]![f] ?? 0);
    }
    vals.sort((a, b) => a - b);
    const unique: number[] = [];
    for (let b = 1; b < maxBins; b += 1) {
      const idx = Math.floor((b / maxBins) * vals.length);
      const v = vals[idx];
      if (v !== undefined && (unique.length === 0 || v - unique[unique.length - 1]! > 1e-6)) {
        unique.push(v);
      }
    }
    thresholds.push(unique);
  }
  return thresholds;
}

function fitRegressionTree(
  featuresList: Float64Array[],
  grads: Float64Array,
  hess: Float64Array,
  thresholds: number[][],
  opts: {
    maxDepth: number;
    l2Lambda: number;
    minChildHessian: number;
    minSplitGain: number;
  },
  gainAccum: Float64Array,
  splitAccum: Int32Array,
): IGbdtTreeNode[] {
  const nodes: IGbdtTreeNode[] = [];
  const numFeatures = thresholds.length;

  const buildNode = (indices: number[], depth: number): number => {
    const nodeIdx = nodes.length;
    nodes.push({ f: -1, v: 0 });

    let totalG = 0;
    let totalH = 0;
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i]!;
      totalG += grads[idx]!;
      totalH += hess[idx]!;
    }

    const leafVal = -totalG / (totalH + opts.l2Lambda);
    if (depth >= opts.maxDepth || indices.length < 6 || totalH < opts.minChildHessian * 2) {
      nodes[nodeIdx] = { f: -1, v: roundNum(Math.max(-4, Math.min(4, leafVal)), 5) };
      return nodeIdx;
    }

    const parentScore = (totalG * totalG) / (totalH + opts.l2Lambda);
    let bestGain = opts.minSplitGain;
    let bestFeature = -1;
    let bestThresh = 0;

    for (let f = 0; f < numFeatures; f += 1) {
      const ths = thresholds[f]!;
      if (ths.length === 0) continue;

      const numBins = ths.length + 1;
      const binG = new Float64Array(numBins);
      const binH = new Float64Array(numBins);

      for (let i = 0; i < indices.length; i += 1) {
        const idx = indices[i]!;
        const x = featuresList[idx]![f] ?? 0;
        // Binary search bin
        let lo = 0;
        let hi = ths.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (x <= ths[mid]!) hi = mid;
          else lo = mid + 1;
        }
        binG[lo] = binG[lo]! + grads[idx]!;
        binH[lo] = binH[lo]! + hess[idx]!;
      }

      let leftG = 0;
      let leftH = 0;
      for (let b = 0; b < ths.length; b += 1) {
        leftG += binG[b]!;
        leftH += binH[b]!;
        const rightG = totalG - leftG;
        const rightH = totalH - leftH;
        if (leftH < opts.minChildHessian || rightH < opts.minChildHessian) continue;

        const gain =
          0.5 *
          ((leftG * leftG) / (leftH + opts.l2Lambda) +
            (rightG * rightG) / (rightH + opts.l2Lambda) -
            parentScore);
        if (gain > bestGain) {
          bestGain = gain;
          bestFeature = f;
          bestThresh = ths[b]!;
        }
      }
    }

    if (bestFeature < 0) {
      nodes[nodeIdx] = { f: -1, v: roundNum(Math.max(-4, Math.min(4, leafVal)), 5) };
      return nodeIdx;
    }

    const leftIdx: number[] = [];
    const rightIdx: number[] = [];
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i]!;
      if ((featuresList[idx]![bestFeature] ?? 0) <= bestThresh) {
        leftIdx.push(idx);
      } else {
        rightIdx.push(idx);
      }
    }

    if (leftIdx.length === 0 || rightIdx.length === 0) {
      nodes[nodeIdx] = { f: -1, v: roundNum(Math.max(-4, Math.min(4, leafVal)), 5) };
      return nodeIdx;
    }

    gainAccum[bestFeature] = gainAccum[bestFeature]! + bestGain;
    splitAccum[bestFeature] = splitAccum[bestFeature]! + 1;

    const lChild = buildNode(leftIdx, depth + 1);
    const rChild = buildNode(rightIdx, depth + 1);
    nodes[nodeIdx] = {
      f: bestFeature,
      t: roundNum(bestThresh, 5),
      l: lChild,
      r: rChild,
    };
    return nodeIdx;
  };

  const allIndices = Array.from({ length: featuresList.length }, (_, i) => i);
  buildNode(allIndices, 0);
  return nodes;
}

/**
 * Trains a pairwise LambdaRank-style GBDT model strictly on `groups`.
 * Uses an internal chronological last-15% split of `groups` for early stopping.
 */
export function trainPairwiseGbdtLtr(
  groups: ILtrTrainingGroup[],
  featureNames: readonly string[],
  options: IGbdtTrainOptions = {},
): IGbdtModelArtifact {
  const numTrees = options.numTrees ?? 45;
  const maxDepth = options.maxDepth ?? 3;
  const learningRate = options.learningRate ?? 0.08;
  const l2Lambda = options.l2Lambda ?? 2.5;
  const minChildHessian = options.minChildHessian ?? 1.5;
  const minSplitGain = options.minSplitGain ?? 0.01;
  const maxBins = options.maxBins ?? 24;
  const earlyStoppingRounds = options.earlyStoppingRounds ?? 8;

  const sortedGroups = [...groups].sort((a, b) => a.timestampMs - b.timestampMs);
  const numFeatures = featureNames.length;

  if (sortedGroups.length === 0) {
    return {
      schemaVersion: 1,
      algorithm: 'v4-pairwise-gbdt-ltr',
      featureNames: [...featureNames],
      learningRate,
      baseScore: 0,
      trees: [],
      featureImportance: [],
      trainingSummary: {
        totalGroups: 0,
        trainGroups: 0,
        internalValGroups: 0,
        bestIteration: 0,
        bestValNdcgAt10: 0,
      },
    };
  }

  // Chronological internal early-stopping split (last 15% when >= 12 groups)
  const valCount =
    sortedGroups.length >= 12 ? Math.max(2, Math.floor(sortedGroups.length * 0.15)) : 0;
  const trainGroups = valCount > 0 ? sortedGroups.slice(0, sortedGroups.length - valCount) : sortedGroups;
  const valGroups = valCount > 0 ? sortedGroups.slice(sortedGroups.length - valCount) : [];

  // Flatten training items
  const trainFeatures: Float64Array[] = [];
  const trainOffsets: number[] = [];
  for (const g of trainGroups) {
    trainOffsets.push(trainFeatures.length);
    for (const it of g.items) trainFeatures.push(it.features);
  }
  const totalTrainItems = trainFeatures.length;

  const valFeatures: Float64Array[] = [];
  const valOffsets: number[] = [];
  for (const g of valGroups) {
    valOffsets.push(valFeatures.length);
    for (const it of g.items) valFeatures.push(it.features);
  }

  const thresholds = buildQuantileThresholds(
    trainFeatures,
    numFeatures,
    maxBins,
    options.featureMask,
  );

  const trainPreds = new Float64Array(totalTrainItems);
  const valPreds = new Float64Array(valFeatures.length);
  const grads = new Float64Array(totalTrainItems);
  const hess = new Float64Array(totalTrainItems);

  const trees: IGbdtTreeNode[][] = [];
  const gainAccum = new Float64Array(numFeatures);
  const splitAccum = new Int32Array(numFeatures);

  let bestIter = 0;
  let bestValNdcg = -1;
  let staleRounds = 0;

  for (let t = 0; t < numTrees; t += 1) {
    grads.fill(0);
    hess.fill(0);

    for (let gIdx = 0; gIdx < trainGroups.length; gIdx += 1) {
      accumulateGroupLambdaGradients(
        trainGroups[gIdx]!,
        trainPreds,
        grads,
        hess,
        trainOffsets[gIdx]!,
      );
    }

    const tree = fitRegressionTree(
      trainFeatures,
      grads,
      hess,
      thresholds,
      { maxDepth, l2Lambda, minChildHessian, minSplitGain },
      gainAccum,
      splitAccum,
    );

    // Stop if tree collapsed to a single zero leaf
    if (tree.length === 1 && Math.abs(tree[0]!.v ?? 0) < 1e-6) {
      break;
    }

    trees.push(tree);

    for (let i = 0; i < totalTrainItems; i += 1) {
      trainPreds[i] = trainPreds[i]! + learningRate * evalTree(tree, trainFeatures[i]!);
    }

    if (valGroups.length > 0) {
      let ndcgSum = 0;
      for (let gIdx = 0; gIdx < valGroups.length; gIdx += 1) {
        const g = valGroups[gIdx]!;
        const off = valOffsets[gIdx]!;
        const localScores = new Float64Array(g.items.length);
        for (let k = 0; k < g.items.length; k += 1) {
          valPreds[off + k] = valPreds[off + k]! + learningRate * evalTree(tree, valFeatures[off + k]!);
          localScores[k] = valPreds[off + k]!;
        }
        ndcgSum += computeGroupNdcgAtK(
          g.items.map((it) => it.relevance),
          localScores,
          10,
        );
      }
      const valNdcg = ndcgSum / valGroups.length;
      if (valNdcg > bestValNdcg + 1e-4) {
        bestValNdcg = valNdcg;
        bestIter = trees.length;
        staleRounds = 0;
      } else {
        staleRounds += 1;
        if (staleRounds >= earlyStoppingRounds) {
          break;
        }
      }
    } else {
      bestIter = trees.length;
    }
  }

  const finalTrees = bestIter > 0 ? trees.slice(0, bestIter) : trees;
  let totalGain = 0;
  for (let f = 0; f < numFeatures; f += 1) totalGain += gainAccum[f]!;
  const featureImportance: IGbdtFeatureImportance[] = [];
  for (let f = 0; f < numFeatures; f += 1) {
    if (splitAccum[f]! > 0) {
      featureImportance.push({
        feature: featureNames[f]!,
        gain: roundNum(gainAccum[f]!, 4),
        gainShare: totalGain > 0 ? roundNum(gainAccum[f]! / totalGain, 4) : 0,
        splits: splitAccum[f]!,
      });
    }
  }
  featureImportance.sort((a, b) => b.gain - a.gain || b.splits - a.splits);

  return {
    schemaVersion: 1,
    algorithm: 'v4-pairwise-gbdt-ltr',
    featureNames: [...featureNames],
    learningRate,
    baseScore: 0,
    trees: finalTrees,
    featureImportance,
    trainingSummary: {
      totalGroups: sortedGroups.length,
      trainGroups: trainGroups.length,
      internalValGroups: valGroups.length,
      bestIteration: finalTrees.length,
      bestValNdcgAt10: bestValNdcg >= 0 ? roundNum(bestValNdcg, 4) : 0,
    },
  };
}

function createDetRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds leak-free chronological walk-forward ranking groups INSIDE `trainMusic`.
 * Splits `trainMusic` internally at 72%:
 *  - First 72% builds an internal "prior snapshot" profile & sequence model
 *  - Remaining 28% of `trainMusic` generates session ranking groups scored strictly
 *    using the prior snapshot, preventing feature-to-label self-leakage!
 */
export function buildMusicLtrTrainingGroups(
  trainMusic: IMusicInteraction[],
  timeZone: string,
  options?: {
    maxGroups?: number;
    contrastNegativesPerGroup?: number;
    disabledFeatureGroups?: ReadonlySet<TMusicFeatureGroup>;
    seed?: number;
  },
): {
  groups: ILtrTrainingGroup[];
  internalPriorProfile: IEngineProfileV3;
  internalSequenceIndex: SessionSequenceIndex;
} {
  const maxGroups = options?.maxGroups ?? 320;
  const contrastNegatives = options?.contrastNegativesPerGroup ?? 18;
  const featureMask = buildFeatureMask(options?.disabledFeatureGroups);
  const rng = createDetRng(options?.seed ?? 42042);

  const sorted = [...trainMusic].sort((a, b) => a.timestampMs - b.timestampMs);
  const splitIdx = Math.max(20, Math.floor(sorted.length * 0.72));
  const priorEvents = sorted.slice(0, splitIdx);
  const labelEvents = sorted.slice(splitIdx);
  const internalCutoffMs = priorEvents[priorEvents.length - 1]?.timestampMs ?? Date.now();

  const internalPriorProfile = buildEngineProfileV3(priorEvents, [], {
    asOfMs: internalCutoffMs,
    timeZone,
  });
  const internalSeqArtifact = trainSessionSequenceModel(priorEvents, {
    asOfMs: internalCutoffMs,
  });
  const internalSequenceIndex = new SessionSequenceIndex(internalSeqArtifact);
  const catalog = buildAsOfCatalogIndex(internalPriorProfile);

  // Sessionize labelEvents by 30-min gap
  const sessions: IMusicInteraction[][] = [];
  let cur: IMusicInteraction[] = [];
  for (const ev of labelEvents) {
    if (cur.length > 0 && ev.timestampMs - cur[cur.length - 1]!.timestampMs > 30 * 60_000) {
      sessions.push(cur);
      cur = [];
    }
    cur.push(ev);
  }
  if (cur.length > 0) sessions.push(cur);

  // Evenly subsample sessions if there are more than maxGroups so full timeline is represented
  const stride = Math.max(1, Math.floor(sessions.length / maxGroups));
  const groups: ILtrTrainingGroup[] = [];

  for (let sIdx = 0; sIdx < sessions.length && groups.length < maxGroups; sIdx += stride) {
    const sess = sessions[sIdx]!;
    if (sess.length < 3) continue;

    // Prefix = first 2..4 plays; target window = next up to 6 plays
    const prefixLen = Math.min(4, Math.max(2, Math.floor(sess.length * 0.35)));
    const prefix = sess.slice(0, prefixLen);
    const tail = sess.slice(prefixLen, prefixLen + 8);
    if (tail.length === 0) continue;

    const seenPrefixUris = new Set<string>();
    const recentPlays: IMusicSessionEvent[] = prefix.map((ev) => {
      const sig = classifyMusicSignal(ev, { priorSessionUris: seenPrefixUris });
      seenPrefixUris.add(ev.uri);
      return {
        uri: ev.uri,
        title: ev.title,
        artist: ev.artist,
        artists: ev.artists,
        playedAtMs: ev.timestampMs,
        signal: sig.isPositive ? sig.signedLabel : sig.isExplicitNegative ? sig.signedLabel : 0,
      };
    });

    const queryNowMs = tail[0]!.timestampMs;
    const queryCtx = prepareMusicQueryContext(
      internalPriorProfile,
      recentPlays,
      queryNowMs,
      timeZone,
      internalSequenceIndex,
    );

    const items: ILtrGroupItem[] = [];
    const usedUris = new Set<string>(prefix.map((p) => p.uri));
    let posCount = 0;

    for (const ev of tail) {
      if (usedUris.has(ev.uri)) continue;
      const sig = classifyMusicSignal(ev, { priorSessionUris: seenPrefixUris });
      seenPrefixUris.add(ev.uri);

      // NEVER turn interruptions or uncertain signals into negative training examples!
      if (sig.isInterruptionOrUncertain) continue;

      const cand: IMusicCandidate = {
        uri: ev.uri,
        title: ev.title,
        artist: ev.artist,
        artists: ev.artists,
        album: ev.album,
        durationMs: ev.durationMs,
        source: 'train_tail',
      };
      const vec = extractMusicFeatureVector(
        internalPriorProfile,
        queryCtx,
        cand,
        internalSequenceIndex,
        featureMask,
      );

      if (sig.isPositive) {
        posCount += 1;
        const relevance = sig.isIntentional || sig.isRepeat ? 2 : 1;
        items.push({
          features: vec,
          relevance,
          weight: sig.confidenceWeight,
          isExplicitNegative: false,
        });
        usedUris.add(ev.uri);
      } else if (sig.isExplicitNegative) {
        // Explicit skip = 1.0 weight; shuffle skip = 0.45 weight
        items.push({
          features: vec,
          relevance: 0,
          weight: sig.confidenceWeight,
          isExplicitNegative: true,
        });
        usedUris.add(ev.uri);
      }
    }

    if (posCount === 0) continue;

    // Add hard exposure contrast items from independent multi-channel retrieval + random catalog
    // Low contrast weight (0.25) so unobserved items are NEVER treated as dislike!
    const retrieved = retrieveMusicCandidates('v4_multichannel', internalPriorProfile, catalog, {
      recentPlays,
      nowMs: queryNowMs,
      timeZone,
      maxCandidates: 60,
      sequenceIndex: internalSequenceIndex,
    });

    let addedNegs = 0;
    for (let i = 0; i < retrieved.length && addedNegs < Math.ceil(contrastNegatives * 0.35); i += 1) {
      const c = retrieved[i]!.candidate;
      if (usedUris.has(c.uri)) continue;
      usedUris.add(c.uri);
      items.push({
        features: extractMusicFeatureVector(
          internalPriorProfile,
          queryCtx,
          c,
          internalSequenceIndex,
          featureMask,
        ),
        relevance: 0,
        weight: 0.25,
        isExplicitNegative: false,
      });
      addedNegs += 1;
    }

    const popPool = catalog.popularityOrder;
    for (let tries = 0; tries < 60 && addedNegs < contrastNegatives && popPool.length > 0; tries += 1) {
      const pick = popPool[Math.floor(rng() * Math.min(popPool.length, 1500))]!;
      if (usedUris.has(pick.uri)) continue;
      usedUris.add(pick.uri);
      items.push({
        features: extractMusicFeatureVector(
          internalPriorProfile,
          queryCtx,
          pick,
          internalSequenceIndex,
          featureMask,
        ),
        relevance: 0,
        weight: 0.2,
        isExplicitNegative: false,
      });
      addedNegs += 1;
    }

    if (items.length >= 3) {
      groups.push({
        groupId: `g_${sIdx}_${queryNowMs}`,
        timestampMs: queryNowMs,
        items,
      });
    }
  }

  return { groups, internalPriorProfile, internalSequenceIndex };
}

/**
 * Convenience helper to train a full V4 GBDT LTR model on a training split.
 */
export function trainMusicGbdtChallenger(
  trainMusic: IMusicInteraction[],
  timeZone: string,
  options?: {
    disabledFeatureGroups?: ReadonlySet<TMusicFeatureGroup>;
    numTrees?: number;
    maxDepth?: number;
    maxGroups?: number;
    seed?: number;
  },
): IGbdtModelArtifact {
  const featureMask = buildFeatureMask(options?.disabledFeatureGroups);
  const { groups } = buildMusicLtrTrainingGroups(trainMusic, timeZone, {
    maxGroups: options?.maxGroups ?? 320,
    disabledFeatureGroups: options?.disabledFeatureGroups,
    seed: options?.seed ?? 42042,
  });

  return trainPairwiseGbdtLtr(groups, MUSIC_FEATURE_NAMES, {
    numTrees: options?.numTrees ?? 45,
    maxDepth: options?.maxDepth ?? 3,
    learningRate: 0.08,
    l2Lambda: 2.5,
    minChildHessian: 1.5,
    featureMask,
  });
}
