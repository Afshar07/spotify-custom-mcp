// Portable Music Learning-to-Rank Feature Extractor for V4 Challengers.
// Zero Node-only dependencies: runs identically in Node, browser, and Cloudflare Workers.
// Organizes 26 interpretable features into 6 clean groups for ablation studies.

import {
  computeMultiHorizonAffinity,
  detectSessionShift,
} from '../../../../src/recommendation/v3/music-ranker.js';
import {
  buildCanonicalTrackKey,
  clampNumber,
  computeCircadianLift,
  getLocalTimeParts,
  splitArtistCredits,
} from '../../../../src/recommendation/v3/normalize.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicProfile,
  IMusicSessionEvent,
} from '../../../../src/recommendation/v3/types.js';
import { SessionSequenceIndex } from './sequence-model.js';

export type TMusicFeatureGroup =
  | 'history'
  | 'artist_momentum'
  | 'graph'
  | 'sequence'
  | 'temporal'
  | 'signal_taxonomy';

export interface IMusicFeatureSpec {
  name: string;
  group: TMusicFeatureGroup;
}

export const MUSIC_FEATURE_SPECS: readonly IMusicFeatureSpec[] = [
  // 1. Multi-horizon track history (7)
  { name: 'track_multi_horizon_affinity', group: 'history' },
  { name: 'track_short_weight_log', group: 'history' },
  { name: 'track_medium_weight_log', group: 'history' },
  { name: 'track_long_weight_log', group: 'history' },
  { name: 'track_accept_posterior', group: 'history' },
  { name: 'track_dormancy_score', group: 'history' },
  { name: 'track_recency_cooldown', group: 'history' },

  // 2. Artist affinity & momentum (5)
  { name: 'artist_multi_horizon_affinity', group: 'artist_momentum' },
  { name: 'artist_momentum_log', group: 'artist_momentum' },
  { name: 'artist_accepted_log', group: 'artist_momentum' },
  { name: 'same_as_session_artist', group: 'artist_momentum' },
  { name: 'same_as_last_artist', group: 'artist_momentum' },

  // 3. Co-listening graph & cluster shift (5)
  { name: 'track_graph_diffusion', group: 'graph' },
  { name: 'artist_graph_diffusion', group: 'graph' },
  { name: 'markov_artist_transition', group: 'graph' },
  { name: 'cluster_alignment', group: 'graph' },
  { name: 'session_shift_magnitude', group: 'graph' },

  // 4. Session-aware sequence model (4)
  { name: 'seq_next_track_score', group: 'sequence' },
  { name: 'seq_next_artist_score', group: 'sequence' },
  { name: 'seq_bigram_artist_score', group: 'sequence' },
  { name: 'seq_embedding_attention', group: 'sequence' },

  // 5. Temporal & circadian fit (3)
  { name: 'circadian_lift', group: 'temporal' },
  { name: 'weekend_lift', group: 'temporal' },
  { name: 'days_since_last_play_log', group: 'temporal' },

  // 6. Signal taxonomy (intentionality, repeat, skip distinction) (5)
  { name: 'track_intentional_ratio', group: 'signal_taxonomy' },
  { name: 'track_explicit_skip_rate', group: 'signal_taxonomy' },
  { name: 'track_shuffle_skip_rate', group: 'signal_taxonomy' },
  { name: 'track_repeat_rate', group: 'signal_taxonomy' },
  { name: 'artist_intentional_ratio', group: 'signal_taxonomy' },
] as const;

export const MUSIC_FEATURE_NAMES: readonly string[] = MUSIC_FEATURE_SPECS.map((s) => s.name);

export function buildFeatureMask(disabledGroups?: ReadonlySet<TMusicFeatureGroup>): Uint8Array {
  const mask = new Uint8Array(MUSIC_FEATURE_SPECS.length);
  for (let i = 0; i < MUSIC_FEATURE_SPECS.length; i += 1) {
    const spec = MUSIC_FEATURE_SPECS[i]!;
    mask[i] = disabledGroups?.has(spec.group) ? 0 : 1;
  }
  return mask;
}

