import type { CandidatePool, CandidateTrack } from './candidates.ts';
import type { Affinity, ScoreSet } from './scoring.ts';
import type { ListeningSession } from './sessionize.ts';

import type { Prior } from './replay-history.ts';

export interface RankWeights {
  artist: number;
  track: number;
}

export interface RankOptions {
  /** The session being extended; used for context and for exclusion. */
  session?: ListeningSession;
  nowMs?: number;
  limit?: number;
  weights?: RankWeights;
  archive?: { artists: Map<string, Prior>; tracks: Map<string, Prior> };
  /** A candidate from an artist who completed a track in this session gets this bonus. */
  sessionArtistBonus?: number;
  /** Maximum penalty for a candidate heard moments ago. */
  recencyMaxPenalty?: number;
  /** Days after which the recency penalty halves. */
  recencyHalfLifeDays?: number;
}

export interface RankComponents {
  artist: number;
  track: number;
  sessionFit: number;
  recency: number;
}

export interface RankedCandidate extends CandidateTrack {
  rank: number;
  components: RankComponents;
  explanation: string;
}

export interface BaselineIndex {
  trackAffinity: Map<string, Affinity>;
  artistAffinity: Map<string, Affinity>;
  lastPlayed: Map<string, number>;
  latestEvidenceMs: number;
}

const DEFAULTS = {
  limit: 10,
  weights: { artist: 0.6, track: 0.4 },
  sessionArtistBonus: 0.2,
  recencyMaxPenalty: 0.3,
  recencyHalfLifeDays: 7,
} satisfies Omit<Required<RankOptions>, 'session' | 'nowMs' | 'archive'>;

const DAY_MS = 86_400_000;

/**
 * Pre-indexes a baseline ScoreSet into lookup maps and latest evidence timestamp
 * in a single pass over scores.tracks and scores.artists.
 */
export function buildBaselineIndex(scores: ScoreSet): BaselineIndex {
  const trackAffinity = new Map<string, Affinity>();
  const lastPlayed = new Map<string, number>();
  let latestEvidenceMs = 0;

  for (const affinity of scores.tracks) {
    const newest = affinity.evidence[0]?.atMs;
    if (newest !== undefined && newest > latestEvidenceMs) {
      latestEvidenceMs = newest;
    }
    if (affinity.uri !== undefined) {
      trackAffinity.set(affinity.uri, affinity);
      if (newest !== undefined) {
        lastPlayed.set(affinity.uri, newest);
      }
    }
  }

  const artistAffinity = new Map<string, Affinity>();
  for (const affinity of scores.artists) {
    artistAffinity.set(affinity.artist ?? affinity.key, affinity);
  }

  return { trackAffinity, artistAffinity, lastPlayed, latestEvidenceMs };
}

function isBaselineIndex(scores: ScoreSet | BaselineIndex): scores is BaselineIndex {
  return 'trackAffinity' in scores && scores.trackAffinity instanceof Map;
}

/**
 * Ranks candidate tracks against the listener's affinities.
 *
 * Shadow mode: this only produces an ordered list with an explanation per
 * candidate. Nothing is queued and playback is never touched.
 *
 * - artist affinity carries 0.6, track affinity 0.4 (a known artist with an
 *   unheard track can still rank well)
 * - a candidate by an artist who completed a track in the current session gets a small bonus
 * - a track heard recently is penalised, decaying with a 7-day half-life
 * - tracks already played in the current session are excluded
 */
export function rankCandidates(
  pool: CandidatePool,
  scores: ScoreSet | BaselineIndex,
  options: RankOptions = {},
): RankedCandidate[] {
  const config = { ...DEFAULTS, ...options };
  const weights = options.weights ?? DEFAULTS.weights;
  const index = isBaselineIndex(scores) ? scores : buildBaselineIndex(scores);
  // Without an explicit reference time, the session's own end counts too: a
  // session with empty scores must still see its segments for exclusion and
  // context, not be ignored because the latest evidence timestamp is 0.
  const nowMs =
    options.nowMs ?? Math.max(index.latestEvidenceMs, options.session?.endMs ?? 0);

  const { trackAffinity, artistAffinity, lastPlayed } = index;

  // Only segments up to the reference time count for exclusion and session
  // context; a segment later in the wall clock has not happened yet.
  const sessionSegments = (options.session?.segments ?? []).filter(
    (segment) => segment.endMs <= nowMs,
  );
  const playedThisSession = new Set(
    sessionSegments
      .map((segment) => segment.uri)
      .filter((uri): uri is string => uri !== undefined),
  );
  // The session artist bonus reflects positive evidence only: a skipped or
  // unknown segment carries no endorsement and must not reward its artist.
  const sessionArtists = new Set(
    sessionSegments
      .filter((segment) => segment.outcome === 'completed')
      .map((segment) => segment.artist)
      .filter((artist): artist is string => artist !== undefined),
  );

  const ranked: RankedCandidate[] = [];

  for (const candidate of pool.tracks) {
    if (playedThisSession.has(candidate.uri)) continue;

    const primaryArtist = candidate.artists[0];
    const artistScore = blend(artistAffinity.get(primaryArtist), options.archive?.artists.get(primaryArtist));
    const trackScore = blend(trackAffinity.get(candidate.uri), options.archive?.tracks.get(candidate.uri));

    const sessionFit = sessionArtists.has(primaryArtist) ? config.sessionArtistBonus : 0;

    const heardAt = lastPlayed.get(candidate.uri);
    const recency =
      heardAt === undefined
        ? 0
        : -config.recencyMaxPenalty *
          Math.pow(0.5, Math.max(0, nowMs - heardAt) / DAY_MS / config.recencyHalfLifeDays);

    const components: RankComponents = {
      artist: round(weights.artist * artistScore),
      track: round(weights.track * trackScore),
      sessionFit: round(sessionFit),
      recency: round(recency),
    };
    const rank = round(components.artist + components.track + components.sessionFit + components.recency);

    ranked.push({
      ...candidate,
      rank,
      components,
      explanation: explain(candidate, components, primaryArtist, heardAt, nowMs),
    });
  }

  ranked.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name));
  return ranked.slice(0, config.limit);
}

function explain(
  candidate: CandidateTrack,
  components: RankComponents,
  primaryArtist: string,
  heardAt: number | undefined,
  nowMs: number,
): string {
  const parts: string[] = [];
  parts.push(`artist ${signed(components.artist)} (${primaryArtist})`);
  if (components.track !== 0) parts.push(`track ${signed(components.track)}`);
  if (components.sessionFit !== 0) parts.push(`in this session ${signed(components.sessionFit)}`);
  if (heardAt !== undefined) {
    parts.push(`heard ${days(nowMs - heardAt)} ${signed(components.recency)}`);
  }
  return `${candidate.name}: ${parts.join(', ')}`;
}

function days(ms: number): string {
  const value = ms / DAY_MS;
  if (value < 1) return 'today';
  return `${Math.round(value)} d ago`;
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function blend(observer: Affinity | undefined, prior: Prior | undefined): number {
  const baseline = observer?.score ?? 0;
  if (!prior) return baseline;
  const share = 0.25 * (1 - (observer?.confidence ?? 0));
  return (1 - share) * baseline + share * prior.sum / prior.count;
}
