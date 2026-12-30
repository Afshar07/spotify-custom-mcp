export const ENGINE_PROFILE_V3_SCHEMA_VERSION = 3 as const;
export const ENGINE_PROFILE_V3_ALGORITHM = 'adaptive-v3' as const;

export type TInteractionSource = 'archive' | 'observer' | 'live';

export type TMusicRecommendationMode =
  | 'adaptive'
  | 'session_flow'
  | 'rediscover'
  | 'explore'
  | 'deep_cuts';

export type TPodcastRecommendationMode =
  | 'auto'
  | 'resume'
  | 'fresh'
  | 'discovery'
  | 'commute';

export type TPodcastReleaseRange = 'any' | 'month' | 'two_months';

export type TPodcastEpisodeStatus =
  | 'completed'
  | 'likely_completed'
  | 'in_progress'
  | 'abandoned'
  | 'unheard'
  | 'unknown';

export type TPodcastProgressSource = 'spotify_live' | 'history_estimate' | 'unknown';

export type TPodcastRecommendationBucket =
  | 'resume'
  | 'loyal_fresh'
  | 'topic_match'
  | 'commute_fit'
  | 'explore';

export type TMusicBanditArm = 'exploit' | 'session_flow' | 'rediscover' | 'explore';

// ---- Raw / Normalized Interactions -----------------------------------------

export interface IMusicInteraction {
  /** Unix timestamp in milliseconds (end or start of play). */
  timestampMs: number;
  /** Spotify track URI (e.g. `spotify:track:...`). */
  uri: string;
  title: string;
  /** Verified Spotify catalog recording code, when available. */
  isrc?: string;
  /** Catalog duration for recording identity; not playback scoring evidence. */
  recordingDurationMs?: number;
  /** Primary artist or comma-separated credit string. */
  artist: string;
  /** Optional explicit artist list when already split. */
  artists?: string[];
  album?: string;
  msPlayed: number;
  durationMs?: number;
  shuffle?: boolean | null;
  skipped?: boolean | null;
  reasonStart?: string | null;
  reasonEnd?: string | null;
  source: TInteractionSource;
  /** Optional reconstruction confidence in [0, 1] (used for Observer plays). */
  confidence?: number;
  /** Optional explicit session identifier from upstream capture. */
  sessionId?: string;
}

export interface IPodcastInteraction {
  /** Unix timestamp in milliseconds. */
  timestampMs: number;
  /** Spotify episode URI (e.g. `spotify:episode:...`) or synthetic key. */
  uri: string;
  episodeTitle: string;
  showName: string;
  showUri?: string;
  msPlayed: number;
  durationMs?: number;
  reasonStart?: string | null;
  reasonEnd?: string | null;
  source: TInteractionSource;
  confidence?: number;
  sessionId?: string;
  description?: string;
}

// ---- Sparse Graphs & Latent Clusters ---------------------------------------

export interface ISparseNeighbor {
  /** Target node key (track URI, normalized artist key, or normalized show key). */
  key: string;
  /** Positive similarity or transition weight in [0, 1]. */
  weight: number;
  /** Co-occurrence or transition count supporting the edge. */
  count: number;
}

export interface ITasteCluster {
  id: string;
  label: string;
  topArtists: string[];
  artistCount: number;
  /** Total decayed engagement mass in this cluster. */
  totalMass: number;
  /** Recent (short-horizon) share vs long-horizon share (>1 = surging). */
  momentumRatio: number;
  /** Smooth 24-hour local-time density (sums to 1). */
  hourlyProfile: number[];
  /** Weekend share relative to overall weekend baseline. */
  weekendShare: number;
}

// ---- Music Profile ---------------------------------------------------------

export interface IMusicHorizonStats {
  /** Short-horizon (~21d half-life) weighted implicit score sum & weight. */
  shortSum: number;
  shortWeight: number;
  /** Medium-horizon (~120d half-life) weighted implicit score sum & weight. */
  mediumSum: number;
  mediumWeight: number;
  /** Long-horizon (~365d half-life) weighted implicit score sum & weight. */
  longSum: number;
  longWeight: number;
}

export interface IMusicTrackProfile {
  uri: string;
  canonicalKey: string;
  title: string;
  artist: string;
  artistKeys: string[];
  album?: string;
  durationMs?: number;
  /** Decayed implicit feedback across 3 time horizons. */
  horizons: IMusicHorizonStats;
  /** Beta posterior parameters for acceptance probability (prior alpha=1.5, beta=1.5). */
  alpha: number;
  beta: number;
  /** Counts across all ingested data. */
  playCount: number;
  acceptedCount: number;
  skipCount: number;
  intentionalCount: number;
  distinctDays: number;
  distinctWeeks: number;
  firstPlayedMs: number;
  lastPlayedMs: number;
  /** Dormancy rediscovery score in [0, 1] for forgotten favorites. */
  dormancyScore: number;
}