export interface IPreparedMusicQueryContext {
  nowMs: number;
  localHour: number;
  isWeekend: boolean;
  sessionCtx: ReturnType<typeof detectSessionShift>;
  seqCtx: ReturnType<SessionSequenceIndex['prepareSessionContext']> | null;
  trackDiffusion: Map<string, number>;
  artistDiffusion: Map<string, number>;
}

function computeLocalGraphDiffusion(
  music: IMusicProfile,
  sessionTrackWeights: Map<string, number>,
  sessionArtistWeights: Map<string, number>,
): { trackDiffusion: Map<string, number>; artistDiffusion: Map<string, number> } {
  const trackDiffusion = new Map<string, number>();
  const artistDiffusion = new Map<string, number>();

  const seedTrackTotal = [...sessionTrackWeights.values()].reduce((a, b) => a + b, 0);
  if (seedTrackTotal > 0) {
    const hop1 = new Map<string, number>();
    for (const [seedUri, sw] of sessionTrackWeights) {
      const normW = sw / seedTrackTotal;
      const neighbors = music.trackGraph[seedUri];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        const contrib = normW * edge.weight;
        trackDiffusion.set(edge.key, (trackDiffusion.get(edge.key) ?? 0) + contrib);
        hop1.set(edge.key, (hop1.get(edge.key) ?? 0) + contrib);
      }
    }
    for (const [midUri, mw] of hop1) {
      if (mw < 0.04) continue;
      const neighbors = music.trackGraph[midUri];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        if (sessionTrackWeights.has(edge.key)) continue;
        trackDiffusion.set(edge.key, (trackDiffusion.get(edge.key) ?? 0) + 0.38 * mw * edge.weight);
      }
    }
  }

  const seedArtistTotal = [...sessionArtistWeights.values()].reduce((a, b) => a + b, 0);
  if (seedArtistTotal > 0) {
    const hop1 = new Map<string, number>();
    for (const [seedArtist, sw] of sessionArtistWeights) {
      const normW = sw / seedArtistTotal;
      artistDiffusion.set(seedArtist, (artistDiffusion.get(seedArtist) ?? 0) + 0.55 * normW);
      const neighbors = music.artistGraph[seedArtist];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        const contrib = normW * edge.weight;
        artistDiffusion.set(edge.key, (artistDiffusion.get(edge.key) ?? 0) + contrib);
        hop1.set(edge.key, (hop1.get(edge.key) ?? 0) + contrib);
      }
    }
    for (const [midArtist, mw] of hop1) {
      if (mw < 0.04) continue;
      const neighbors = music.artistGraph[midArtist];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        artistDiffusion.set(edge.key, (artistDiffusion.get(edge.key) ?? 0) + 0.4 * mw * edge.weight);
      }
    }
  }

  for (const [k, v] of trackDiffusion) {
    trackDiffusion.set(k, clampNumber(Math.tanh(v * 2.1), 0, 1));
  }
  for (const [k, v] of artistDiffusion) {
    artistDiffusion.set(k, clampNumber(Math.tanh(v * 1.9), 0, 1));
  }

  return { trackDiffusion, artistDiffusion };
}

/**
 * Precomputes per-query session context, graph diffusion, and sequence state once per query.
 */
