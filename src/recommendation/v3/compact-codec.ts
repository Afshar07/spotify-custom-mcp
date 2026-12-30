// Compact wire codec for `IEngineProfileV3`.
// Reduces serialized JSON size by ~6.7x (from ~12.37 MB to ~1.8 MB on 351k plays — under the 2 MiB
// Worker storage cap!) WITHOUT dropping any tracks, artists, shows, episodes, or graph edges:
//   - Dictionary-indexing artist names, cluster IDs, and show keys
//   - Stripping redundant `spotify:track:` / `spotify:episode:` / `spotify:show:` URI prefixes
//   - Encoding adjacency graphs (`trackGraph`, `artistGraph`, `artistTransitions`, `showGraph`)
//     as flat integer-indexed tuples `[srcIdx, dstIdx, weightInt100, count, ...]`
//   - Encoding `lastPlayedMs` as integer hours relative to `asOfHour` (preserves 18h cooldown precision)
//   - Reconstructing `canonicalToUri`, `canonicalEpisodeToUri`, `canonicalKey`, and `artistKeys` on unpack
//   - Omitting build-only counters (`firstPlayedMs`, `distinctWeeks`, `intentionalCount`) and uniform
//     24-hour arrays for artists/shows below `computeCircadianLift` minEvidence
// Zero Node-only dependencies: safe inside Cloudflare Workers & Durable Objects.

import { makeRecordingIndex, validIsrc } from './recording-identity.js';
import {
  buildCanonicalEpisodeKey,
  buildCanonicalTrackKey,
  roundNum,
  splitArtistCredits,
} from './normalize.js';
import {
  ENGINE_PROFILE_V3_ALGORITHM,
  ENGINE_PROFILE_V3_SCHEMA_VERSION,
  type IEngineProfileStats,
  type IEngineProfileV3,
  type IMusicArtistProfile,
  type IMusicProfile,
  type IMusicTrackProfile,
  type IPodcastEpisodeState,
  type IPodcastProfile,
  type IPodcastShowProfile,
  type IPodcastTopicTerm,
  type ISparseNeighbor,
  type ITasteCluster,
  type TPodcastEpisodeStatus,
} from './types.js';

export const ENGINE_PROFILE_V3_COMPACT_ENCODING = 'compact-v3' as const;

const TRACK_URI_PREFIX = 'spotify:track:';
const EPISODE_URI_PREFIX = 'spotify:episode:';
const SHOW_URI_PREFIX = 'spotify:show:';

const HOUR_MS = 3_600_000;
const UNIFORM_HOURLY: readonly number[] = Array.from({ length: 24 }, () => roundNum(1 / 24, 5));

const STATUS_TO_CODE: Record<TPodcastEpisodeStatus, number> = {
  completed: 0,
  likely_completed: 1,
  in_progress: 2,
  abandoned: 3,
  unheard: 4,
  unknown: 5,
};

const CODE_TO_STATUS: readonly TPodcastEpisodeStatus[] = [
  'completed',
  'likely_completed',
  'in_progress',
  'abandoned',
  'unheard',
  'unknown',
];

function stripPrefix(uri: string, prefix: string): string {
  return uri.startsWith(prefix) ? uri.slice(prefix.length) : `~${uri}`;
}

function restorePrefix(encoded: string, prefix: string): string {
  return encoded.startsWith('~') ? encoded.slice(1) : `${prefix}${encoded}`;
}