export interface IMusicArtistProfile {
  key: string;
  name: string;
  horizons: IMusicHorizonStats;
  alpha: number;
  beta: number;
  playCount: number;
  acceptedCount: number;
  skipCount: number;
  intentionalCount: number;
  uniqueTracks: number;
  distinctDays: number;
  firstPlayedMs: number;
  lastPlayedMs: number;
  /** Primary cluster ID assigned by deterministic weighted label propagation. */
  clusterId: string;
  /** Soft cluster distribution (top up to 3 clusters, weights sum to <= 1). */
  clusterWeights: Array<{ clusterId: string; weight: number }>;
  /** Smooth 24-hour circadian listening distribution (24 floats summing to 1). */
  hourlyProfile: number[];
  /** Share of accepted listens on Sat/Sun (0..1). */
  weekendShare: number;
  /** Short-vs-long surge factor (>1 means surging recently). */
  momentumRatio: number;
}

export interface IRecordingIdentityIndex {
  version: 1;
  aliasToUri: Record<string, string>;
  isrcToUri: Record<string, string>;
  /** Reverse index derived from verified evidence; not serialized independently. */
  isrcByUri: Record<string, string>;
  byMetadata: Record<string, string>;
  blocked: string[];
}

export interface IMusicProfile {
  totalInteractions: number;
  acceptedInteractions: number;
  uniqueTracks: number;
  uniqueArtists: number;
  /** Global 24-hour music listening baseline (24 floats summing to 1). */
  globalHourlyProfile: number[];
  globalWeekendShare: number;
  /** Track profiles keyed by Spotify URI. */
  tracks: Record<string, IMusicTrackProfile>;
  /** Map from canonical song key (`artist::cleanTitle`) to best representative track URI. */
  canonicalToUri: Record<string, string>;
  /** Optional for legacy profiles; recording-level evidence is aggregated before training. */
  recordingIdentity?: IRecordingIdentityIndex;
  /** Artist profiles keyed by normalized artist key. */
  artists: Record<string, IMusicArtistProfile>;
  /** Latent taste clusters discovered via graph label propagation. */
  clusters: ITasteCluster[];
  /** Sparse top-K shrunk PPMI + cosine track co-listening graph. */
  trackGraph: Record<string, ISparseNeighbor[]>;
  /** Sparse top-K shrunk PPMI + cosine artist co-listening graph. */
  artistGraph: Record<string, ISparseNeighbor[]>;
  /** First-order smoothed Markov transitions between consecutive accepted artists. */
  artistTransitions: Record<string, ISparseNeighbor[]>;
  /** First-order smoothed Markov transitions between consecutive taste clusters. */
  clusterTransitions: Record<string, ISparseNeighbor[]>;
  /** Pre-sorted URIs of top forgotten favorites for fast rediscovery queries. */
  forgottenFavoriteUris: string[];
}

// ---- Podcast Profile -------------------------------------------------------

export interface IPodcastEpisodeState {
  uri: string;
  title: string;
  showKey: string;
  showName: string;
  totalListenedMs: number;
  durationMs?: number;
  sessionCount: number;
  firstPlayedMs: number;
  lastPlayedMs: number;
  estimatedCompletion: number;
  /** Historical status estimate only; never authoritative Spotify completion. */
  status: TPodcastEpisodeStatus;
  /** True when accumulated listening exceeded episode duration (suggesting rewinds/re-listens). */
  rewindSuspected?: boolean;
}

export interface IPodcastShowProfile {
  key: string;
  name: string;
  showUri?: string;
  /** Decayed listening engagement hours across 30d / 180d / 365d horizons. */
  shortHours: number;
  mediumHours: number;
  longHours: number;
  totalHours: number;
  /** 90-day half-life exponentially decayed listening hours (default podcast show baseline). */
  decayedHours90d?: number;
  /** Beta posterior for episode engagement success. */
  alpha: number;
  beta: number;
  episodeCount: number;
  completedEpisodes: number;
  inProgressEpisodes: number;
  abandonedEpisodes: number;
  sessionCount: number;
  distinctDays: number;
  firstPlayedMs: number;
  lastPlayedMs: number;
  /** Median/typical episode listening duration in minutes. */
  typicalDurationMinutes: number;
  /** Ratio of recent binge intensity vs long-term baseline. */
  momentumRatio: number;
  /** Smooth 24-hour circadian distribution (24 floats summing to 1). */
  hourlyProfile: number[];
  weekendShare: number;
  /** Learned top topic tokens associated with this show. */
  topTerms: Array<{ term: string; weight: number }>;
  /** Estimated preference for fresh releases vs evergreen back-catalog (0=evergreen, 1=fresh). */
  freshnessAffinity: number;
}

