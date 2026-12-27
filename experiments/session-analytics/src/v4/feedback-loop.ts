// Lightweight Local Feedback Loop & Blinded A/B Comparison Harness.
// - BlindedComparisonHarness conceals model identities (V3 vs Challenger) as Arm A / Arm B,
//   persists immutable local verdicts, and computes win-rate & exact two-sided binomial p-values.
// - OnlineFeedbackCalibrator learns incrementally from future listening sessions and explicit
//   preference judgments WITHOUT EVER penalizing tracks/artists for interruption skips
//   (logout, device switch, pause/endplay, or uncertain Observer reconstruction).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildCanonicalTrackKey,
  clampNumber,
  roundNum,
  splitArtistCredits,
} from '../../../../src/recommendation/v3/normalize.js';
import type { IMusicInteraction } from '../../../../src/recommendation/v3/types.js';
import { classifyMusicSignal } from './signal-taxonomy.js';

export interface IBlindedTrackSnapshot {
  uri: string;
  title: string;
  artist: string;
  primaryReason?: string;
}

export interface IBlindedTrialRecord {
  trialId: string;
  createdAtIso: string;
  contextSummary: string;
  /** Concealed mapping: only unblinded during aggregate reporting */
  armMapping: {
    A: string;
    B: string;
  };
  armAItems: IBlindedTrackSnapshot[];
  armBItems: IBlindedTrackSnapshot[];
  verdict?: {
    recordedAtIso: string;
    winner: 'A' | 'B' | 'tie';
    fitScoreA?: number;
    fitScoreB?: number;
    note?: string;
  };
}

export interface IBlindedComparisonSummary {
  totalTrials: number;
  judgedTrials: number;
  pendingTrials: number;
  modelWins: Record<string, number>;
  ties: number;
  decisiveTrials: number;
  challengerModel: string;
  baselineModel: string;
  challengerWinRate: number;
  twoSidedBinomialPValue: number;
}

export interface IFeedbackCalibrationState {
  schemaVersion: 1;
  updatedAtIso: string;
  /** Prospective evaluation boundary: events strictly after this timestamp are eligible for prospective eval */
  prospectiveCutoffMs: number;
  processedEventCount: number;
  ignoredInterruptionCount: number;
  /** Bounded additive score calibration per canonical track key in [-0.25, +0.25] */
  trackAdjustments: Record<string, { value: number; updatedMs: number; updates: number }>;
  /** Bounded additive score calibration per primary artist key in [-0.20, +0.20] */
  artistAdjustments: Record<string, { value: number; updatedMs: number; updates: number }>;
  explicitJudgments: Array<{
    recordedAtIso: string;
    canonicalKey: string;
    artistKey: string;
    judgment: 'love' | 'like' | 'not_now' | 'dislike';
    note?: string;
  }>;
}

function createSeededFlip(seedStr: string): boolean {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i += 1) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h & 1) === 1;
}

function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i += 1) s += Math.log(i);
  return s;
}

/** Exact two-sided binomial p-value for `k` wins out of `n` decisive trials (p0 = 0.5). */
function exactTwoSidedBinomialP(k: number, n: number): number {
  if (n <= 0) return 1;
  const tail = Math.min(k, n - k);
  let prob = 0;
  const lnN = logFactorial(n);
  const lnHalfN = n * Math.log(0.5);
  for (let i = 0; i <= tail; i += 1) {
    const lnC = lnN - logFactorial(i) - logFactorial(n - i);
    prob += Math.exp(lnC + lnHalfN);
  }
  return Math.min(1, roundNum(2 * prob, 4));
}

/**
 * Local blinded A/B trial harness for comparing V3 vs any challenger without confirmation bias.
 */
export class BlindedComparisonHarness {
  private readonly storePath: string | null;
  private trials: IBlindedTrialRecord[];

  public constructor(storePath?: string) {
    this.storePath = storePath ?? null;
    if (this.storePath && existsSync(this.storePath)) {
      this.trials = JSON.parse(readFileSync(this.storePath, 'utf8')) as IBlindedTrialRecord[];
    } else {
      this.trials = [];
    }
  }

  private persist(): void {
    if (!this.storePath) return;
    mkdirSync(path.dirname(this.storePath), { recursive: true });
    writeFileSync(this.storePath, JSON.stringify(this.trials, null, 2), 'utf8');
  }

