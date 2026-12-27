// Portable Session-Aware Sequence Model (FPMC + Multi-Order Transition + Low-Rank Artist Attention).
// Zero Node-only imports: trains chronologically on training sessions only, serializes compactly,
// and executes deterministic sub-millisecond inference on Edge / Cloudflare Workers.

import {
  buildCanonicalTrackKey,
  clampNumber,
  roundNum,
  splitArtistCredits,
} from '../../../../src/recommendation/v3/normalize.js';
import type {
  IMusicInteraction,
  IMusicSessionEvent,
} from '../../../../src/recommendation/v3/types.js';
import { classifyMusicSignal } from './signal-taxonomy.js';

export interface ISequenceTransitionEdge {
  /** Target key index in trackDict or artistDict */
  t: number;
  /** Smoothed transition weight quantized to 0..1000 */
  w: number;
}

export interface ISequenceModelArtifact {
  schemaVersion: 1;
  algorithm: 'v4-session-sequence';
  asOfMs: number;
  embeddingDim: number;
  /** Compact vocabulary of top tracks (canonical key -> index) */
  trackKeys: string[];
  /** Compact vocabulary of top artists (artist key -> index) */
  artistKeys: string[];
  /** Multi-order track transition adjacency: sourceIdx -> top-K edges */
  trackTransitions: Record<string, ISequenceTransitionEdge[]>;
  /** Multi-order artist transition adjacency: sourceIdx -> top-K edges */
  artistTransitions: Record<string, ISequenceTransitionEdge[]>;
  /** Second-order bigram artist transitions ("prev2|prev1" -> top-K next artists) */
  artistBigramTransitions: Record<string, ISequenceTransitionEdge[]>;
  /** Quantized int8 (-127..127) factorized session embeddings per artist index */
  artistEmbeddingsQ8: number[][];
  /** Track intentionality & explicit-skip stats keyed by canonical track key index: [intentionalRateQ, explicitSkipRateQ, shuffleSkipRateQ, repeatRateQ] */
  trackSignalStats: Record<string, [number, number, number, number]>;
  /** Artist intentionality stats keyed by artist index: [intentionalRateQ, explicitSkipRateQ] */
  artistSignalStats: Record<string, [number, number]>;
}

export interface ISequenceModelOptions {
  asOfMs?: number;
  maxTracks?: number;
  maxArtists?: number;
  maxEdgesPerTrack?: number;
  maxEdgesPerArtist?: number;
  maxBigrams?: number;
  embeddingDim?: number;
  sessionGapMinutes?: number;
}

export interface ISequenceScoreResult {
  nextTrackScore: number;
  nextArtistScore: number;
  bigramArtistScore: number;
  embeddingAttentionScore: number;
  combinedSequenceScore: number;
  trackIntentionalRatio: number;
  trackExplicitSkipRate: number;
  trackShuffleSkipRate: number;
  trackRepeatRate: number;
  artistIntentionalRatio: number;
}

function splitChronologicalSessions(
  events: IMusicInteraction[],
  gapMinutes: number,
): IMusicInteraction[][] {
  const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs);
  const gapMs = gapMinutes * 60_000;
  const sessions: IMusicInteraction[][] = [];
  let cur: IMusicInteraction[] = [];
  for (const ev of sorted) {
    if (cur.length > 0 && ev.timestampMs - cur[cur.length - 1]!.timestampMs > gapMs) {
      sessions.push(cur);
      cur = [];
    }
    cur.push(ev);
  }
  if (cur.length > 0) sessions.push(cur);
  return sessions;
}

/**
 * Computes deterministic low-rank factorized embeddings from symmetric PPMI artist
 * co-occurrence matrix using randomized power iteration (zero external BLAS deps).
 */
