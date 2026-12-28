// Portable V3 Adaptive Listening Engine entry point (Music + Podcasts).
// Contains ZERO Node-only imports so Cloudflare Workers and browser/edge runtimes
// can import any symbol from this module directly.

export * from './types.js';
export * from './normalize.js';
export {
  DEFAULT_PODCAST_FETCH_CONCURRENCY,
  isSpotifyRateLimitError,
  runBoundedWave,
  type IBoundedWaveOptions,
  type TBoundedWaveTaskResult,
} from './concurrency.js';
export { buildMusicProfile, scoreMusicInteraction, type IMusicProfileBuildOptions, type IScoredMusicSignal } from './music-builder.js';
export { computeMultiHorizonAffinity, detectSessionShift, rankMusicCandidates } from './music-ranker.js';
export { buildPodcastProfile, classifyEpisodeState, type IPodcastProfileBuildOptions } from './podcast-builder.js';
export {
  episodeToCandidate,
  fetchPodcastCandidates,
  type IFetchPodcastCandidatesOptions,
  type IFetchPodcastCandidatesResult,
  type IPodcastCandidateFetcherClient,
} from './podcast-fetcher.js';
export {
  mergePodcastCandidate,
  rankPodcastCandidates,
  resolveEpisodeProgress,
  verifyPodcastResumeCandidates,
  type ILiveSpotifyEpisodeLike,
  type IPodcastResumeVerifierClient,
  type IVerifyPodcastResumeOptions,
  type IVerifyPodcastResumeResult,
} from './podcast-ranker.js';
export {
  ENGINE_PROFILE_V3_COMPACT_ENCODING,
  isCompactEngineProfileV3,
  packEngineProfileV3,
  unpackEngineProfileV3,
  type ICompactEngineProfileV3,
} from './compact-codec.js';
export {
  WORKER_PROFILE_MAX_BYTES,
  WORKER_PROFILE_WARN_HEADROOM_BYTES,
  buildEngineProfileV3,
  inspectEngineProfileSize,
  parseEngineProfileV3,
  roundTripCompactProfileV3,
  serializeEngineProfileV3,
  summarizeTasteProfile,
  type IEngineBuildOptions,
  type IProfileSizeReport,
  type ITasteProfileSummary,
} from './profile-io.js';