export function prepareMusicQueryContext(
  profile: IEngineProfileV3,
  recentPlays: IMusicSessionEvent[],
  nowMs: number,
  timeZone: string,
  sequenceIndex?: SessionSequenceIndex,
): IPreparedMusicQueryContext {
  const local = getLocalTimeParts(nowMs, timeZone);
  const sessionCtx = detectSessionShift(
    profile.music,
    recentPlays,
    [],
    [],
    nowMs,
    'adaptive',
  );
  const { trackDiffusion, artistDiffusion } = computeLocalGraphDiffusion(
    profile.music,
    sessionCtx.sessionTrackWeights,
    sessionCtx.sessionArtistWeights,
  );
  const seqCtx = sequenceIndex ? sequenceIndex.prepareSessionContext(recentPlays, nowMs) : null;

  return {
    nowMs,
    localHour: local.hour,
    isWeekend: local.isWeekend,
    sessionCtx,
    seqCtx,
    trackDiffusion,
    artistDiffusion,
  };
}

/**
 * Extracts a deterministic fixed-length feature vector for a single candidate track.
 * Optionally zeroes out masked feature groups for clean ablation experiments.
 */
export function extractMusicFeatureVector(
  profile: IEngineProfileV3,
  queryCtx: IPreparedMusicQueryContext,
  candidate: IMusicCandidate,
  sequenceIndex?: SessionSequenceIndex,
  featureMask?: Uint8Array,
): Float64Array {
  const music = profile.music;
  const f = new Float64Array(MUSIC_FEATURE_SPECS.length);

  const artistKeys = splitArtistCredits(candidate.artist, candidate.artists);
  const primaryArtistKey = artistKeys[0] ?? '';
  const canonicalKey = buildCanonicalTrackKey(candidate.title, candidate.artist);

  const exactTrack = music.tracks[candidate.uri];
  const canonicalUri = music.canonicalToUri[canonicalKey];
  const trackProf = exactTrack ?? (canonicalUri ? music.tracks[canonicalUri] : undefined);
  const artistProf = primaryArtistKey ? music.artists[primaryArtistKey] : undefined;

  // 1. History features (0..6)
  const trackAffinity = trackProf ? computeMultiHorizonAffinity(trackProf.horizons, false) : 0;
  const shortWLog = trackProf ? Math.log1p(Math.max(0, trackProf.horizons.shortWeight)) : 0;
  const medWLog = trackProf ? Math.log1p(Math.max(0, trackProf.horizons.mediumWeight)) : 0;
  const longWLog = trackProf ? Math.log1p(Math.max(0, trackProf.horizons.longWeight)) : 0;
  const acceptPost = trackProf
    ? trackProf.alpha / Math.max(1e-6, trackProf.alpha + trackProf.beta)
    : 0.5;
  const dormancy = trackProf?.dormancyScore ?? 0;

  const lastSessionTs =
    queryCtx.sessionCtx.recentTrackTimes.get(candidate.uri) ??
    queryCtx.sessionCtx.recentCanonicalTimes.get(canonicalKey) ??
    0;
  const lastHistTs = trackProf?.lastPlayedMs ?? 0;
  const lastPlayedTs = Math.max(lastSessionTs, lastHistTs);
  const cooldownMs = 4 * 3_600_000;
  let recencyCooldown = 0;
  if (lastPlayedTs > 0) {
    const age = Math.max(0, queryCtx.nowMs - lastPlayedTs);
    if (age < cooldownMs) {
      recencyCooldown = Math.exp(-age / (cooldownMs * 0.38));
    }
  }

  f[0] = trackAffinity;
  f[1] = shortWLog;
  f[2] = medWLog;
  f[3] = longWLog;
  f[4] = acceptPost;
  f[5] = dormancy;
  f[6] = recencyCooldown;

  // 2. Artist affinity & momentum (7..11)
  const artistAffinity = artistProf ? computeMultiHorizonAffinity(artistProf.horizons, true) : 0;
  const artistMomentumLog = artistProf
    ? clampNumber(Math.log2(Math.max(0.1, artistProf.momentumRatio)) / 2.2, -0.8, 1.5)
    : 0;
  const artistAcceptedLog = artistProf ? Math.log1p(Math.max(0, artistProf.acceptedCount)) : 0;
  const sameAsSessionArtist =
    primaryArtistKey && queryCtx.sessionCtx.sessionArtistWeights.has(primaryArtistKey) ? 1 : 0;
  const sameAsLastArtist =
    primaryArtistKey && queryCtx.sessionCtx.lastArtistKey === primaryArtistKey ? 1 : 0;

  f[7] = artistAffinity;
  f[8] = artistMomentumLog;
  f[9] = artistAcceptedLog;
  f[10] = sameAsSessionArtist;
  f[11] = sameAsLastArtist;

  // 3. Graph & cluster shift (12..16)
  const td =
    queryCtx.trackDiffusion.get(candidate.uri) ??
    (canonicalUri ? (queryCtx.trackDiffusion.get(canonicalUri) ?? 0) : 0);
  const ad = primaryArtistKey ? (queryCtx.artistDiffusion.get(primaryArtistKey) ?? 0) : 0;

  let markovArtist = 0;
  if (queryCtx.sessionCtx.lastArtistKey && primaryArtistKey) {
    const edges = music.artistTransitions[queryCtx.sessionCtx.lastArtistKey];
    const match = edges?.find((e) => e.key === primaryArtistKey);
    if (match) markovArtist = clampNumber(match.weight * 3.5, 0, 1);
  }

  let clusterAlign = 0;
  if (
    queryCtx.sessionCtx.sessionClusterDist.size > 0 &&
    artistProf &&
    artistProf.clusterWeights.length > 0
  ) {
    let dot = 0;
    for (const cw of artistProf.clusterWeights) {
      dot += cw.weight * (queryCtx.sessionCtx.sessionClusterDist.get(cw.clusterId) ?? 0);
    }
    clusterAlign = clampNumber(dot * 1.4, 0, 1);
  }

  f[12] = td;
  f[13] = ad;
  f[14] = markovArtist;
  f[15] = clusterAlign;
  f[16] = queryCtx.sessionCtx.shift.magnitude;

  // 4. Sequence model (17..20)
  const seqScore =
    sequenceIndex && queryCtx.seqCtx
      ? sequenceIndex.scoreCandidate(canonicalKey, primaryArtistKey, queryCtx.seqCtx)
      : null;

  f[17] = seqScore?.nextTrackScore ?? 0;
  f[18] = seqScore?.nextArtistScore ?? 0;
  f[19] = seqScore?.bigramArtistScore ?? 0;
  f[20] = seqScore?.embeddingAttentionScore ?? 0.5;

  // 5. Temporal & circadian fit (21..23)
  const artistCircadian = computeCircadianLift(
    artistProf?.hourlyProfile,
    music.globalHourlyProfile,
    queryCtx.localHour,
    artistProf?.acceptedCount ?? 0,
    5,
  );
  const weekendLift =
    artistProf && artistProf.acceptedCount >= 8
      ? clampNumber(
          (queryCtx.isWeekend
            ? artistProf.weekendShare - music.globalWeekendShare
            : music.globalWeekendShare - artistProf.weekendShare) * 1.8,
          -0.35,
          0.35,
        )
      : 0;
  const daysSinceLast =
    lastPlayedTs > 0 ? Math.max(0, (queryCtx.nowMs - lastPlayedTs) / 86_400_000) : 365;

  f[21] = artistCircadian;
  f[22] = weekendLift;
  f[23] = Math.log1p(Math.min(730, daysSinceLast));

  // 6. Signal taxonomy (24..28)
  f[24] = seqScore?.trackIntentionalRatio ?? 0.25;
  f[25] = seqScore?.trackExplicitSkipRate ?? 0;
  f[26] = seqScore?.trackShuffleSkipRate ?? 0;
  f[27] = seqScore?.trackRepeatRate ?? 0;
  f[28] = seqScore?.artistIntentionalRatio ?? 0.25;

  if (featureMask) {
    for (let i = 0; i < f.length; i += 1) {
      if (featureMask[i] === 0) f[i] = 0;
    }
  }

  return f;
}