function computeArtistPpmiEmbeddings(
  artistCount: number,
  coocCounts: Map<number, Map<number, number>>,
  artistTotals: Float64Array,
  totalCooc: number,
  dim: number,
): number[][] {
  if (artistCount === 0 || totalCooc <= 0 || dim <= 0) {
    return Array.from({ length: artistCount }, () => []);
  }

  // Build sparse shifted PPMI matrix
  const ppmiRows: Array<Array<{ j: number; v: number }>> = Array.from(
    { length: artistCount },
    () => [],
  );
  for (const [i, row] of coocCounts) {
    const ti = artistTotals[i] ?? 0;
    if (ti <= 0) continue;
    for (const [j, c] of row) {
      if (i === j || c < 2) continue;
      const tj = artistTotals[j] ?? 0;
      if (tj <= 0) continue;
      const pmi = Math.log((c * totalCooc) / (ti * tj)) - Math.log(2);
      if (pmi > 0) {
        ppmiRows[i]!.push({ j, v: Math.min(6, pmi) });
      }
    }
  }

  // Deterministic pseudo-random orthonormal initialization
  let seed = 0x51a7f319;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };

  const k = Math.min(dim, Math.max(1, artistCount));
  let Q: Float64Array[] = Array.from({ length: k }, () => {
    const col = new Float64Array(artistCount);
    for (let i = 0; i < artistCount; i += 1) col[i] = nextRand();
    return col;
  });

  const orthonormalize = (cols: Float64Array[]): void => {
    for (let c = 0; c < cols.length; c += 1) {
      const v = cols[c]!;
      for (let prev = 0; prev < c; prev += 1) {
        const u = cols[prev]!;
        let dot = 0;
        for (let i = 0; i < artistCount; i += 1) dot += v[i]! * u[i]!;
        for (let i = 0; i < artistCount; i += 1) v[i] = v[i]! - dot * u[i]!;
      }
      let norm = 0;
      for (let i = 0; i < artistCount; i += 1) norm += v[i]! * v[i]!;
      norm = Math.sqrt(norm);
      if (norm > 1e-9) {
        for (let i = 0; i < artistCount; i += 1) v[i] = v[i]! / norm;
      }
    }
  };

  orthonormalize(Q);

  // 4 power iterations converge top-k subspace accurately on sparse artist graphs
  for (let iter = 0; iter < 4; iter += 1) {
    const nextQ: Float64Array[] = Array.from({ length: k }, () => new Float64Array(artistCount));
    for (let i = 0; i < artistCount; i += 1) {
      const edges = ppmiRows[i]!;
      if (edges.length === 0) continue;
      for (let c = 0; c < k; c += 1) {
        let sum = 0;
        const src = Q[c]!;
        for (let e = 0; e < edges.length; e += 1) {
          const edge = edges[e]!;
          sum += edge.v * src[edge.j]!;
        }
        nextQ[c]![i] = sum;
      }
    }
    orthonormalize(nextQ);
    Q = nextQ;
  }

  // Row-normalize and quantize to int8 (-127..127)
  const embeddings: number[][] = [];
  for (let i = 0; i < artistCount; i += 1) {
    let norm = 0;
    for (let c = 0; c < k; c += 1) {
      const val = Q[c]![i]!;
      norm += val * val;
    }
    norm = Math.sqrt(norm);
    const vec: number[] = [];
    for (let c = 0; c < k; c += 1) {
      const unit = norm > 1e-9 ? Q[c]![i]! / norm : 0;
      vec.push(Math.max(-127, Math.min(127, Math.round(unit * 127))));
    }
    embeddings.push(vec);
  }
  return embeddings;
}

/**
 * Trains a compact, strictly as-of-time session-aware sequence model on `trainMusic`.
 * Ignores interruptions/uncertain events in transition sequences and tracks intentional vs skip rates.
 */