export interface IPodcastTopicTerm {
  term: string;
  /** Learned user interest weight (normalized 0..1). */
  weight: number;
  /** Inverse document frequency across known podcast shows/episodes. */
  idf: number;
  /** Number of distinct engaged shows containing this term. */
  showCount: number;
}

export interface IPodcastProfile {
  totalInteractions: number;
  totalHours: number;
  uniqueShows: number;
  uniqueEpisodes: number;
  globalHourlyProfile: number[];
  globalWeekendShare: number;
  typicalSessionMinutes: number;
  /** Per-show learned profile keyed by normalized show key. */
  shows: Record<string, IPodcastShowProfile>;
  /** Multi-session episode states keyed by episode URI (or canonical fallback key). */
  episodes: Record<string, IPodcastEpisodeState>;
  /** Map from canonical `showKey::cleanEpisodeTitle` to episode URI for cross-ID matching. */
  canonicalEpisodeToUri: Record<string, string>;
  /** Sparse top-K show-to-show co-listening graph. */
  showGraph: Record<string, ISparseNeighbor[]>;
  /** Bilingual (Persian + English) IDF-weighted learned topic vocabulary. */
  topicVocabulary: Record<string, IPodcastTopicTerm>;
}

// ---- Unified Engine Profile V3 ---------------------------------------------

export interface IEngineProfileStats {
  archiveMusicCount: number;
  observerMusicCount: number;
  archivePodcastCount: number;
  observerPodcastCount: number;
  earliestEventMs: number | null;
  latestEventMs: number | null;
}

export interface IEngineProfileV3 {
  schemaVersion: typeof ENGINE_PROFILE_V3_SCHEMA_VERSION;
  algorithm: typeof ENGINE_PROFILE_V3_ALGORITHM;
  builtAtMs: number;
  asOfMs: number;
  timeZone: string;
  stats: IEngineProfileStats;
  music: IMusicProfile;
  podcast: IPodcastProfile;
}

// ---- Music Ranking Contracts -----------------------------------------------

export interface IMusicSessionEvent {
  isrc?: string;
  durationMs?: number;
  uri?: string;
  title: string;
  artist: string;
  artists?: string[];
  playedAtMs: number;
  /** Optional explicit implicit signal in [-1, 1]; defaults to +0.85 for live recently played. */
  signal?: number;
}

export interface IMusicCandidate {
  uri: string;
  isrc?: string;
  title: string;
  artist: string;
  artists?: string[];
  album?: string;
  durationMs?: number;
  releaseDate?: string;
  explicit?: boolean;
  url?: string;
  /** Optional source tag (e.g. 'library', 'history', 'playlist', 'search'). */
  source?: string;
  /** Optional live relevance hint in [0, 1] when candidate came from a search query. */
  queryHint?: number;
}

export interface IMusicRecommendationRequest {
  candidates: IMusicCandidate[];
  mode?: TMusicRecommendationMode;
  limit?: number;
  nowMs?: number;
  timeZone?: string;
  /** Optional live/recent session plays in chronological or reverse-chronological order. */
  recentPlays?: IMusicSessionEvent[];
  /** Optional currently playing track URI to exclude and anchor transitions. */
  currentlyPlayingUri?: string;
  /** Optional seed artist names or URIs to steer recommendations. */
  seedArtists?: string[];
  seedTrackUris?: string[];
  /** Optional text vibe/query hint for lexical title/artist/cluster matching. */
  vibeQuery?: string;
  /** Max items per primary artist in final slate (default 2). */
  maxPerArtist?: number;
  /** MMR trade-off lambda in [0.3, 1.0] (1 = pure relevance, lower = more diverse). */
  diversityLambda?: number;
  /** Exclude URIs from output (e.g. already queued). */
  excludeUris?: string[];
  /** Cooldown window in hours for recently played tracks (default 18h). */
  recencyCooldownHours?: number;
  /** Exploration coefficient for Bayesian UCB bonus (default tuned per mode). */
  explorationWeight?: number;
}

export interface ISessionShiftReport {
  detected: boolean;
  /** Shift intensity in [0, 1]. */
  magnitude: number;
  /** Effective weight given to live session signals in [0, 1]. */
  sessionWeight: number;
  dominantClusterId: string | null;
  dominantClusterLabel: string | null;
  dominantArtists: string[];
  /** Jensen-Shannon / L1 divergence between active session and long-term cluster prior. */
  clusterDivergence: number;
  summary: string;
}

