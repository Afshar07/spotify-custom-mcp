// Portable V3 Adaptive Listening Engine entry point (Music + Podcasts).
// Contains ZERO Node-only imports so Cloudflare Workers and browser/edge runtimes
// can import any symbol from this module directly.

export * from './types.js';
export * from './normalize.js';
export { buildMusicProfile, scoreMusicInteraction, type IMusicProfileBuildOptions, type IScoredMusicSignal } from './music-builder.js';
export { computeMultiHorizonAffinity, detectSessionShift, rankMusicCandidates } from './music-ranker.js';
export { buildPodcastProfile, classifyEpisodeState, type IPodcastProfileBuildOptions } from './podcast-builder.js';
export { rankPodcastCandidates, resolveEpisodeProgress } from './podcast-ranker.js';
export {
  ENGINE_PROFILE_V3_COMPACT_ENCODING,
  isCompactEngineProfileV3,
  packEngineProfileV3,
  unpackEngineProfileV3,
  type ICompactEngineProfileV3,
} from './compact-codec.js';
export {
  buildEngineProfileV3,
  parseEngineProfileV3,
  serializeEngineProfileV3,
  summarizeTasteProfile,
  type IEngineBuildOptions,
  type ITasteProfileSummary,
} from './profile-io.js';
