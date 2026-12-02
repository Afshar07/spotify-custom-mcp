import type { CandidatePool, CandidateTrack } from './candidates.ts';
import type { Affinity, ScoreSet } from './scoring.ts';
import type { ListeningSession } from './sessionize.ts';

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
  /** A candidate from an artist in this session gets this bonus. */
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

const DEFAULTS = {
  limit: 10,
  weights: { artist: 0.6, track: 0.4 },
  sessionArtistBonus: 0.2,
  recencyMaxPenalty: 0.3,
  recencyHalfLifeDays: 7,
} satisfies Omit<Required<RankOptions>, 'session' | 'nowMs'>;

const DAY_MS = 86_400_000;

/**
 * Ranks candidate tracks against the listener's affinities.
 *
 * Shadow mode: this only produces an ordered list with an explanation per
 * candidate. Nothing is queued and playback is never touched.
 *
 * - artist affinity carries 0.6, track affinity 0.4 (a known artist with an
 *   unheard track can still rank well)
 * - a candidate by an artist already in the current session gets a small bonus
 * - a track heard recently is penalised, decaying with a 7-day half-life
 * - candidates with a matching, unambiguous play in the current session are excluded
 */
export function rankCandidates(
  pool: CandidatePool,
  scores: ScoreSet,
  options: RankOptions = {},
): RankedCandidate[] {
  const config = { ...DEFAULTS, ...options };
  const weights = options.weights ?? DEFAULTS.weights;
  const nowMs = options.nowMs ?? latestEvidence(scores);

  const trackAffinity = new Map<string, Affinity[]>();
  for (const affinity of scores.tracks) {
    if (affinity.uri === undefined) continue;
    const entries = trackAffinity.get(affinity.uri) ?? [];
    entries.push(affinity);
    trackAffinity.set(affinity.uri, entries);
  }
  const artistAffinity = new Map<string, Affinity>();
  for (const affinity of scores.artists) {
    artistAffinity.set(affinity.artist ?? affinity.key, affinity);
  }
  const sessionSegments = (options.session?.segments ?? []).filter(
    (segment) => !segment.identityAmbiguous,
  );
  const playedThisSession = new Set<string>();
  for (const { uri, name, artist } of sessionSegments) {
    if (uri !== undefined && name !== undefined && artist !== undefined) {
      playedThisSession.add(recordingKey(uri, name, artist));
    }
  }
  const sessionArtists = new Set(
    sessionSegments
      .map((segment) => segment.artist)
      .filter((artist): artist is string => artist !== undefined),
  );

  const ranked: RankedCandidate[] = [];

  for (const candidate of pool.tracks) {
    if (candidate.artists.some((artist) =>
      playedThisSession.has(recordingKey(candidate.uri, candidate.name, artist))
    )) continue;

    const primaryArtist = candidate.artists[0];
    const artistScore = artistAffinity.get(primaryArtist)?.score ?? 0;
    /**
     * URI alone can carry stale labels. Require exact name and an exact candidate
     * artist, and withhold track evidence if multiple identities still match.
     */
    const matches = (trackAffinity.get(candidate.uri) ?? []).filter(
      (affinity) =>
        affinity.name === candidate.name &&
        affinity.artist !== undefined &&
        candidate.artists.includes(affinity.artist),
    );
    const affinity = matches.length === 1 ? matches[0] : undefined;
    const trackScore = affinity?.score ?? 0;

    const sessionFit = sessionArtists.has(primaryArtist) ? config.sessionArtistBonus : 0;

    const heardAt = affinity?.evidence[0]?.atMs;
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
      explanation: explain(candidate, components, primaryArtist, heardAt, nowMs) +
        (matches.length > 1 ? '; track affinity and recency withheld: multiple matching identities' : ''),
    });
  }

  ranked.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name));
  return ranked.slice(0, config.limit);
}

function recordingKey(uri: string, name: string, artist: string): string {
  return JSON.stringify([uri, name, artist]);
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

function latestEvidence(scores: ScoreSet): number {
  let latest = 0;
  for (const track of scores.tracks) {
    const at = track.evidence[0]?.atMs;
    if (at !== undefined && at > latest) latest = at;
  }
  return latest;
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