export function trainSessionSequenceModel(
  trainMusic: IMusicInteraction[],
  options: ISequenceModelOptions = {},
): ISequenceModelArtifact {
  const maxTracks = options.maxTracks ?? 4000;
  const maxArtists = options.maxArtists ?? 1200;
  const maxEdgesPerTrack = options.maxEdgesPerTrack ?? 14;
  const maxEdgesPerArtist = options.maxEdgesPerArtist ?? 18;
  const maxBigrams = options.maxBigrams ?? 1500;
  const embeddingDim = options.embeddingDim ?? 16;
  const sessionGapMinutes = options.sessionGapMinutes ?? 30;

  const asOfMs =
    options.asOfMs ??
    (trainMusic.length > 0 ? Math.max(...trainMusic.map((m) => m.timestampMs)) : Date.now());

  const sessions = splitChronologicalSessions(trainMusic, sessionGapMinutes);

  // Pass 1: count positive & explicit-skip stats per canonical track and primary artist
  const trackCounts = new Map<
    string,
    { pos: number; intentional: number; repeat: number; expSkip: number; shufSkip: number; total: number }
  >();
  const artistCounts = new Map<
    string,
    { pos: number; intentional: number; expSkip: number; total: number }
  >();

  interface IParsedStep {
    canonicalKey: string;
    artistKey: string;
    weight: number;
    timestampMs: number;
  }
  const positiveSessions: IParsedStep[][] = [];

  for (const sess of sessions) {
    const seenUris = new Set<string>();
    const posSteps: IParsedStep[] = [];

    for (const ev of sess) {
      const ck = buildCanonicalTrackKey(ev.title, ev.artist);
      const ak = splitArtistCredits(ev.artist, ev.artists)[0] ?? '';
      if (!ck || !ak) continue;

      const sig = classifyMusicSignal(ev, { priorSessionUris: seenUris });
      seenUris.add(ev.uri);

      // Update signal taxonomy counters (uncertain interruptions do NOT increment total/skip!)
      if (!sig.isInterruptionOrUncertain) {
        let tc = trackCounts.get(ck);
        if (!tc) {
          tc = { pos: 0, intentional: 0, repeat: 0, expSkip: 0, shufSkip: 0, total: 0 };
          trackCounts.set(ck, tc);
        }
        tc.total += 1;
        if (sig.isPositive) {
          tc.pos += 1;
          if (sig.isIntentional) tc.intentional += 1;
          if (sig.isRepeat) tc.repeat += 1;
        } else if (sig.kind === 'explicit_skip') {
          tc.expSkip += 1;
        } else if (sig.kind === 'shuffle_skip') {
          tc.shufSkip += 1;
        }

        let ac = artistCounts.get(ak);
        if (!ac) {
          ac = { pos: 0, intentional: 0, expSkip: 0, total: 0 };
          artistCounts.set(ak, ac);
        }
        ac.total += 1;
        if (sig.isPositive) {
          ac.pos += 1;
          if (sig.isIntentional) ac.intentional += 1;
        } else if (sig.kind === 'explicit_skip') {
          ac.expSkip += 1;
        }
      }

      if (sig.isPositive) {
        const ageDays = Math.max(0, (asOfMs - ev.timestampMs) / 86_400_000);
        const recencyDecay = Math.pow(0.5, ageDays / 240);
        posSteps.push({
          canonicalKey: ck,
          artistKey: ak,
          weight: sig.confidenceWeight * (0.35 + 0.65 * recencyDecay),
          timestampMs: ev.timestampMs,
        });
      }
    }

    if (posSteps.length >= 2) {
      positiveSessions.push(posSteps);
    }
  }

  // Build compact vocabularies sorted by positive support
  const trackKeys = [...trackCounts.entries()]
    .filter(([, s]) => s.pos >= 1 || s.expSkip >= 2)
    .sort((a, b) => b[1].pos - a[1].pos || a[0].localeCompare(b[0]))
    .slice(0, maxTracks)
    .map(([k]) => k);
  const trackToIdx = new Map<string, number>(trackKeys.map((k, idx) => [k, idx]));

  const artistKeys = [...artistCounts.entries()]
    .filter(([, s]) => s.pos >= 1)
    .sort((a, b) => b[1].pos - a[1].pos || a[0].localeCompare(b[0]))
    .slice(0, maxArtists)
    .map(([k]) => k);
  const artistToIdx = new Map<string, number>(artistKeys.map((k, idx) => [k, idx]));

  // Pass 2: accumulate multi-order track transitions, artist transitions, bigrams & PPMI co-occurrence
  const trackTrans = new Map<number, Map<number, number>>();
  const artistTrans = new Map<number, Map<number, number>>();
  const bigramTrans = new Map<string, Map<number, number>>();
  const artistCooc = new Map<number, Map<number, number>>();
  const artistCoocTotals = new Float64Array(artistKeys.length);
  let totalCooc = 0;

  const addWeight = (outer: Map<number, Map<number, number>>, a: number, b: number, w: number): void => {
    let row = outer.get(a);
    if (!row) {
      row = new Map<number, number>();
      outer.set(a, row);
    }
    row.set(b, (row.get(b) ?? 0) + w);
  };

  for (const steps of positiveSessions) {
    for (let i = 0; i < steps.length; i += 1) {
      const cur = steps[i]!;
      const curTi = trackToIdx.get(cur.canonicalKey);
      const curAi = artistToIdx.get(cur.artistKey);

      // Multi-order forward transitions (lags 1..4)
      for (let lag = 1; lag <= 4 && i + lag < steps.length; lag += 1) {
        const nxt = steps[i + lag]!;
        const lagDecay = Math.pow(0.58, lag - 1);
        const w = Math.min(cur.weight, nxt.weight) * lagDecay;

        const nxtTi = trackToIdx.get(nxt.canonicalKey);
        if (curTi !== undefined && nxtTi !== undefined && curTi !== nxtTi) {
          addWeight(trackTrans, curTi, nxtTi, w);
        }

        const nxtAi = artistToIdx.get(nxt.artistKey);
        if (curAi !== undefined && nxtAi !== undefined) {
          addWeight(artistTrans, curAi, nxtAi, w);
          if (curAi !== nxtAi && lag <= 3) {
            addWeight(artistCooc, curAi, nxtAi, w);
            addWeight(artistCooc, nxtAi, curAi, w);
            artistCoocTotals[curAi] = artistCoocTotals[curAi]! + w;
            artistCoocTotals[nxtAi] = artistCoocTotals[nxtAi]! + w;
            totalCooc += 2 * w;
          }
        }
      }

      // Second-order artist bigram: (a_{i-1}, a_i) -> a_{i+1}
      if (i >= 1 && i + 1 < steps.length) {
        const prevAi = artistToIdx.get(steps[i - 1]!.artistKey);
        const nextAi = artistToIdx.get(steps[i + 1]!.artistKey);
        if (prevAi !== undefined && curAi !== undefined && nextAi !== undefined) {
          const bk = `${prevAi}|${curAi}`;
          let row = bigramTrans.get(bk);
          if (!row) {
            row = new Map<number, number>();
            bigramTrans.set(bk, row);
          }
          row.set(nextAi, (row.get(nextAi) ?? 0) + steps[i + 1]!.weight);
        }
      }
    }
  }

  // Prune & normalize transitions (smoothed row probabilities quantized 0..1000)
  const packTrans = (
    raw: Map<number, Map<number, number>>,
    maxEdges: number,
    smoothing: number,
  ): Record<string, ISequenceTransitionEdge[]> => {
    const out: Record<string, ISequenceTransitionEdge[]> = {};
    for (const [src, row] of raw) {
      let rowSum = smoothing;
      for (const v of row.values()) rowSum += v;
      const edges = [...row.entries()]
        .map(([t, v]) => ({ t, w: Math.round((v / rowSum) * 1000) }))
        .filter((e) => e.w >= 8)
        .sort((a, b) => b.w - a.w || a.t - b.t)
        .slice(0, maxEdges);
      if (edges.length > 0) out[String(src)] = edges;
    }
    return out;
  };

  const trackTransitions = packTrans(trackTrans, maxEdgesPerTrack, 1.5);
  const artistTransitions = packTrans(artistTrans, maxEdgesPerArtist, 2.0);

  // Keep most-supported bigrams
  const bigramRanked = [...bigramTrans.entries()]
    .map(([bk, row]) => {
      let sum = 0;
      for (const v of row.values()) sum += v;
      return { bk, row, sum };
    })
    .filter((x) => x.sum >= 3.0)
    .sort((a, b) => b.sum - a.sum || a.bk.localeCompare(b.bk))
    .slice(0, maxBigrams);

  const artistBigramTransitions: Record<string, ISequenceTransitionEdge[]> = {};
  for (const { bk, row, sum } of bigramRanked) {
    const denom = sum + 2.0;
    const edges = [...row.entries()]
      .map(([t, v]) => ({ t, w: Math.round((v / denom) * 1000) }))
      .filter((e) => e.w >= 15)
      .sort((a, b) => b.w - a.w || a.t - b.t)
      .slice(0, 6);
    if (edges.length > 0) artistBigramTransitions[bk] = edges;
  }

  const artistEmbeddingsQ8 = computeArtistPpmiEmbeddings(
    artistKeys.length,
    artistCooc,
    artistCoocTotals,
    totalCooc,
    embeddingDim,
  );

  // Pack signal taxonomy stats
  const trackSignalStats: Record<string, [number, number, number, number]> = {};
  for (let i = 0; i < trackKeys.length; i += 1) {
    const s = trackCounts.get(trackKeys[i]!)!;
    const denomPos = Math.max(1, s.pos);
    const denomAll = Math.max(1, s.total);
    trackSignalStats[String(i)] = [
      Math.round((s.intentional / denomPos) * 1000),
      Math.round((s.expSkip / denomAll) * 1000),
      Math.round((s.shufSkip / denomAll) * 1000),
      Math.round((s.repeat / denomPos) * 1000),
    ];
  }

  const artistSignalStats: Record<string, [number, number]> = {};
  for (let i = 0; i < artistKeys.length; i += 1) {
    const s = artistCounts.get(artistKeys[i]!)!;
    artistSignalStats[String(i)] = [
      Math.round((s.intentional / Math.max(1, s.pos)) * 1000),
      Math.round((s.expSkip / Math.max(1, s.total)) * 1000),
    ];
  }

  return {
    schemaVersion: 1,
    algorithm: 'v4-session-sequence',
    asOfMs,
    embeddingDim,
    trackKeys,
    artistKeys,
    trackTransitions,
    artistTransitions,
    artistBigramTransitions,
    artistEmbeddingsQ8,
    trackSignalStats,
    artistSignalStats,
  };
}