export interface IMusicScoreBreakdown {
  trackAffinity: number;
  artistAffinity: number;
  momentumLift: number;
  graphDiffusion: number;
  markovTransition: number;
  clusterAlignment: number;
  circadianLift: number;
  rediscoveryBonus: number;
  explorationBonus: number;
  queryAlignment: number;
  recencyPenalty: number;
  skipPenalty: number;
  mmrDiversityAdjustment: number;
  rawRelevance: number;
  finalScore: number;
}

export interface IRankedMusicItem {
  rank: number;
  candidate: IMusicCandidate;
  canonicalKey: string;
  clusterId: string | null;
  clusterLabel: string | null;
  banditArm: TMusicBanditArm;
  score: number;
  breakdown: IMusicScoreBreakdown;
  primaryReason: string;
  reasons: string[];
}

export interface IMusicRecommendationResult {
  mode: TMusicRecommendationMode;
  asOfMs: number;
  localHour: number;
  isWeekend: boolean;
  candidateCount: number;
  deduplicatedCount: number;
  shift: ISessionShiftReport;
  recommendations: IRankedMusicItem[];
}

// ---- Podcast Ranking Contracts ---------------------------------------------

export interface IPodcastCandidate {
  uri: string;
  title: string;
  showName: string;
  showUri?: string;
  description?: string;
  durationMs?: number;
  releaseDate?: string;
  releaseDatePrecision?: 'day' | 'month' | 'year';
  explicit?: boolean;
  url?: string;
  /** Live Spotify resume state if available (`true` and `false` are authoritative; null/undefined = unverified). */
  fullyPlayed?: boolean | null;
  resumePositionMs?: number | null;
  /** Whether the show or episode is saved in the user's Spotify library. */
  isSavedShow?: boolean;
  isSavedEpisode?: boolean;
  source?: string;
}

export type TPodcastRankingStrategy = 'decayed_show_hours_90d' | 'v3_adaptive';

export interface IPodcastRecommendationRequest {
  candidates: IPodcastCandidate[];
  mode?: TPodcastRecommendationMode;
  /**
   * Podcast ranking strategy:
   * - `'decayed_show_hours_90d'` (default): simpler 90-day decayed show-hours baseline that
   *   outperformed/tied V3 adaptive show-level ranking in unbiased offline holdouts.
   * - `'v3_adaptive'`: opt-in V3 multi-signal adaptive podcast ranker.
   */
  rankingStrategy?: TPodcastRankingStrategy;
  limit?: number;
  nowMs?: number;
  timeZone?: string;
  /** Desired listening duration budget in minutes (e.g. 30 for a commute). */
  budgetMinutes?: number;
  /** Optional topic / keyword prompt (English or Persian). */
  topicQuery?: string;
  /** Release date recency filter. */
  releaseRange?: TPodcastReleaseRange;
  /** Recently listened show names/keys to drive show-graph co-listening flow. */
  recentShowNames?: string[];
  /** Exclude Spotify-confirmed completed episodes (default true). */
  excludeCompleted?: boolean;
  /** Exclude unverified history-estimated likely-completed episodes when live Spotify resume_point is absent (default true). */
  excludeLikelyCompleted?: boolean;
  /** Maximum episodes from the same show in the returned slate (default 2). */
  maxPerShow?: number;
  /** Exclude specific episode URIs. */
  excludeUris?: string[];
}

export interface IPodcastScoreBreakdown {
  showLoyalty: number;
  showMomentum: number;
  showGraphDiffusion: number;
  topicMatch: number;
  resumeUtility: number;
  durationFit: number;
  circadianLift: number;
  freshnessFit: number;
  explorationBonus: number;
  abandonmentPenalty: number;
  mmrDiversityAdjustment: number;
  rawRelevance: number;
  finalScore: number;
}

export interface IRankedPodcastItem {
  rank: number;
  candidate: IPodcastCandidate;
  showKey: string;
  episodeStatus: TPodcastEpisodeStatus;
  progressSource: TPodcastProgressSource;
  verifiedWithSpotify: boolean;
  rewindDetected?: boolean;
  /** Verified Spotify completion percent, or null when live playback progress is unknown. */
  completionPercent: number | null;
  remainingMinutes: number | null;
  bucket: TPodcastRecommendationBucket;
  score: number;
  breakdown: IPodcastScoreBreakdown;
  primaryReason: string;
  reasons: string[];
}

export interface IPodcastRecommendationResult {
  mode: TPodcastRecommendationMode;
  rankingStrategy: TPodcastRankingStrategy;
  asOfMs: number;
  localHour: number;
  isWeekend: boolean;
  budgetMinutes: number | null;
  candidateCount: number;
  filteredCompletedCount: number;
  filteredLikelyCompletedCount: number;
  filteredUnverifiedResumeCount: number;
  filteredReleaseRangeCount: number;
  recommendations: IRankedPodcastItem[];
}
