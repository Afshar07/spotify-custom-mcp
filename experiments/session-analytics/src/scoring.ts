import type { ListeningSession, PlaySegment, SegmentOutcome } from './sessionize.ts';

export interface Evidence {
  atMs: number;
  outcome: SegmentOutcome;
  /** True when the same track already contributed scored evidence in this session. */
  replay: boolean;
  signal: number;
  weight: number;
  /** 0..1, from the half-life decay. */
  decay: number;
  /** signal × weight × decay, the value this play contributed. */
  contribution: number;
}

export interface Affinity {
  key: string;
  uri?: string;
  name?: string;
  artist?: string;
  /** Weighted average in [−1, +1]. 0 means "no opinion", not "neutral". */
  score: number;
  /** 0..1, saturating with the amount of decayed evidence behind the score. */
  confidence: number;
  plays: number;
  evidence: Evidence[];
}

export interface ScoreSet {
  tracks: Affinity[];
  artists: Affinity[];
}

export interface ScoringOptions {
  /** Days after which old evidence counts half. */
  halfLifeDays?: number;
  /** Reference time for decay; defaults to the latest segment end. */
  nowMs?: number;
  /** Weight multiplier for repeats of previously scored tracks in the same session. */
  replayWeight?: number;
  /** A track's evidence counts this much toward its artist. */
  artistWeightFactor?: number;
  /** Minimum listened time for weak positive evidence at session end. */
  skipThresholdMs?: number;
}

const DAY_MS = 86_400_000;

const DEFAULTS = {
  halfLifeDays: 30,
  replayWeight: 1.5,
  artistWeightFactor: 0.5,
  skipThresholdMs: 30_000,
} satisfies Omit<Required<ScoringOptions>, 'nowMs'>;

interface Accumulator {
  key: string;
  uri?: string;
  name?: string;
  artist?: string;
  numerator: number;
  denominator: number;
  plays: number;
  evidence: Evidence[];
}

/**
 * Turns play segments into deterministic per-track and per-artist affinities.
 *
 * `score` is a weighted average of signals, so it stays in [−1, +1] and does not
 * grow with the number of plays; `confidence` grows with the amount of decayed
 * evidence. Every score keeps its evidence list, so a recommendation can always
 * be explained by the plays that produced it.
 *
 * Signals:
 * - completed (≥90 % of the track): +1.0, weight 1.0
 * - noncompleted next-track transition: no verdict (intent is not observable)
 * - the session ended mid-track after ≥skipThresholdMs: +0.3, weight 0.5
 * - the session ended after <skipThresholdMs: no verdict
 * - ambiguous track identity: no verdict, including completed plays
 *
 * A within-session replay multiplies the weight only when an earlier play of
 * the same track contributed scored evidence.
 */
export function score(sessions: ListeningSession[], options: ScoringOptions = {}): ScoreSet {
  const config = { ...DEFAULTS, ...options };
  const nowMs = options.nowMs ?? latestEnd(sessions);
  const tracks = new Map<string, Accumulator>();
  const artists = new Map<string, Accumulator>();

  for (const session of sessions) {
    const seen = new Set<string>();

    for (const segment of session.segments) {
      const base = baseSignal(segment, config.skipThresholdMs);
      if (base.weight === 0) continue;

      const key = trackKey(segment);
      const replay = seen.has(key);
      seen.add(key);

      const weight = base.weight * (replay ? config.replayWeight : 1);
      const decay = decayFactor(segment.endMs, nowMs, config.halfLifeDays);
      const contribution = base.signal * weight * decay;

      const evidence: Evidence = {
        atMs: segment.endMs,
        outcome: segment.outcome,
        replay,
        signal: base.signal,
        weight: round(weight),
        decay: round(decay),
        contribution: round(contribution),
      };

      accumulate(tracks, key, segment, evidence, contribution, weight, decay);
      if (segment.artist !== undefined) {
        accumulate(
          artists,
          segment.artist,
          segment,
          {
            ...evidence,
            weight: round(weight * config.artistWeightFactor),
            contribution: round(contribution * config.artistWeightFactor),
          },
          contribution * config.artistWeightFactor,
          weight * config.artistWeightFactor,
          decay,
        );
      }
    }
  }

  return {
    tracks: finalize(tracks),
    artists: finalize(artists),
  };
}

/** Signal and weight for one play, before recency. */
export function baseSignal(
  segment: PlaySegment,
  skipThresholdMs: number,
): { signal: number; weight: number } {
  if (segment.identityAmbiguous) return { signal: 0, weight: 0 };

  if (segment.outcome === 'completed') return { signal: 1, weight: 1 };

  if (segment.endedBy === 'next_track') {
    return { signal: 0, weight: 0 };
  }

  // A short session tail is ambiguous; a longer partial is weak positive evidence.
  return segment.listenedMs < skipThresholdMs
    ? { signal: 0, weight: 0 }
    : { signal: 0.3, weight: 0.5 };
}

export function decayFactor(atMs: number, nowMs: number, halfLifeDays: number): number {
  const ageDays = Math.max(0, (nowMs - atMs) / DAY_MS);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

/** Same identity rule as segmentation: the URI alone is not safe. */
export function trackKey(segment: PlaySegment): string {
  return [segment.uri ?? '', segment.name ?? '', segment.artist ?? ''].join('|');
}

function accumulate(
  target: Map<string, Accumulator>,
  key: string,
  segment: PlaySegment,
  evidence: Evidence,
  contribution: number,
  weight = evidence.weight,
  decay = evidence.decay,
): void {
  const accumulator = target.get(key) ?? {
    key,
    numerator: 0,
    denominator: 0,
    plays: 0,
    evidence: [],
  };

  accumulator.numerator += contribution;
  accumulator.denominator += weight * decay;
  accumulator.plays += 1;
  accumulator.evidence.push(evidence);

  if (segment.uri !== undefined) accumulator.uri = segment.uri;
  if (segment.name !== undefined) accumulator.name = segment.name;
  if (segment.artist !== undefined) accumulator.artist = segment.artist;

  target.set(key, accumulator);
}

function finalize(accumulators: Map<string, Accumulator>): Affinity[] {
  return [...accumulators.values()]
    .map((accumulator) => {
      const scoreValue =
        accumulator.denominator === 0 ? 0 : accumulator.numerator / accumulator.denominator;

      const affinity: Affinity = {
        key: accumulator.key,
        score: round(clamp(scoreValue, -1, 1)),
        confidence: round(accumulator.denominator / (accumulator.denominator + 1)),
        plays: accumulator.plays,
        evidence: [...accumulator.evidence].sort((a, b) => b.atMs - a.atMs),
      };
      if (accumulator.uri !== undefined) affinity.uri = accumulator.uri;
      if (accumulator.name !== undefined) affinity.name = accumulator.name;
      if (accumulator.artist !== undefined) affinity.artist = accumulator.artist;
      return affinity;
    })
    .sort((a, b) => b.score - a.score || b.confidence - a.confidence);
}

function latestEnd(sessions: ListeningSession[]): number {
  let latest = 0;
  for (const session of sessions) {
    for (const segment of session.segments) {
      if (segment.endMs > latest) latest = segment.endMs;
    }
  }
  return latest;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