/**
 * Fast, deterministic runtime index over `ISequenceModelArtifact` for sub-millisecond inference.
 */
export class SessionSequenceIndex {
  public readonly artifact: ISequenceModelArtifact;
  private readonly trackToIdx: Map<string, number>;
  private readonly artistToIdx: Map<string, number>;

  public constructor(artifact: ISequenceModelArtifact) {
    this.artifact = artifact;
    this.trackToIdx = new Map(artifact.trackKeys.map((k, idx) => [k, idx]));
    this.artistToIdx = new Map(artifact.artistKeys.map((k, idx) => [k, idx]));
  }

  public prepareSessionContext(recentPlays: IMusicSessionEvent[], nowMs: number): {
    trackWeights: Map<number, number>;
    artistWeights: Map<number, number>;
    lastTwoArtists: [number | null, number | null];
    sessionEmbedding: Float64Array;
    hasSessionEmbedding: boolean;
  } {
    const ordered = [...recentPlays]
      .filter((p) => (p.signal ?? 0.85) > 0.15)
      .sort((a, b) => b.playedAtMs - a.playedAtMs)
      .slice(0, 8);

    const trackWeights = new Map<number, number>();
    const artistWeights = new Map<number, number>();
    const recentArtistIdxs: number[] = [];
    const dim = this.artifact.embeddingDim;
    const sessionEmbedding = new Float64Array(dim);
    let embWeightSum = 0;

    for (let idx = 0; idx < ordered.length; idx += 1) {
      const p = ordered[idx]!;
      const ageMin = Math.max(0, (nowMs - p.playedAtMs) / 60_000);
      const w = Math.pow(0.68, idx) * (0.45 + 0.55 * Math.exp(-ageMin / 75));

      const ck = buildCanonicalTrackKey(p.title, p.artist);
      const ti = this.trackToIdx.get(ck);
      if (ti !== undefined) {
        trackWeights.set(ti, (trackWeights.get(ti) ?? 0) + w);
      }

      const ak = splitArtistCredits(p.artist, p.artists)[0] ?? '';
      const ai = this.artistToIdx.get(ak);
      if (ai !== undefined) {
        recentArtistIdxs.push(ai);
        artistWeights.set(ai, (artistWeights.get(ai) ?? 0) + w);
        const vec = this.artifact.artistEmbeddingsQ8[ai];
        if (vec && vec.length === dim) {
          for (let d = 0; d < dim; d += 1) {
            sessionEmbedding[d] = sessionEmbedding[d]! + w * (vec[d]! / 127);
          }
          embWeightSum += w;
        }
      }
    }

    let hasSessionEmbedding = false;
    if (embWeightSum > 0) {
      let norm = 0;
      for (let d = 0; d < dim; d += 1) norm += sessionEmbedding[d]! * sessionEmbedding[d]!;
      norm = Math.sqrt(norm);
      if (norm > 1e-6) {
        for (let d = 0; d < dim; d += 1) sessionEmbedding[d] = sessionEmbedding[d]! / norm;
        hasSessionEmbedding = true;
      }
    }

    const lastTwoArtists: [number | null, number | null] = [
      recentArtistIdxs[1] ?? null,
      recentArtistIdxs[0] ?? null,
    ];

    return { trackWeights, artistWeights, lastTwoArtists, sessionEmbedding, hasSessionEmbedding };
  }