  /**
   * Creates a blinded trial randomly (deterministically by trialId) assigning baseline & challenger to A/B.
   * Returns ONLY the blinded view (never exposes which arm is which!).
   */
  public createTrial(input: {
    trialId: string;
    contextSummary: string;
    baselineModel: string;
    baselineItems: IBlindedTrackSnapshot[];
    challengerModel: string;
    challengerItems: IBlindedTrackSnapshot[];
  }): {
    trialId: string;
    contextSummary: string;
    armA: IBlindedTrackSnapshot[];
    armB: IBlindedTrackSnapshot[];
  } {
    if (this.trials.some((t) => t.trialId === input.trialId)) {
      throw new Error(`Blinded trial already exists: ${input.trialId}`);
    }
    const flip = createSeededFlip(input.trialId);
    const record: IBlindedTrialRecord = {
      trialId: input.trialId,
      createdAtIso: new Date().toISOString(),
      contextSummary: input.contextSummary,
      armMapping: flip
        ? { A: input.challengerModel, B: input.baselineModel }
        : { A: input.baselineModel, B: input.challengerModel },
      armAItems: flip ? input.challengerItems : input.baselineItems,
      armBItems: flip ? input.baselineItems : input.challengerItems,
    };
    this.trials.push(record);
    this.persist();

    return {
      trialId: record.trialId,
      contextSummary: record.contextSummary,
      armA: record.armAItems,
      armB: record.armBItems,
    };
  }

  /**
   * Records an immutable blinded verdict for a trial. Rejects overwrites to preserve evaluation integrity.
   */
  public recordVerdict(
    trialId: string,
    verdict: { winner: 'A' | 'B' | 'tie'; fitScoreA?: number; fitScoreB?: number; note?: string },
  ): void {
    const trial = this.trials.find((t) => t.trialId === trialId);
    if (!trial) throw new Error(`Blinded trial not found: ${trialId}`);
    if (trial.verdict) {
      throw new Error(`Verdict for trial ${trialId} is immutable and already recorded.`);
    }
    trial.verdict = {
      recordedAtIso: new Date().toISOString(),
      ...verdict,
    };
    this.persist();
  }

  /**
   * Unblinds judged trials and summarizes win-rates & exact binomial significance.
   */
  public summarize(baselineModel: string, challengerModel: string): IBlindedComparisonSummary {
    const modelWins: Record<string, number> = {
      [baselineModel]: 0,
      [challengerModel]: 0,
    };
    let judged = 0;
    let ties = 0;

    for (const t of this.trials) {
      if (!t.verdict) continue;
      judged += 1;
      if (t.verdict.winner === 'tie') {
        ties += 1;
      } else {
        const winningModel = t.armMapping[t.verdict.winner];
        modelWins[winningModel] = (modelWins[winningModel] ?? 0) + 1;
      }
    }

    const chalWins = modelWins[challengerModel] ?? 0;
    const baseWins = modelWins[baselineModel] ?? 0;
    const decisive = chalWins + baseWins;

    return {
      totalTrials: this.trials.length,
      judgedTrials: judged,
      pendingTrials: this.trials.length - judged,
      modelWins,
      ties,
      decisiveTrials: decisive,
      challengerModel,
      baselineModel,
      challengerWinRate: decisive > 0 ? roundNum(chalWins / decisive, 4) : 0,
      twoSidedBinomialPValue: exactTwoSidedBinomialP(chalWins, decisive),
    };
  }
}

/**
 * Interruption-safe incremental local feedback calibrator.
 * Strictly ignores `interruption_or_uncertain` signals so phone calls, pauses, logouts,
 * or Observer snapshot breaks NEVER penalize tracks or artists.
 */
export class OnlineFeedbackCalibrator {
  private readonly storePath: string | null;
  private state: IFeedbackCalibrationState;

  public constructor(options?: { storePath?: string; prospectiveCutoffMs?: number }) {
    this.storePath = options?.storePath ?? null;
    if (this.storePath && existsSync(this.storePath)) {
      this.state = JSON.parse(readFileSync(this.storePath, 'utf8')) as IFeedbackCalibrationState;
    } else {
      this.state = {
        schemaVersion: 1,
        updatedAtIso: new Date().toISOString(),
        prospectiveCutoffMs: options?.prospectiveCutoffMs ?? Date.parse('2026-12-31T23:59:59.999Z'),
        processedEventCount: 0,
        ignoredInterruptionCount: 0,
        trackAdjustments: {},
        artistAdjustments: {},
        explicitJudgments: [],
      };
    }
  }

