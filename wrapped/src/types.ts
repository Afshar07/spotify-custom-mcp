// Standalone data contracts for "Amir Wrapped: The Evolution of My Listening Taste".
// Strictly isolated from the production recommendation engine.

export type TDataSourceKind = 'archive' | 'observer';

export interface IRawMusicPlay {
  timestampMs: number;
  uri: string;
  title: string;
  artist: string;
  album?: string;
  msPlayed: number;
  durationMs?: number;
  shuffle: boolean | null;
  skipped: boolean | null;
  reasonStart: string | null;
  reasonEnd: string | null;
  source: TDataSourceKind;
  sessionId?: string;
}

export interface IRawPodcastPlay {
  timestampMs: number;
  uri: string;
  episodeTitle: string;
  showName: string;
  msPlayed: number;
  durationMs?: number;
  reasonStart: string | null;
  reasonEnd: string | null;
  source: TDataSourceKind;
  sessionId?: string;
}

export interface ICoverageGap {
  startIso: string;
  endIso: string;
  days: number;
  note: string;
}

export interface IDataIntegritySummary {
  datasetMode: 'real_uploaded' | 'real_local_disk' | 'sample_preview';
  datasetLabel: string;
  filesLoaded: string[];
  dateMinIso: string | null;
  dateMaxIso: string | null;
  totalMusicPlays: number;
  totalPodcastPlays: number;
  archiveMusicPlays: number;
  observerMusicPlays: number;
  archivePodcastPlays: number;
  observerPodcastPlays: number;
  overlapDeduplicatedCount: number;
  skippedMalformedRows: number;
  missingMetadataRows: number;
  totalMusicHours: number;
  totalPodcastHours: number;
  uniqueArtists: number;
  uniqueTracks: number;
  uniqueShows: number;
  uniqueEpisodes: number;
  activeDays: number;
  coverageGaps: ICoverageGap[];
  playbackDefinitionNote: string;
}

export interface IMonthlyTimelinePoint {
  monthKey: string; // YYYY-MM
  label: string;
  musicHours: number;
  podcastHours: number;
  playCount: number;
  uniqueArtists: number;
  top3Share: number;
  shuffleShare: number;
  sourceMix: 'archive' | 'observer' | 'mixed' | 'gap';
  isCoverageGap: boolean;
  topArtists: Array<{ artist: string; hours: number; share: number }>;
}

export interface IMusicalEra {
  id: string;
  index: number;
  title: string;
  startMonth: string;
  endMonth: string;
  monthCount: number;
  totalHours: number;
  playCount: number;
  uniqueArtists: number;
  concentrationTop3: number;
  shuffleRate: number;
  dominantArtists: Array<{ artist: string; hours: number; share: number }>;
  signatureTracks: Array<{ title: string; artist: string; plays: number; hours: number }>;
  observation: string;
  interpretation: string;
}

export interface IGalaxyNode {
  id: string;
  artist: string;
  clusterId: number;
  clusterLabel: string;
  hours: number;
  sustainedPlays: number;
  bridgeScore: number;
  peakYear: string;
  peakHourTehran: number;
  topTracks: Array<{ title: string; plays: number; hours: number }>;
  topNeighbors: Array<{ artist: string; coSessions: number; pmi: number }>;
}

export interface IGalaxyEdge {
  source: string;
  target: string;
  coSessions: number;
  pmi: number;
  weight: number;
}

export interface IGalaxyCluster {
  id: number;
  label: string;
  anchorArtists: string[];
  artistCount: number;
  totalHours: number;
  shareOfHours: number;
}

export interface IHourlyClockBin {
  hour: number; // 0..23 Asia/Tehran
  label: string; // "00:00"
  musicHours: number;
  podcastHours: number;
  weekdayMusicHours: number;
  weekendMusicHours: number;
  musicPlays: number;
  podcastPlays: number;
  skipRate: number;
  topArtists: Array<{ artist: string; lift: number; plays: number }>;
  topShows: Array<{ show: string; hours: number }>;
}

export interface IShuffleArtistPoint {
  artist: string;
  shuffleExposedPlays: number;
  shuffleHoldRate: number; // 0..1
  shuffleSkipRate: number; // 0..1
  intentionalPlays: number;
  totalSustainedPlays: number;
  avgListenedSec: number;
}