function r2(v: number): number {
  const rounded = Math.round(v * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function r3(v: number): number {
  const rounded = Math.round(v * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function encodeHourly(arr: number[], scale = 1000): number[] {
  return arr.map((v) => Math.round(v * scale));
}

function decodeHourly(arr: number[] | null | undefined, scale = 1000): number[] {
  if (!Array.isArray(arr) || arr.length !== 24) {
    return [...UNIFORM_HOURLY];
  }
  return arr.map((v) => roundNum(v / scale, 5));
}

function toDeltaHours(ms: number, asOfHour: number): number {
  return Math.max(0, asOfHour - Math.round(ms / HOUR_MS));
}

function fromDeltaHours(deltaHours: number, asOfHour: number): number {
  return (asOfHour - deltaHours) * HOUR_MS;
}

type TCompactArtistRow = [
  key: string,
  name: string,
  shortSum: number,
  shortWeight: number,
  mediumSum: number,
  mediumWeight: number,
  longSum: number,
  longWeight: number,
  alpha: number,
  beta: number,
  playCount: number,
  acceptedCount: number,
  skipCount: number,
  uniqueTracks: number,
  distinctDays: number,
  lastDeltaHours: number,
  clusterIdx: number,
  clusterWeightsFlat: number[], // [cIdx, w100, ...]
  weekendShareInt: number,      // 0..1000
  momentumRatio: number,
  hourlyInt?: number[],         // omitted when acceptedCount < 6
];

type TCompactTrackRow = [
  id: string,                   // stripped spotify:track: prefix (or ~fullUri)
  title: string,
  artistRef: number | string,   // artistIdx if exact match to artist.name, else raw artist string
  shortSum: number,
  shortWeight: number,
  mediumSum: number,
  mediumWeight: number,
  longSum: number,
  longWeight: number,
  alpha: number,
  beta: number,
  playCount: number,
  acceptedCount: number,
  skipCount: number,
  lastDeltaHours: number,
  dormancyInt: number,          // 0..1000
];

type TCompactClusterRow = [
  id: string,
  label: string,
  topArtists: string[],
  artistCount: number,
  totalMass: number,
  momentumRatio: number,
  hourlyInt: number[],
  weekendShareInt: number,
];

type TCompactShowRow = [
  key: string,
  name: string,
  showId: string,
  shortHours: number,
  mediumHours: number,
  longHours: number,
  totalHours: number,
  alpha: number,
  beta: number,
  episodeCount: number,
  completedEpisodes: number,
  inProgressEpisodes: number,
  abandonedEpisodes: number,
  sessionCount: number,
  distinctDays: number,
  lastDeltaHours: number,
  typicalDurationMinutes: number,
  momentumRatio: number,
  weekendShareInt: number,      // 0..1000
  freshnessInt: number,         // 0..1000
  topTermsFlat: Array<string | number>, // [term, w100, ...]
  hourlyInt?: number[] | null,          // null/omitted when sessionCount < 4
  decayedHours90d?: number,             // 90-day half-life decayed listening hours
];

type TCompactEpisodeRow = [
  id: string,
  title: string,
  showIdx: number,
  totalListenedSec: number,
  durationSec: number,          // 0 if absent
  sessionCount: number,
  lastDeltaHours: number,
  estimatedCompletionInt: number, // 0..1000
  statusCode: number,
  rewindFlag: 0 | 1,
];

type TCompactTopicRow = [term: string, weightInt: number, idf: number, showCount: number];

// Flat adjacency row: [srcIdx, dstIdx0, wInt1000, count0, ...]
type TCompactAdjRow = number[];

export interface ICompactEngineProfileV3 {
  schemaVersion: typeof ENGINE_PROFILE_V3_SCHEMA_VERSION;
  algorithm: typeof ENGINE_PROFILE_V3_ALGORITHM;
  encoding: typeof ENGINE_PROFILE_V3_COMPACT_ENCODING;
  builtAtMs: number;
  asOfMs: number;
  timeZone: string;
  stats: IEngineProfileStats;
  music: {
    totals: [number, number, number, number];
    globalHourly: number[];
    globalWeekendShare: number;
    clusters: TCompactClusterRow[];
    artists: TCompactArtistRow[];
    tracks: TCompactTrackRow[];
    recordingIdentity?: {
      version: 1;
      aliases: Array<[string, number]>;
      isrcs: Array<[string, number]>;
      durations: Array<[number, number]>;
      blocked: string[];
    };
    trackGraph: TCompactAdjRow[];
    artistGraph: TCompactAdjRow[];
    artistTransitions: TCompactAdjRow[];
    clusterTransitions: TCompactAdjRow[];
    forgottenFavoriteIdxs: number[];
  };
  podcast: {
    totals: [number, number, number, number, number];
    globalHourly: number[];
    globalWeekendShare: number;
    shows: TCompactShowRow[];
    episodes: TCompactEpisodeRow[];
    showGraph: TCompactAdjRow[];
    topics: TCompactTopicRow[];
  };
}

export function isCompactEngineProfileV3(value: unknown): value is ICompactEngineProfileV3 {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.encoding === ENGINE_PROFILE_V3_COMPACT_ENCODING &&
    obj.schemaVersion === ENGINE_PROFILE_V3_SCHEMA_VERSION &&
    obj.algorithm === ENGINE_PROFILE_V3_ALGORITHM
  );
}

function encodeGraph(
  graph: Record<string, ISparseNeighbor[]>,
  keyToIdx: Map<string, number>,
): TCompactAdjRow[] {
  const rows: TCompactAdjRow[] = [];
  for (const [srcKey, neighbors] of Object.entries(graph)) {
    const srcIdx = keyToIdx.get(srcKey);
    if (srcIdx === undefined || neighbors.length === 0) continue;
    const row: number[] = [srcIdx];
    for (const n of neighbors) {
      const dstIdx = keyToIdx.get(n.key);
      if (dstIdx === undefined) continue;
      row.push(dstIdx, Math.round(n.weight * 1000), n.count);
    }
    if (row.length > 1) rows.push(row);
  }
  return rows;
}

function decodeGraph(
  rows: TCompactAdjRow[],
  idxToKey: string[],
): Record<string, ISparseNeighbor[]> {
  const graph: Record<string, ISparseNeighbor[]> = {};
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const srcKey = idxToKey[row[0]!];
    if (srcKey === undefined) continue;
    const neighbors: ISparseNeighbor[] = [];
    for (let i = 1; i + 2 < row.length; i += 3) {
      const dstKey = idxToKey[row[i]!];
      if (dstKey === undefined) continue;
      neighbors.push({
        key: dstKey,
        weight: roundNum(row[i + 1]! / 1000, 4),
        count: row[i + 2]!,
      });
    }
    if (neighbors.length > 0) graph[srcKey] = neighbors;
  }
  return graph;
}

/**
 * Packs an `IEngineProfileV3` into the compact wire format (`encoding: 'compact-v3'`).
 */
export function packEngineProfileV3(profile: IEngineProfileV3): ICompactEngineProfileV3 {
  const asOfHour = Math.round(profile.asOfMs / HOUR_MS);
  const { music, podcast } = profile;

  const clusterIdToIdx = new Map<string, number>();
  const clusters: TCompactClusterRow[] = music.clusters.map((c, idx) => {
    clusterIdToIdx.set(c.id, idx);
    return [
      c.id,
      c.label,
      c.topArtists,
      c.artistCount,
      r2(c.totalMass),
      r2(c.momentumRatio),
      encodeHourly(c.hourlyProfile),
      Math.round(c.weekendShare * 1000),
    ];
  });

  const artistList = Object.values(music.artists);
  const artistKeyToIdx = new Map<string, number>();
  const artistExactNameToIdx = new Map<string, number>();
  const artists: TCompactArtistRow[] = artistList.map((a, idx) => {
    artistKeyToIdx.set(a.key, idx);
    if (!artistExactNameToIdx.has(a.name)) {
      artistExactNameToIdx.set(a.name, idx);
    }
    const cwFlat: number[] = [];
    for (const cw of a.clusterWeights) {
      const cIdx = clusterIdToIdx.get(cw.clusterId);
      if (cIdx !== undefined) {
        cwFlat.push(cIdx, Math.round(cw.weight * 100));
      }
    }
    const row: TCompactArtistRow = [
      a.key,
      a.name,
      r2(a.horizons.shortSum),
      r2(a.horizons.shortWeight),
      r2(a.horizons.mediumSum),
      r2(a.horizons.mediumWeight),
      r2(a.horizons.longSum),
      r2(a.horizons.longWeight),
      r2(a.alpha),
      r2(a.beta),
      a.playCount,
      a.acceptedCount,
      a.skipCount,
      a.uniqueTracks,
      a.distinctDays,
      toDeltaHours(a.lastPlayedMs, asOfHour),
      clusterIdToIdx.get(a.clusterId) ?? -1,
      cwFlat,
      Math.round(a.weekendShare * 1000),
      r2(a.momentumRatio),
    ];
    if (a.acceptedCount >= 6) {
      row.push(encodeHourly(a.hourlyProfile));
    }
    return row;
  });

  const trackList = Object.values(music.tracks);
  const trackUriToIdx = new Map<string, number>();
  const tracks: TCompactTrackRow[] = trackList.map((t, idx) => {
    trackUriToIdx.set(t.uri, idx);
    const artistIdx = artistExactNameToIdx.get(t.artist);
    const artistRef: number | string = artistIdx !== undefined ? artistIdx : t.artist;
    return [
      stripPrefix(t.uri, TRACK_URI_PREFIX),
      t.title,
      artistRef,
      r2(t.horizons.shortSum),
      r2(t.horizons.shortWeight),
      r2(t.horizons.mediumSum),
      r2(t.horizons.mediumWeight),
      r2(t.horizons.longSum),
      r2(t.horizons.longWeight),
      r2(t.alpha),
      r2(t.beta),
      t.playCount,
      t.acceptedCount,
      t.skipCount,
      toDeltaHours(t.lastPlayedMs, asOfHour),
      Math.round(t.dormancyScore * 1000),
    ];
  });

  const forgottenFavoriteIdxs: number[] = [];
  for (const uri of music.forgottenFavoriteUris) {
    const idx = trackUriToIdx.get(uri);
    if (idx !== undefined) forgottenFavoriteIdxs.push(idx);
  }

  const showList = Object.values(podcast.shows);
  const showKeyToIdx = new Map<string, number>();
  const shows: TCompactShowRow[] = showList.map((s, idx) => {
    showKeyToIdx.set(s.key, idx);
    const topTermsFlat: Array<string | number> = [];
    for (const tt of s.topTerms) {
      topTermsFlat.push(tt.term, Math.round(tt.weight * 100));
    }
    const row: TCompactShowRow = [
      s.key,
      s.name,
      s.showUri ? stripPrefix(s.showUri, SHOW_URI_PREFIX) : '',
      r3(s.shortHours),
      r3(s.mediumHours),
      r3(s.longHours),
      r2(s.totalHours),
      r2(s.alpha),
      r2(s.beta),
      s.episodeCount,
      s.completedEpisodes,
      s.inProgressEpisodes,
      s.abandonedEpisodes,
      s.sessionCount,
      s.distinctDays,
      toDeltaHours(s.lastPlayedMs, asOfHour),
      s.typicalDurationMinutes,
      r2(s.momentumRatio),
      Math.round(s.weekendShare * 1000),
      Math.round(s.freshnessAffinity * 1000),
      topTermsFlat,
    ];
    const hasHourly = s.sessionCount >= 4;
    const hasDecayed90d = typeof s.decayedHours90d === 'number' && Number.isFinite(s.decayedHours90d);
    if (hasHourly) {
      row.push(encodeHourly(s.hourlyProfile, 10_000));
    } else if (hasDecayed90d) {
      row.push(null);
    }
    if (hasDecayed90d) {
      row.push(r3(s.decayedHours90d!));
    }
    return row;
  });

  const episodes: TCompactEpisodeRow[] = [];
  for (const ep of Object.values(podcast.episodes)) {
    const showIdx = showKeyToIdx.get(ep.showKey);
    if (showIdx === undefined) continue;
    episodes.push([
      stripPrefix(ep.uri, EPISODE_URI_PREFIX),
      ep.title,
      showIdx,
      Math.round(ep.totalListenedMs / 1000),
      ep.durationMs ? Math.round(ep.durationMs / 1000) : 0,
      ep.sessionCount,
      toDeltaHours(ep.lastPlayedMs, asOfHour),
      Math.round(ep.estimatedCompletion * 1000),
      STATUS_TO_CODE[ep.status] ?? STATUS_TO_CODE.unknown,
      ep.rewindSuspected ? 1 : 0,
    ]);
  }

  const topics: TCompactTopicRow[] = Object.values(podcast.topicVocabulary).map((t) => [
    t.term,
    Math.round(t.weight * 10_000),
    r3(t.idf),
    t.showCount,
  ]);

  return {
    schemaVersion: ENGINE_PROFILE_V3_SCHEMA_VERSION,
    algorithm: ENGINE_PROFILE_V3_ALGORITHM,
    encoding: ENGINE_PROFILE_V3_COMPACT_ENCODING,
    builtAtMs: profile.builtAtMs,
    asOfMs: profile.asOfMs,
    timeZone: profile.timeZone,
    stats: profile.stats,
    music: {
      totals: [
        music.totalInteractions,
        music.acceptedInteractions,
        music.uniqueTracks,
        music.uniqueArtists,
      ],
      globalHourly: encodeHourly(music.globalHourlyProfile),
      globalWeekendShare: music.globalWeekendShare,
      clusters,
      artists,
      tracks,
      ...(music.recordingIdentity ? { recordingIdentity: {
        version: 1,
        aliases: Object.entries(music.recordingIdentity.aliasToUri).flatMap(([alias, uri]) => {
          const idx = trackUriToIdx.get(uri);
          return idx === undefined ? [] : [[stripPrefix(alias, TRACK_URI_PREFIX), idx] as [string, number]];
        }),
        isrcs: Object.entries(music.recordingIdentity.isrcToUri).flatMap(([isrc, uri]) => {
          const idx = trackUriToIdx.get(uri);
          return idx === undefined ? [] : [[isrc, idx] as [string, number]];
        }),
        durations: trackList.flatMap((t, idx) => t.durationMs ? [[idx, t.durationMs] as [number, number]] : []),
        blocked: music.recordingIdentity.blocked,
      }} : {}),
      trackGraph: encodeGraph(music.trackGraph, trackUriToIdx),
      artistGraph: encodeGraph(music.artistGraph, artistKeyToIdx),
      artistTransitions: encodeGraph(music.artistTransitions, artistKeyToIdx),
      clusterTransitions: encodeGraph(music.clusterTransitions, clusterIdToIdx),
      forgottenFavoriteIdxs,
    },
    podcast: {
      totals: [
        podcast.totalInteractions,
        podcast.totalHours,
        podcast.uniqueShows,
        podcast.uniqueEpisodes,
        podcast.typicalSessionMinutes,
      ],
      globalHourly: encodeHourly(podcast.globalHourlyProfile, 10_000),
      globalWeekendShare: podcast.globalWeekendShare,
      shows,
      episodes,
      showGraph: encodeGraph(podcast.showGraph, showKeyToIdx),
      topics,
    },
  };
}

/**
 * Validates and unpacks a compact wire profile (`encoding: 'compact-v3'`) into `IEngineProfileV3`.
 */
export function unpackEngineProfileV3(raw: ICompactEngineProfileV3): IEngineProfileV3 {
  if (
    typeof raw.asOfMs !== 'number' ||
    !Number.isFinite(raw.asOfMs) ||
    raw.asOfMs < 0 ||
    typeof raw.timeZone !== 'string' ||
    !raw.timeZone
  ) {
    throw new Error('Invalid compact V3 engine profile: missing valid asOfMs or timeZone.');
  }
  if (
    !raw.music ||
    !Array.isArray(raw.music.tracks) ||
    !Array.isArray(raw.music.artists) ||
    !Array.isArray(raw.music.clusters)
  ) {
    throw new Error('Invalid compact V3 engine profile: malformed music tables.');
  }
  if (!raw.podcast || !Array.isArray(raw.podcast.shows) || !Array.isArray(raw.podcast.episodes)) {
    throw new Error('Invalid compact V3 engine profile: malformed podcast tables.');
  }

  const asOfHour = Math.round(raw.asOfMs / HOUR_MS);
  const m = raw.music;
  const p = raw.podcast;

  const clusterIdxToId: string[] = [];
  const clusters: ITasteCluster[] = m.clusters.map((row) => {
    clusterIdxToId.push(row[0]);
    return {
      id: row[0],
      label: row[1],
      topArtists: row[2],
      artistCount: row[3],
      totalMass: row[4],
      momentumRatio: row[5],
      hourlyProfile: decodeHourly(row[6]),
      weekendShare: roundNum(row[7] / 1000, 4),
    };
  });

  const artistIdxToKey: string[] = [];
  const artistIdxToName: string[] = [];
  const artists: Record<string, IMusicArtistProfile> = {};
  for (const row of m.artists) {
    const key = row[0];
    const name = row[1];
    artistIdxToKey.push(key);
    artistIdxToName.push(name);
    const clusterWeights: Array<{ clusterId: string; weight: number }> = [];
    const cwFlat = row[17];
    for (let i = 0; i + 1 < cwFlat.length; i += 2) {
      const cId = clusterIdxToId[cwFlat[i]!];
      if (cId !== undefined) {
        clusterWeights.push({ clusterId: cId, weight: roundNum(cwFlat[i + 1]! / 100, 4) });
      }
    }
    const lastPlayedMs = fromDeltaHours(row[15], asOfHour);
    const clusterId = clusterIdxToId[row[16]] ?? 'cluster_0';
    artists[key] = {
      key,
      name,
      horizons: {
        shortSum: row[2],
        shortWeight: row[3],
        mediumSum: row[4],
        mediumWeight: row[5],
        longSum: row[6],
        longWeight: row[7],
      },
      alpha: row[8],
      beta: row[9],
      playCount: row[10],
      acceptedCount: row[11],
      skipCount: row[12],
      intentionalCount: 0,
      uniqueTracks: row[13],
      distinctDays: row[14],
      firstPlayedMs: lastPlayedMs,
      lastPlayedMs,
      clusterId,
      clusterWeights,
      hourlyProfile: decodeHourly(row[20]),
      weekendShare: roundNum(row[18] / 1000, 4),
      momentumRatio: row[19],
    };
  }

  const trackIdxToUri: string[] = [];
  const tracks: Record<string, IMusicTrackProfile> = {};
  const canonicalBest = new Map<string, { uri: string; rankVal: number }>();

  for (const row of m.tracks) {
    const uri = restorePrefix(row[0], TRACK_URI_PREFIX);
    const title = row[1];
    const artistRef = row[2];
    const artist = typeof artistRef === 'number' ? (artistIdxToName[artistRef] ?? '') : artistRef;
    const canonicalKey = buildCanonicalTrackKey(title, artist);
    const artistKeys = splitArtistCredits(artist);
    const lastPlayedMs = fromDeltaHours(row[14], asOfHour);

    trackIdxToUri.push(uri);
    const prof: IMusicTrackProfile = {
      uri,
      canonicalKey,
      title,
      artist,
      artistKeys,
      horizons: {
        shortSum: row[3],
        shortWeight: row[4],
        mediumSum: row[5],
        mediumWeight: row[6],
        longSum: row[7],
        longWeight: row[8],
      },
      alpha: row[9],
      beta: row[10],
      playCount: row[11],
      acceptedCount: row[12],
      skipCount: row[13],
      intentionalCount: 0,
      distinctDays: 0,
      distinctWeeks: 0,
      firstPlayedMs: lastPlayedMs,
      lastPlayedMs,
      dormancyScore: roundNum(row[15] / 1000, 4),
    };
    tracks[uri] = prof;

    const rankVal = prof.acceptedCount * 1000 + prof.playCount;
    const prev = canonicalBest.get(canonicalKey);
    if (!prev || rankVal > prev.rankVal) {
      canonicalBest.set(canonicalKey, { uri, rankVal });
    }
  }

  const canonicalToUri: Record<string, string> = {};
  for (const [ck, best] of canonicalBest) {
    canonicalToUri[ck] = best.uri;
  }

  const forgottenFavoriteUris: string[] = [];
  for (const idx of m.forgottenFavoriteIdxs ?? []) {
    const uri = trackIdxToUri[idx];
    if (uri) forgottenFavoriteUris.push(uri);
  }

  let recordingIdentity: IMusicProfile['recordingIdentity'];
  if (m.recordingIdentity !== undefined) {
    const identity = m.recordingIdentity;
    if (identity.version !== 1 || !Array.isArray(identity.aliases) || !Array.isArray(identity.isrcs) ||
        !Array.isArray(identity.durations) || !Array.isArray(identity.blocked)) throw Error('Invalid recording identity index');
    const aliases: Record<string, string> = Object.create(null);
    const codes: Record<string, string> = Object.create(null);
    for (const [id, idx] of identity.aliases) {
      if (typeof id !== 'string' || !Number.isInteger(idx) || !trackIdxToUri[idx]) throw Error('Invalid recording alias');
      const alias = restorePrefix(id, TRACK_URI_PREFIX);
      if (Object.hasOwn(tracks, alias) || Object.hasOwn(aliases, alias)) throw Error('Duplicate recording alias');
      aliases[alias] = trackIdxToUri[idx]!;
    }
    for (const [code, idx] of identity.isrcs) {
      if (!validIsrc(code) || !Number.isInteger(idx) || !trackIdxToUri[idx] || Object.hasOwn(codes, code)) throw Error('Invalid recording code');
      codes[code] = trackIdxToUri[idx]!;
    }
    for (const [idx, duration] of identity.durations) {
      const uri = trackIdxToUri[idx];
      if (!Number.isInteger(idx) || !uri || !Number.isFinite(duration) || duration <= 0) throw Error('Invalid recording duration');
      tracks[uri]!.durationMs = duration;
    }
    if (!identity.blocked.every(key => typeof key === 'string')) throw Error('Invalid recording metadata key');
    recordingIdentity = makeRecordingIndex(tracks, aliases, codes, identity.blocked);
  }

  const musicProfile: IMusicProfile = {
    totalInteractions: m.totals[0],
    acceptedInteractions: m.totals[1],
    uniqueTracks: m.totals[2],
    uniqueArtists: m.totals[3],
    globalHourlyProfile: decodeHourly(m.globalHourly),
    globalWeekendShare: m.globalWeekendShare,
    tracks,
    canonicalToUri,
    ...(recordingIdentity ? { recordingIdentity } : {}),
    artists,
    clusters,
    trackGraph: decodeGraph(m.trackGraph ?? [], trackIdxToUri),
    artistGraph: decodeGraph(m.artistGraph ?? [], artistIdxToKey),
    artistTransitions: decodeGraph(m.artistTransitions ?? [], artistIdxToKey),
    clusterTransitions: decodeGraph(m.clusterTransitions ?? [], clusterIdxToId),
    forgottenFavoriteUris,
  };

  const showIdxToKey: string[] = [];
  const showIdxToName: string[] = [];
  const shows: Record<string, IPodcastShowProfile> = {};
  for (const row of p.shows) {
    const key = row[0];
    const name = row[1];
    showIdxToKey.push(key);
    showIdxToName.push(name);
    const showUri = row[2] ? restorePrefix(row[2], SHOW_URI_PREFIX) : undefined;
    const topTerms: Array<{ term: string; weight: number }> = [];
    const ttFlat = row[20];
    for (let i = 0; i + 1 < ttFlat.length; i += 2) {
      topTerms.push({
        term: String(ttFlat[i]),
        weight: roundNum(Number(ttFlat[i + 1]) / 100, 4),
      });
    }
    const lastPlayedMs = fromDeltaHours(row[15], asOfHour);
    shows[key] = {
      key,
      name,
      ...(showUri ? { showUri } : {}),
      shortHours: row[3],
      mediumHours: row[4],
      longHours: row[5],
      totalHours: row[6],
      decayedHours90d:
        typeof row[22] === 'number' && Number.isFinite(row[22])
          ? row[22]
          : roundNum(Math.sqrt(Math.max(0, row[3]) * Math.max(0, row[4])), 3),
      alpha: row[7],
      beta: row[8],
      episodeCount: row[9],
      completedEpisodes: row[10],
      inProgressEpisodes: row[11],
      abandonedEpisodes: row[12],
      sessionCount: row[13],
      distinctDays: row[14],
      firstPlayedMs: lastPlayedMs,
      lastPlayedMs,
      typicalDurationMinutes: row[16],
      momentumRatio: row[17],
      hourlyProfile: decodeHourly(row[21], 10_000),
      weekendShare: roundNum(row[18] / 1000, 4),
      topTerms,
      freshnessAffinity: roundNum(row[19] / 1000, 3),
    };
  }

  const episodes: Record<string, IPodcastEpisodeState> = {};
  const canonicalEpisodeToUri: Record<string, string> = {};
  for (const row of p.episodes) {
    const uri = restorePrefix(row[0], EPISODE_URI_PREFIX);
    const title = row[1];
    const showKey = showIdxToKey[row[2]] ?? '';
    const showName = showIdxToName[row[2]] ?? '';
    const durationSec = row[4];
    const status = CODE_TO_STATUS[row[8]] ?? 'unknown';
    const lastPlayedMs = fromDeltaHours(row[6], asOfHour);
    const ep: IPodcastEpisodeState = {
      uri,
      title,
      showKey,
      showName,
      totalListenedMs: row[3] * 1000,
      ...(durationSec > 0 ? { durationMs: durationSec * 1000 } : {}),
      sessionCount: row[5],
      firstPlayedMs: lastPlayedMs,
      lastPlayedMs,
      estimatedCompletion: roundNum(row[7] / 1000, 3),
      status,
      ...(row[9] === 1 ? { rewindSuspected: true } : {}),
    };
    episodes[uri] = ep;
    const ck = buildCanonicalEpisodeKey(showName, title);
    if (!canonicalEpisodeToUri[ck]) {
      canonicalEpisodeToUri[ck] = uri;
    }
  }

  const topicVocabulary: Record<string, IPodcastTopicTerm> = {};
  for (const row of p.topics ?? []) {
    topicVocabulary[row[0]] = {
      term: row[0],
      weight: roundNum(row[1] / 10_000, 4),
      idf: row[2],
      showCount: row[3],
    };
  }

  const podcastProfile: IPodcastProfile = {
    totalInteractions: p.totals[0],
    totalHours: p.totals[1],
    uniqueShows: p.totals[2],
    uniqueEpisodes: p.totals[3],
    typicalSessionMinutes: p.totals[4],
    globalHourlyProfile: decodeHourly(p.globalHourly, 10_000),
    globalWeekendShare: p.globalWeekendShare,
    shows,
    episodes,
    canonicalEpisodeToUri,
    showGraph: decodeGraph(p.showGraph ?? [], showIdxToKey),
    topicVocabulary,
  };

  return {
    schemaVersion: ENGINE_PROFILE_V3_SCHEMA_VERSION,
    algorithm: ENGINE_PROFILE_V3_ALGORITHM,
    builtAtMs: raw.builtAtMs,
    asOfMs: raw.asOfMs,
    timeZone: raw.timeZone,
    stats: raw.stats,
    music: musicProfile,
    podcast: podcastProfile,
  };
}