  private persist(): void {
    if (!this.storePath) return;
    mkdirSync(path.dirname(this.storePath), { recursive: true });
    writeFileSync(this.storePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  private applyBoundedDelta(
    map: Record<string, { value: number; updatedMs: number; updates: number }>,
    key: string,
    delta: number,
    nowMs: number,
    bound: number,
  ): void {
    if (!key || delta === 0) return;
    const prev = map[key];
    const decayedPrev = prev
      ? prev.value * Math.pow(0.5, Math.max(0, (nowMs - prev.updatedMs) / (45 * 86_400_000)))
      : 0;
    map[key] = {
      value: roundNum(clampNumber(decayedPrev + delta, -bound, bound), 5),
      updatedMs: nowMs,
      updates: (prev?.updates ?? 0) + 1,
    };
  }

  /**
   * Ingests a new listening session and updates bounded track/artist calibration weights.
   * Interruption & uncertain events produce ZERO negative weight updates.
   */
  public ingestSession(events: IMusicInteraction[]): {
    appliedPositive: number;
    appliedExplicitNegative: number;
    ignoredInterruptions: number;
  } {
    const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs);
    const seenUris = new Set<string>();
    let appliedPositive = 0;
    let appliedExplicitNegative = 0;
    let ignoredInterruptions = 0;

    for (const ev of sorted) {
      const sig = classifyMusicSignal(ev, { priorSessionUris: seenUris });
      seenUris.add(ev.uri);
      this.state.processedEventCount += 1;

      if (sig.isInterruptionOrUncertain) {
        this.state.ignoredInterruptionCount += 1;
        ignoredInterruptions += 1;
        continue;
      }

      const ck = buildCanonicalTrackKey(ev.title, ev.artist);
      const ak = splitArtistCredits(ev.artist, ev.artists)[0] ?? '';

      if (sig.isPositive) {
        const trackDelta =
          sig.kind === 'repeat_play'
            ? 0.065
            : sig.kind === 'intentional_play'
              ? 0.055
              : 0.025;
        this.applyBoundedDelta(this.state.trackAdjustments, ck, trackDelta, ev.timestampMs, 0.25);
        this.applyBoundedDelta(this.state.artistAdjustments, ak, trackDelta * 0.45, ev.timestampMs, 0.2);
        appliedPositive += 1;
      } else if (sig.isExplicitNegative) {
        // Explicit skip gets mild negative update; shuffle skip gets tiny update; interruptions NEVER reach here
        const trackDelta = sig.kind === 'explicit_skip' ? -0.05 : -0.015;
        this.applyBoundedDelta(this.state.trackAdjustments, ck, trackDelta, ev.timestampMs, 0.25);
        this.applyBoundedDelta(this.state.artistAdjustments, ak, trackDelta * 0.25, ev.timestampMs, 0.2);
        appliedExplicitNegative += 1;
      }
    }

    this.state.updatedAtIso = new Date().toISOString();
    this.persist();
    return { appliedPositive, appliedExplicitNegative, ignoredInterruptions };
  }

  /**
   * Records an explicit user preference judgment.
   * Note: `not_now` produces ZERO long-term dislike penalty (only context-specific skip).
   */
  public recordExplicitJudgment(input: {
    title: string;
    artist: string;
    judgment: 'love' | 'like' | 'not_now' | 'dislike';
    nowMs?: number;
    note?: string;
  }): void {
    const nowMs = input.nowMs ?? Date.now();
    const ck = buildCanonicalTrackKey(input.title, input.artist);
    const ak = splitArtistCredits(input.artist)[0] ?? '';

    this.state.explicitJudgments.push({
      recordedAtIso: new Date(nowMs).toISOString(),
      canonicalKey: ck,
      artistKey: ak,
      judgment: input.judgment,
      ...(input.note ? { note: input.note } : {}),
    });

    if (input.judgment === 'love') {
      this.applyBoundedDelta(this.state.trackAdjustments, ck, 0.14, nowMs, 0.25);
      this.applyBoundedDelta(this.state.artistAdjustments, ak, 0.07, nowMs, 0.2);
    } else if (input.judgment === 'like') {
      this.applyBoundedDelta(this.state.trackAdjustments, ck, 0.08, nowMs, 0.25);
      this.applyBoundedDelta(this.state.artistAdjustments, ak, 0.04, nowMs, 0.2);
    } else if (input.judgment === 'dislike') {
      this.applyBoundedDelta(this.state.trackAdjustments, ck, -0.18, nowMs, 0.25);
      this.applyBoundedDelta(this.state.artistAdjustments, ak, -0.04, nowMs, 0.2);
    }
    // `not_now`: intentionally zero long-term negative adjustment!

    this.state.updatedAtIso = new Date().toISOString();
    this.persist();
  }

  /**
   * Returns the decayed additive calibration adjustment for a track at `nowMs`.
   */
  public getTrackCalibration(title: string, artist: string, nowMs: number): number {
    const ck = buildCanonicalTrackKey(title, artist);
    const ak = splitArtistCredits(artist)[0] ?? '';
    const tRec = this.state.trackAdjustments[ck];
    const aRec = this.state.artistAdjustments[ak];

    const tVal = tRec
      ? tRec.value * Math.pow(0.5, Math.max(0, (nowMs - tRec.updatedMs) / (45 * 86_400_000)))
      : 0;
    const aVal = aRec
      ? aRec.value * Math.pow(0.5, Math.max(0, (nowMs - aRec.updatedMs) / (45 * 86_400_000)))
      : 0;

    return roundNum(clampNumber(tVal + 0.5 * aVal, -0.25, 0.25), 5);
  }

  public getState(): IFeedbackCalibrationState {
    return this.state;
  }
}