export interface IShuffleParadoxSummary {
  totalClassifiedMusic: number;
  sustainedCount: number;
  explicitSkipCount: number;
  shuffleSkipCount: number;
  interruptedOrUncertainCount: number;
  shuffleExposedPlays: number;
  shuffleHoldRate: number;
  nonShuffleHoldRate: number;
  intentionalHoldRate: number;
  rapidSwitchStreaks: number; // >= 3 consecutive early skips
  longestSkipStreak: number;
  longestSkipStreakDateIso: string | null;
  topSkipStoppers: IShuffleArtistPoint[];
  mostSkippedInShuffle: IShuffleArtistPoint[];
  scatterPoints: IShuffleArtistPoint[];
  evidenceNote: string;
}

export interface IForgottenTrackItem {
  title: string;
  artist: string;
  sustainedPlays: number;
  totalHours: number;
  peakPeriod: string;
  lastPlayedIso: string;
  daysDormant: number;
  overlapsCoverageGap: boolean;
}

export interface IForgottenArtistItem {
  artist: string;
  sustainedPlays: number;
  totalHours: number;
  peakPeriod: string;
  lastPlayedIso: string;
  daysDormant: number;
  signatureTrack: string;
  overlapsCoverageGap: boolean;
}

export interface IRediscoveryItem {
  title: string;
  artist: string;
  gapDays: number;
  beforePlays: number;
  afterPlays: number;
  dormantFromIso: string;
  returnedIso: string;
  overlapsCoverageGap: boolean;
  sparkline: number[]; // 12 buckets across full timeline
}

export interface IPodcastShowStat {
  showName: string;
  language: 'persian' | 'english' | 'mixed';
  hours: number;
  plays: number;
  uniqueEpisodes: number;
  multiSessionEpisodes: number;
  multiSessionRate: number;
  avgSessionMinutes: number;
  estimatedCompletionRate: number | null; // null if duration metadata unavailable
  activeYears: string[];
}

export interface IPodcastPersonalitySummary {
  totalHours: number;
  totalPlays: number;
  uniqueShows: number;
  uniqueEpisodes: number;
  languageSplit: {
    persianHours: number;
    englishHours: number;
    mixedHours: number;
    persianShare: number;
    englishShare: number;
    persianPlays: number;
    englishPlays: number;
  };
  yearlyLanguageEvolution: Array<{
    year: string;
    persianHours: number;
    englishHours: number;
    mixedHours: number;
    totalPlays: number;
  }>;
  topShows: IPodcastShowStat[];
  multiSessionRateOverall: number;
  longestMultiSessionEpisode: {
    episodeTitle: string;
    showName: string;
    sessionCount: number;
    totalMinutes: number;
  } | null;
  earlyTopicTerms: Array<{ term: string; count: number; script: 'persian' | 'latin' }>;
  recentTopicTerms: Array<{ term: string; count: number; script: 'persian' | 'latin' }>;
  evidenceNote: string;
}

export interface IUnexpectedConnection {
  id: string;
  kicker: string;
  headline: string;
  heroMetric: string;
  heroMetricLabel: string;
  observation: string;
  interpretation: string;
  evidenceColumns: string[];
  evidenceRows: string[][];
}

export interface IListeningTimeCapsule {
  title: string;
  date: string;
  detail: string;
  musicMinutes: number;
  podcastMinutes: number;
  tracks: Array<{title: string; artist: string; plays: number; minutes: number}>;
}

export interface IPrivateListeningNote {
  title: string;
  text: string;
  evidence?: string;
}

export interface IWrappedStoryPayload {
  timeCapsules?: IListeningTimeCapsule[];
  personalNotes?: IPrivateListeningNote[];
  generatedAtIso: string;
  timeZone: 'Asia/Tehran';
  integrity: IDataIntegritySummary;
  eras: {
    monthlyTimeline: IMonthlyTimelinePoint[];
    detectedEras: IMusicalEra[];
    topRiverArtists: string[];
  };
  galaxy: {
    clusters: IGalaxyCluster[];
    nodes: IGalaxyNode[];
    edges: IGalaxyEdge[];
  };
  clock: {
    hourlyBins: IHourlyClockBin[];
    peakMusicHour: number;
    peakPodcastHour: number;
    nightOwlShare: number; // 22:00 - 03:59 Tehran
    daytimeShare: number; // 08:00 - 17:59 Tehran
    tehranTimezoneNote: string;
  };
  shuffleParadox: IShuffleParadoxSummary;
  forgotten: {
    forgottenTracks: IForgottenTrackItem[];
    forgottenArtists: IForgottenArtistItem[];
    rediscoveries: IRediscoveryItem[];
  };
  podcasts: IPodcastPersonalitySummary;
  unexpectedConnections: IUnexpectedConnection[];
}