  public scoreCandidate(
    canonicalKey: string,
    primaryArtistKey: string,
    ctx: ReturnType<SessionSequenceIndex['prepareSessionContext']>,
  ): ISequenceScoreResult {
    const ti = this.trackToIdx.get(canonicalKey);
    const ai = this.artistToIdx.get(primaryArtistKey);

    let nextTrackRaw = 0;
    if (ti !== undefined && ctx.trackWeights.size > 0) {
      let wSum = 0;
      for (const [srcTi, sw] of ctx.trackWeights) {
        wSum += sw;
        const edges = this.artifact.trackTransitions[String(srcTi)];
        if (!edges) continue;
        const hit = edges.find((e) => e.t === ti);
        if (hit) nextTrackRaw += sw * (hit.w / 1000);
      }
      if (wSum > 0) nextTrackRaw /= wSum;
    }

    let nextArtistRaw = 0;
    if (ai !== undefined && ctx.artistWeights.size > 0) {
      let wSum = 0;
      for (const [srcAi, sw] of ctx.artistWeights) {
        wSum += sw;
        const edges = this.artifact.artistTransitions[String(srcAi)];
        if (!edges) continue;
        const hit = edges.find((e) => e.t === ai);
        if (hit) nextArtistRaw += sw * (hit.w / 1000);
      }
      if (wSum > 0) nextArtistRaw /= wSum;
    }

    let bigramArtistRaw = 0;
    if (ai !== undefined && ctx.lastTwoArtists[0] !== null && ctx.lastTwoArtists[1] !== null) {
      const bk = `${ctx.lastTwoArtists[0]}|${ctx.lastTwoArtists[1]}`;
      const edges = this.artifact.artistBigramTransitions[bk];
      const hit = edges?.find((e) => e.t === ai);
      if (hit) bigramArtistRaw = hit.w / 1000;
    }

    let embeddingAttentionScore = 0;
    if (ai !== undefined && ctx.hasSessionEmbedding) {
      const vec = this.artifact.artistEmbeddingsQ8[ai];
      if (vec && vec.length === ctx.sessionEmbedding.length) {
        let dot = 0;
        for (let d = 0; d < vec.length; d += 1) {
          dot += (vec[d]! / 127) * ctx.sessionEmbedding[d]!;
        }
        embeddingAttentionScore = clampNumber((dot + 1) * 0.5, 0, 1);
      }
    }

    const nextTrackScore = clampNumber(Math.tanh(nextTrackRaw * 7.0), 0, 1);
    const nextArtistScore = clampNumber(Math.tanh(nextArtistRaw * 4.5), 0, 1);
    const bigramArtistScore = clampNumber(Math.tanh(bigramArtistRaw * 4.0), 0, 1);

    const tStats = ti !== undefined ? this.artifact.trackSignalStats[String(ti)] : undefined;
    const aStats = ai !== undefined ? this.artifact.artistSignalStats[String(ai)] : undefined;

    const trackIntentionalRatio = tStats ? tStats[0] / 1000 : 0.25;
    const trackExplicitSkipRate = tStats ? tStats[1] / 1000 : 0;
    const trackShuffleSkipRate = tStats ? tStats[2] / 1000 : 0;
    const trackRepeatRate = tStats ? tStats[3] / 1000 : 0;
    const artistIntentionalRatio = aStats ? aStats[0] / 1000 : 0.25;

    const combinedSequenceScore = clampNumber(
      0.38 * nextTrackScore +
        0.26 * nextArtistScore +
        0.16 * bigramArtistScore +
        0.20 * Math.max(0, embeddingAttentionScore - 0.45) * 1.8,
      0,
      1,
    );

    return {
      nextTrackScore: roundNum(nextTrackScore, 4),
      nextArtistScore: roundNum(nextArtistScore, 4),
      bigramArtistScore: roundNum(bigramArtistScore, 4),
      embeddingAttentionScore: roundNum(embeddingAttentionScore, 4),
      combinedSequenceScore: roundNum(combinedSequenceScore, 4),
      trackIntentionalRatio: roundNum(trackIntentionalRatio, 4),
      trackExplicitSkipRate: roundNum(trackExplicitSkipRate, 4),
      trackShuffleSkipRate: roundNum(trackShuffleSkipRate, 4),
      trackRepeatRate: roundNum(trackRepeatRate, 4),
      artistIntentionalRatio: roundNum(artistIntentionalRatio, 4),
    };
  }

  /**
   * Independent sequence-driven candidate retrieval: returns top next track canonical keys
   * and top next artist keys predicted from the current session prefix (NO target injection).
   */
  public retrieveNextCandidates(
    recentPlays: IMusicSessionEvent[],
    nowMs: number,
    maxTrackKeys = 80,
    maxArtistKeys = 25,
  ): { trackCanonicalKeys: string[]; artistKeys: string[] } {
    const ctx = this.prepareSessionContext(recentPlays, nowMs);
    const trackScores = new Map<number, number>();
    const artistScores = new Map<number, number>();

    for (const [srcTi, sw] of ctx.trackWeights) {
      const edges = this.artifact.trackTransitions[String(srcTi)];
      if (!edges) continue;
      for (const e of edges) {
        trackScores.set(e.t, (trackScores.get(e.t) ?? 0) + sw * e.w);
      }
    }

    for (const [srcAi, sw] of ctx.artistWeights) {
      artistScores.set(srcAi, (artistScores.get(srcAi) ?? 0) + sw * 800);
      const edges = this.artifact.artistTransitions[String(srcAi)];
      if (!edges) continue;
      for (const e of edges) {
        artistScores.set(e.t, (artistScores.get(e.t) ?? 0) + sw * e.w);
      }
    }

    if (ctx.lastTwoArtists[0] !== null && ctx.lastTwoArtists[1] !== null) {
      const bk = `${ctx.lastTwoArtists[0]}|${ctx.lastTwoArtists[1]}`;
      const edges = this.artifact.artistBigramTransitions[bk];
      if (edges) {
        for (const e of edges) {
          artistScores.set(e.t, (artistScores.get(e.t) ?? 0) + 1.4 * e.w);
        }
      }
    }

    const trackCanonicalKeys = [...trackScores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, maxTrackKeys)
      .map(([idx]) => this.artifact.trackKeys[idx]!)
      .filter(Boolean);

    const artistKeys = [...artistScores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, maxArtistKeys)
      .map(([idx]) => this.artifact.artistKeys[idx]!)
      .filter(Boolean);

    return { trackCanonicalKeys, artistKeys };
  }
}
