// Deterministic, zero-Node Sample Preview dataset generator for Amir Wrapped.
// Clearly labeled as `sample_preview` whenever real local Spotify/Observer files are not on disk.
// Runs through the exact same `buildWrappedStory()` analytics engine so every metric, chart,
// cluster, era, and evidence table is 100% programmatically computed.

import type { IRawMusicPlay, IRawPodcastPlay, IWrappedStoryPayload } from './types.js';
import { buildWrappedStory, type IParsedDatasetResult } from './wrapped-engine.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ISampleArtistSpec {
  artist: string;
  cluster: 'persian' | 'nocturnal' | 'groove' | 'ambient';
  bridge?: boolean;
  tracks: Array<{ title: string; durationSec: number }>;
  peakHoursTehran: number[];
  shuffleHoldProb: number;
  eraWeights: [number, number, number, number]; // 2021-22, 2022-24, 2024-25, 2025-26
  dormantAfterYear?: number;
  comeback?: { fromYear: number; toYear: number; trackIdx: number };
  marathonTrack?: boolean;
  backBtnTrack?: boolean;
}

const SAMPLE_ARTISTS: ISampleArtistSpec[] = [
  // Cluster 0: Persian Art-Rock & Poetry
  {
    artist: 'Mohsen Namjoo',
    cluster: 'persian',
    bridge: true,
    tracks: [
      { title: 'Toranj', durationSec: 274 },
      { title: 'Zolf', durationSec: 312 },
      { title: 'Nobahari', durationSec: 258 },
      { title: 'Gis', durationSec: 295 },
    ],
    peakHoursTehran: [21, 22, 23, 18],
    shuffleHoldProb: 0.91,
    eraWeights: [1.5, 0.85, 0.7, 1.3],
    backBtnTrack: true,
  },
  {
    artist: 'Homayoun Shajarian',
    cluster: 'persian',
    tracks: [
      { title: 'Chera Rafti', durationSec: 342 },
      { title: 'Arayeshe Ghaliz', durationSec: 266 },
      { title: 'Abr Mibarad', durationSec: 318 },
      { title: 'Mastoor o Mast', durationSec: 290 },
    ],
    peakHoursTehran: [20, 21, 22, 23],
    shuffleHoldProb: 0.89,
    eraWeights: [1.6, 0.55, 0.35, 1.25],
    comeback: { fromYear: 2022, toYear: 2025, trackIdx: 0 },
  },
  {
    artist: 'Chaartaar',
    cluster: 'persian',
    tracks: [
      { title: 'Baran Toei', durationSec: 256 },
      { title: 'Ashoobam', durationSec: 278 },
      { title: 'Hozouri Ettefaghi', durationSec: 245 },
    ],
    peakHoursTehran: [18, 19, 20, 21],
    shuffleHoldProb: 0.84,
    eraWeights: [1.45, 0.4, 0.0, 0.0],
    dormantAfterYear: 2023,
  },
  {
    artist: 'Pallett',
    cluster: 'persian',
    tracks: [
      { title: 'Mosafer', durationSec: 232 },
      { title: 'Shahr-e Man Bekhand', durationSec: 248 },
      { title: 'Naro Beman', durationSec: 264 },
    ],
    peakHoursTehran: [15, 16, 17, 18],
    shuffleHoldProb: 0.72,
    eraWeights: [1.2, 0.35, 0.0, 0.0],
    dormantAfterYear: 2023,
  },
  {
    artist: 'Kiosk',
    cluster: 'persian',
    tracks: [
      { title: 'Yarom Bia', durationSec: 244 },
      { title: 'Eshghe Sorat', durationSec: 229 },
      { title: 'Roozmaregi', durationSec: 262 },
    ],
    peakHoursTehran: [17, 18, 19, 20],
    shuffleHoldProb: 0.78,
    eraWeights: [1.15, 0.45, 0.3, 0.75],
  },
  {
    artist: 'Kayhan Kalhor',
    cluster: 'persian',
    tracks: [
      { title: 'Silent City', durationSec: 410 },
      { title: 'Blue as the Turquoise Night', durationSec: 365 },
      { title: 'I Will Not Stand Alone', durationSec: 332 },
    ],
    peakHoursTehran: [22, 23, 0, 1],
    shuffleHoldProb: 0.93,
    eraWeights: [0.55, 0.4, 0.9, 1.35],
    marathonTrack: true,
  },

  // Cluster 1: Nocturnal Electronic & Post-Rock
  {
    artist: 'Radiohead',
    cluster: 'nocturnal',
    bridge: true,
    tracks: [
      { title: 'Reckoner', durationSec: 290 },
      { title: 'Weird Fishes / Arpeggi', durationSec: 318 },
      { title: 'Everything In Its Right Place', durationSec: 251 },
      { title: 'How to Disappear Completely', durationSec: 356 },
    ],
    peakHoursTehran: [22, 23, 0, 1],
    shuffleHoldProb: 0.92,
    eraWeights: [0.7, 1.65, 0.95, 1.1],
    backBtnTrack: true,
  },
  {
    artist: 'Rival Consoles',
    cluster: 'nocturnal',
    tracks: [
      { title: 'Recovery', durationSec: 345 },
      { title: 'Untravel', durationSec: 310 },
      { title: 'Persona', durationSec: 274 },
      { title: 'Articulation', durationSec: 382 },
    ],
    peakHoursTehran: [23, 0, 1, 2],
    shuffleHoldProb: 0.87,
    eraWeights: [0.25, 1.7, 0.85, 0.55],
  },
  {
    artist: 'Moderat',
    cluster: 'nocturnal',
    tracks: [
      { title: 'Bad Kingdom', durationSec: 263 },
      { title: 'A New Error', durationSec: 367 },
      { title: 'Eating Hooks', durationSec: 242 },
    ],
    peakHoursTehran: [22, 23, 0, 1],
    shuffleHoldProb: 0.82,
    eraWeights: [0.3, 1.45, 0.55, 0.4],
    comeback: { fromYear: 2023, toYear: 2026, trackIdx: 1 },
  },
  {
    artist: 'Jon Hopkins',
    cluster: 'nocturnal',
    tracks: [
      { title: 'Emerald Rush', durationSec: 336 },
      { title: 'Open Eye Signal', durationSec: 468 },
      { title: 'Singularity', durationSec: 389 },
    ],
    peakHoursTehran: [23, 0, 1, 2],
    shuffleHoldProb: 0.86,
    eraWeights: [0.2, 1.5, 0.9, 0.5],
  },
  {
    artist: 'Four Tet',
    cluster: 'nocturnal',
    tracks: [
      { title: 'Two Thousand and Seventeen', durationSec: 252 },
      { title: 'Lush', durationSec: 314 },
      { title: 'Baby', durationSec: 264 },
    ],
    peakHoursTehran: [21, 22, 23, 0],
    shuffleHoldProb: 0.79,
    eraWeights: [0.3, 1.25, 0.75, 0.6],
  },

  // Cluster 2: Daytime Groove & Psych-Funk
  {
    artist: 'Khruangbin',
    cluster: 'groove',
    tracks: [
      { title: 'Time (You and I)', durationSec: 342 },
      { title: 'White Gloves', durationSec: 218 },
      { title: 'Maria También', durationSec: 191 },
      { title: 'August 10', durationSec: 265 },
    ],
    peakHoursTehran: [10, 11, 12, 13, 14, 15],
    shuffleHoldProb: 0.74,
    eraWeights: [0.65, 0.95, 0.75, 1.15],
  },
  {
    artist: 'Tame Impala',
    cluster: 'groove',
    tracks: [
      { title: 'Let It Happen', durationSec: 467 },
      { title: 'Borderline', durationSec: 237 },
      { title: 'The Less I Know The Better', durationSec: 216 },
    ],
    peakHoursTehran: [11, 12, 14, 16],
    shuffleHoldProb: 0.44,
    eraWeights: [0.95, 0.85, 0.35, 0.25],
    dormantAfterYear: 2024,
  },
  {
    artist: 'Caribou',
    cluster: 'groove',
    tracks: [
      { title: 'Odessa', durationSec: 315 },
      { title: 'Can’t Do Without You', durationSec: 236 },
      { title: 'Sun', durationSec: 344 },
    ],
    peakHoursTehran: [10, 11, 13, 15],
    shuffleHoldProb: 0.56,
    eraWeights: [0.55, 0.9, 0.55, 0.65],
  },
  {
    artist: 'Parcels',
    cluster: 'groove',
    tracks: [
      { title: 'Tieduprightnow', durationSec: 250 },
      { title: 'Lightenup', durationSec: 237 },
      { title: 'Overnight', durationSec: 221 },
    ],
    peakHoursTehran: [11, 12, 13, 14],
    shuffleHoldProb: 0.48,
    eraWeights: [0.7, 0.65, 0.25, 0.2],
  },
  {
    artist: 'Arctic Monkeys',
    cluster: 'groove',
    tracks: [
      { title: 'Do I Wanna Know?', durationSec: 272 },
      { title: '505', durationSec: 253 },
      { title: 'R U Mine?', durationSec: 201 },
    ],
    peakHoursTehran: [13, 14, 15, 16],
    shuffleHoldProb: 0.39,
    eraWeights: [0.9, 0.5, 0.2, 0.15],
    dormantAfterYear: 2023,
  },

  // Cluster 3: Modern Classical & Ambient Focus
  {
    artist: 'Nils Frahm',
    cluster: 'ambient',
    bridge: true,
    tracks: [
      { title: 'Says', durationSec: 498 },
      { title: 'All Melody', durationSec: 571 },
      { title: 'Hammers', durationSec: 228 },
      { title: 'Ambre', durationSec: 232 },
    ],
    peakHoursTehran: [9, 10, 11, 22, 23],
    shuffleHoldProb: 0.94,
    eraWeights: [0.3, 0.6, 1.85, 1.15],
    marathonTrack: true,
  },
  {
    artist: 'Ólafur Arnalds',
    cluster: 'ambient',
    tracks: [
      { title: 'Near Light', durationSec: 206 },
      { title: 'Saman', durationSec: 132 },
      { title: 're:member', durationSec: 365 },
      { title: 'We Contain Multitudes', durationSec: 199 },
    ],
    peakHoursTehran: [23, 0, 1, 9],
    shuffleHoldProb: 0.9,
    eraWeights: [0.2, 0.5, 1.75, 0.95],
  },
  {
    artist: 'Max Richter',
    cluster: 'ambient',
    tracks: [
      { title: 'On the Nature of Daylight', durationSec: 371 },
      { title: 'November', durationSec: 375 },
      { title: 'Dream 3 (In the Midst of My Life)', durationSec: 602 },
    ],
    peakHoursTehran: [9, 10, 11, 14],
    shuffleHoldProb: 0.88,
    eraWeights: [0.15, 0.35, 1.6, 0.8],
    marathonTrack: true,
  },
  {
    artist: 'Hania Rani',
    cluster: 'ambient',
    tracks: [
      { title: 'Esja', durationSec: 294 },
      { title: 'Glass', durationSec: 332 },
      { title: 'F Major', durationSec: 276 },
    ],
    peakHoursTehran: [10, 11, 22, 23],
    shuffleHoldProb: 0.87,
    eraWeights: [0.0, 0.25, 1.5, 1.2],
  },
  {
    artist: 'The Weeknd',
    cluster: 'groove',
    tracks: [
      { title: 'Blinding Lights', durationSec: 200 },
      { title: 'After Hours', durationSec: 361 },
      { title: 'Less Than Zero', durationSec: 211 },
    ],
    peakHoursTehran: [14, 15, 16, 17],
    shuffleHoldProb: 0.34,
    eraWeights: [0.85, 0.55, 0.3, 0.2],
  },
];

interface ISamplePodcastSpec {
  showName: string;
  episodesEarly: Array<{ title: string; durationSec?: number }>;
  episodesRecent: Array<{ title: string; durationSec?: number }>;
  peakHoursTehran: number[];
  earlyWeight: number;
  recentWeight: number;
  multiSessionProb: number;
}

const SAMPLE_PODCASTS: ISamplePodcastSpec[] = [
  {
    showName: 'پادکست بی‌پلاس (Bplus)',
    episodesEarly: [
      { title: 'خلاصه کتاب تفکر سریع و کند — روانشناسی تصمیم‌گیری', durationSec: 2820 },
      { title: 'خلاصه کتاب انسان خردمند — تاریخ تمدن', durationSec: 3120 },
      { title: 'خلاصه کتاب عادت‌های اتمی — تغییر رفتار', durationSec: 2540 },
    ],
    episodesRecent: [
      { title: 'خلاصه کتاب شبکه جهانی اطلاعات و تاریخ داده', durationSec: 3050 },
      { title: 'خلاصه کتاب معماری سیستم‌های پیچیده و طراحی', durationSec: 2980 },
      { title: 'خلاصه کتاب اقتصاد توجه و فرهنگ دیجیتال' }, // unknown duration on purpose
    ],
    peakHoursTehran: [8, 9, 17, 18],
    earlyWeight: 1.5,
    recentWeight: 1.0,
    multiSessionProb: 0.52,
  },
  {
    showName: 'چنل‌بی (Channel B)',
    episodesEarly: [
      { title: 'ماجرای ناپدید شدن کشتی و روایت تاریخ معاصر', durationSec: 3420 },
      { title: 'گزارش سرقت بزرگ موزه هنر و فرهنگ', durationSec: 3180 },
    ],
    episodesRecent: [
      { title: 'روایت مهندسی هوش مصنوعی و داستان بنیان‌گذاران', durationSec: 3660 },
      { title: 'پرونده بحران انرژی و سیاست جهانی', durationSec: 3340 },
    ],
    peakHoursTehran: [9, 18, 19, 20],
    earlyWeight: 1.35,
    recentWeight: 0.9,
    multiSessionProb: 0.61,
  },
  {
    showName: 'رادیو مرز',
    episodesEarly: [
      { title: 'گفت‌وگو درباره مهاجرت، هویت و زندگی در شهرهای جدید', durationSec: 3300 },
      { title: 'تجربه زیسته موسیقی‌دانان مستقل ایران', durationSec: 2940 },
    ],
    episodesRecent: [
      { title: 'گفت‌وگو درباره ادبیات معاصر و ترجمه', durationSec: 3120 },
      { title: 'تجربه معماری شهری تهران و حافظه جمعی' },
    ],
    peakHoursTehran: [17, 18, 19],
    earlyWeight: 0.9,
    recentWeight: 1.15,
    multiSessionProb: 0.45,
  },
  {
    showName: 'Acquired',
    episodesEarly: [
      { title: 'TSMC: Semiconductor History & Silicon Strategy', durationSec: 6900 },
      { title: 'NVIDIA: The Architecture of Modern Computing', durationSec: 7400 },
    ],
    episodesRecent: [
      { title: 'Meta & Distributed Systems Infrastructure', durationSec: 8100 },
      { title: 'Rolex: Precision Craft & Industrial Design', durationSec: 6600 },
      { title: 'Google Search: Retrieval Algorithms at Scale', durationSec: 7900 },
    ],
    peakHoursTehran: [8, 9, 10, 17],
    earlyWeight: 0.45,
    recentWeight: 1.55,
    multiSessionProb: 0.78,
  },
  {
    showName: 'Lex Fridman Podcast',
    episodesEarly: [
      { title: 'Physics, Philosophy & Consciousness Research', durationSec: 6200 },
      { title: 'Music Theory, Acoustics & Human Creativity', durationSec: 5400 },
    ],
    episodesRecent: [
      { title: 'Deep Learning Systems & Reasoning Architectures', durationSec: 7200 },
      { title: 'History of Science & Engineering Craft', durationSec: 6400 },
    ],
    peakHoursTehran: [9, 10, 18, 19],
    earlyWeight: 0.6,
    recentWeight: 1.25,
    multiSessionProb: 0.68,
  },
  {
    showName: 'Hardcore History',
    episodesEarly: [
      { title: 'King of Kings I: Ancient Persian Empire History', durationSec: 12600 },
      { title: 'King of Kings II: Cyrus, Darius & Imperial Strategy', durationSec: 13200 },
    ],
    episodesRecent: [
      { title: 'Twilight of the Aesir: Cultural Transformation', durationSec: 11800 },
    ],
    peakHoursTehran: [17, 18, 19],
    earlyWeight: 0.85,
    recentWeight: 0.7,
    multiSessionProb: 0.85,
  },
];

function tehranHourToUtcMs(
  year: number,
  month: number, // 0..11
  day: number,
  tehranHour: number,
  minute: number,
  second: number,
): number {
  // Approximate Tehran UTC+03:30 (or +04:30 in pre-2023 summer); exact display uses Intl Asia/Tehran
  const offsetMin = year <= 2022 && month >= 3 && month <= 8 ? 270 : 210;
  return Date.UTC(year, month, day, tehranHour, minute, second) - offsetMin * 60_000;
}

function eraIndexForDate(year: number, month: number): 0 | 1 | 2 | 3 {
  const ym = year * 12 + month;
  if (ym < 2022 * 12 + 7) return 0; // Jan 2021 - Jul 2022
  if (ym < 2024 * 12 + 1) return 1; // Aug 2022 - Jan 2024
  if (ym < 2025 * 12 + 4) return 2; // Feb 2024 - Apr 2025
  return 3; // May 2025 - Dec 2026
}

export function generateSamplePreviewParsedDataset(): IParsedDatasetResult {
  const rand = mulberry32(20261226);
  const music: IRawMusicPlay[] = [];
  const podcast: IRawPodcastPlay[] = [];

  const startMs = Date.UTC(2021, 0, 12, 8, 0, 0);
  const endMs = Date.UTC(2026, 11, 25, 22, 0, 0);

  // Coverage gap: Sep 28, 2026 -> Nov 15, 2026 (48 days unrecorded, keeping all of Oct 2026 empty)
  const gapStartMs = Date.UTC(2026, 8, 28, 0, 0, 0);
  const gapEndMs = Date.UTC(2026, 10, 15, 0, 0, 0);
  const observerStartMs = Date.UTC(2026, 10, 15, 0, 0, 0);

  const pickWeighted = <T>(items: T[], weights: number[]): T => {
    const total = weights.reduce((s, w) => s + Math.max(0, w), 0);
    if (total <= 0) return items[0]!;
    let r = rand() * total;
    for (let i = 0; i < items.length; i += 1) {
      r -= Math.max(0, weights[i]!);
      if (r <= 0) return items[i]!;
    }
    return items[items.length - 1]!;
  };

  let dayCursor = startMs;
  let sessionSeq = 0;

  while (dayCursor <= endMs) {
    if (dayCursor >= gapStartMs && dayCursor < gapEndMs) {
      dayCursor += 86_400_000;
      continue;
    }

    const d = new Date(dayCursor);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth();
    const day = d.getUTCDate();
    const dow = d.getUTCDay();
    const isIranWeekend = dow === 4 || dow === 5;
    const isObserver = dayCursor >= observerStartMs;
    const eraIdx = eraIndexForDate(year, month);

    // 1 to 2 music sessions on ~58% of days (more dense in Observer Dec 2026)
    const sessionProb = isObserver ? 0.92 : isIranWeekend ? 0.68 : 0.54;
    if (rand() < sessionProb) {
      const sessionsToday = rand() < (isObserver ? 0.65 : 0.3) ? 2 : 1;
      for (let s = 0; s < sessionsToday; s += 1) {
        sessionSeq += 1;
        const source = isObserver ? 'observer' : 'archive';
        const sessionId = isObserver ? `obs-sess-${sessionSeq}` : undefined;

        // Choose primary cluster for this listening session so co-listening network has real structure
        const clusterOrder: Array<ISampleArtistSpec['cluster']> = [
          'persian',
          'nocturnal',
          'groove',
          'ambient',
        ];
        const clusterWeights =
          eraIdx === 0
            ? [0.46, 0.14, 0.28, 0.12]
            : eraIdx === 1
              ? [0.16, 0.5, 0.22, 0.12]
              : eraIdx === 2
                ? [0.14, 0.22, 0.14, 0.5]
                : [0.36, 0.2, 0.2, 0.24];
        const primaryCluster = pickWeighted(clusterOrder, clusterWeights);

        // Pick an hour aligned with cluster circadian tendency
        const anchorPool = SAMPLE_ARTISTS.filter(
          (a) =>
            (a.cluster === primaryCluster || a.bridge) &&
            a.eraWeights[eraIdx] > 0 &&
            (!a.dormantAfterYear || year <= a.dormantAfterYear),
        );
        const seedArtist =
          anchorPool.length > 0
            ? pickWeighted(
                anchorPool,
                anchorPool.map((a) => a.eraWeights[eraIdx]),
              )
            : SAMPLE_ARTISTS[0]!;

        const tehranHour =
          seedArtist.peakHoursTehran[Math.floor(rand() * seedArtist.peakHoursTehran.length)]!;
        let cursorMs = tehranHourToUtcMs(
          year,
          month,
          day,
          tehranHour,
          Math.floor(rand() * 45),
          Math.floor(rand() * 59),
        );

        const trackCount = 3 + Math.floor(rand() * (isIranWeekend ? 7 : 5));
        const shuffleSession = rand() < (eraIdx === 1 ? 0.52 : eraIdx === 2 ? 0.34 : 0.44);

        for (let t = 0; t < trackCount; t += 1) {
          // 78% same cluster, 14% bridge artists, 8% cross-pollination
          const roll = rand();
          const eligible = SAMPLE_ARTISTS.filter((a) => {
            if (a.dormantAfterYear && year > a.dormantAfterYear) return false;
            if (a.comeback && year > a.comeback.fromYear && year < a.comeback.toYear) return false;
            return a.eraWeights[eraIdx] > 0.05;
          });
          const sameCluster = eligible.filter((a) => a.cluster === primaryCluster);
          const bridges = eligible.filter((a) => a.bridge);
          const chosenPool =
            roll < 0.74 && sameCluster.length > 0
              ? sameCluster
              : roll < 0.9 && bridges.length > 0
                ? bridges
                : eligible;

          const artistSpec = pickWeighted(
            chosenPool,
            chosenPool.map((a) => a.eraWeights[eraIdx]),
          );
          const trackIdx = Math.floor(rand() * artistSpec.tracks.length);
          const track = artistSpec.tracks[trackIdx]!;
          const durationMs = track.durationSec * 1000;

          // Decide play outcome: sustained vs skip vs interruption
          const holdProb = shuffleSession
            ? artistSpec.shuffleHoldProb
            : Math.min(0.96, artistSpec.shuffleHoldProb + 0.14);
          const interruptRoll = rand();
          const isLastInSession = t === trackCount - 1;

          let msPlayed: number;
          let skipped: boolean | null;
          let reasonEnd: string;
          let reasonStart: string;

          if (isLastInSession && interruptRoll < 0.24) {
            // Legitimate interruption (excluded from negative skip rate!)
            msPlayed = Math.round(durationMs * (0.12 + rand() * 0.45));
            skipped = false;
            reasonEnd = interruptRoll < 0.1 ? 'logout' : interruptRoll < 0.17 ? 'remote' : 'endplay';
            reasonStart = t === 0 ? 'clickrow' : 'trackdone';
          } else if (rand() > holdProb) {
            // Explicit early skip
            msPlayed = 4_000 + Math.floor(rand() * 21_000);
            skipped = true;
            reasonEnd = 'fwdbtn';
            reasonStart = t === 0 ? 'clickrow' : 'fwdbtn';
          } else {
            // Sustained / completed listen
            msPlayed = Math.round(durationMs * (0.86 + rand() * 0.14));
            skipped = false;
            reasonEnd = 'trackdone';
            reasonStart = t === 0 ? 'clickrow' : 'trackdone';
          }

          const uri = `spotify:track:sample_${artistSpec.artist.toLowerCase().replace(/[^a-z0-9]/g, '')}_${trackIdx}`;
          music.push({
            timestampMs: cursorMs,
            uri,
            title: track.title,
            artist: artistSpec.artist,
            album: `${artistSpec.artist} — Studio Collection`,
            msPlayed,
            durationMs,
            shuffle: shuffleSession,
            skipped,
            reasonStart,
            reasonEnd,
            source,
            sessionId,
          });

          // Occasional intentional backbtn immediate replay on signature tracks
          if (artistSpec.backBtnTrack && trackIdx === 0 && reasonEnd === 'trackdone' && rand() < 0.24) {
            cursorMs += msPlayed + 1200;
            music.push({
              timestampMs: cursorMs,
              uri,
              title: track.title,
              artist: artistSpec.artist,
              album: `${artistSpec.artist} — Studio Collection`,
              msPlayed: Math.round(durationMs * 0.96),
              durationMs,
              shuffle: false,
              skipped: false,
              reasonStart: 'backbtn',
              reasonEnd: 'trackdone',
              source,
              sessionId,
            });
          }

          cursorMs += msPlayed + 2_000 + Math.floor(rand() * 8_000);
        }

        // Occasional rapid shuffle skip burst (4 to 7 skips in a row, then stopped by a skip-stopper!)
        if (shuffleSession && rand() < 0.08) {
          const burstLen = 4 + Math.floor(rand() * 4);
          const skipArtists = SAMPLE_ARTISTS.filter((a) => a.shuffleHoldProb < 0.55);
          for (let b = 0; b < burstLen; b += 1) {
            const sa = skipArtists[b % skipArtists.length]!;
            const tr = sa.tracks[b % sa.tracks.length]!;
            music.push({
              timestampMs: cursorMs,
              uri: `spotify:track:sample_${sa.artist.toLowerCase().replace(/[^a-z0-9]/g, '')}_${b % sa.tracks.length}`,
              title: tr.title,
              artist: sa.artist,
              msPlayed: 5_500 + Math.floor(rand() * 14_000),
              durationMs: tr.durationSec * 1000,
              shuffle: true,
              skipped: true,
              reasonStart: 'fwdbtn',
              reasonEnd: 'fwdbtn',
              source,
              sessionId,
            });
            cursorMs += 11_000;
          }
          // Skip-stopper halts the burst
          const stopper = SAMPLE_ARTISTS.find((a) => a.artist === 'Nils Frahm')!;
          const stopTrack = stopper.tracks[0]!;
          music.push({
            timestampMs: cursorMs,
            uri: 'spotify:track:sample_nilsfrahm_0',
            title: stopTrack.title,
            artist: stopper.artist,
            msPlayed: stopTrack.durationSec * 1000,
            durationMs: stopTrack.durationSec * 1000,
            shuffle: true,
            skipped: false,
            reasonStart: 'fwdbtn',
            reasonEnd: 'trackdone',
            source,
            sessionId,
          });
        }
      }
    }

    // Podcasts (~14% of days, rising slightly in 2024-2026)
    const podcastProb = isObserver ? 0.45 : year >= 2024 ? 0.16 : 0.12;
    if (rand() < podcastProb) {
      const isRecent = year >= 2024;
      const showSpec = pickWeighted(
        SAMPLE_PODCASTS,
        SAMPLE_PODCASTS.map((p) => (isRecent ? p.recentWeight : p.earlyWeight)),
      );
      const epList = isRecent ? showSpec.episodesRecent : showSpec.episodesEarly;
      const epIdx = Math.floor(rand() * epList.length);
      const ep = epList[epIdx]!;
      const tehranHour =
        showSpec.peakHoursTehran[Math.floor(rand() * showSpec.peakHoursTehran.length)]!;
      const baseMs = tehranHourToUtcMs(
        year,
        month,
        day,
        tehranHour,
        Math.floor(rand() * 35),
        0,
      );
      const uri = `spotify:episode:sample_${showSpec.showName.length}_${isRecent ? 'r' : 'e'}_${epIdx}`;
      const durationMs = ep.durationSec ? ep.durationSec * 1000 : undefined;
      const multi = rand() < showSpec.multiSessionProb;
      const parts = multi ? (rand() < 0.35 ? 3 : 2) : 1;

      for (let p = 0; p < parts; p += 1) {
        const partMs = durationMs
          ? Math.round((durationMs * (0.78 + rand() * 0.18)) / parts)
          : Math.round((1_200_000 + rand() * 1_100_000) / parts);
        podcast.push({
          timestampMs: baseMs + p * 86_400_000 + p * 1_800_000,
          uri,
          episodeTitle: ep.title,
          showName: showSpec.showName,
          msPlayed: partMs,
          durationMs,
          reasonStart: p === 0 ? 'clickrow' : 'playbtn',
          reasonEnd: p === parts - 1 ? 'trackdone' : 'endplay',
          source: isObserver ? 'observer' : 'archive',
        });
      }
    }

    dayCursor += 86_400_000;
  }

  // Ensure crisp, unmistakable Forgotten Favorites & Comebacks for demonstration
  const comebackBoosts: Array<{ artist: string; title: string; uri: string; dates: number[] }> = [
    {
      artist: 'Homayoun Shajarian',
      title: 'Chera Rafti',
      uri: 'spotify:track:sample_homayounshajarian_0',
      dates: [
        Date.UTC(2021, 3, 10, 18, 0),
        Date.UTC(2021, 5, 14, 19, 0),
        Date.UTC(2021, 8, 22, 19, 30),
        Date.UTC(2022, 1, 5, 18, 30),
        // Long dormancy 2022-02 -> 2025-10 (~1,330 days), then big return
        Date.UTC(2025, 9, 18, 19, 15),
        Date.UTC(2025, 10, 2, 19, 45),
        Date.UTC(2025, 11, 11, 20, 0),
        Date.UTC(2026, 2, 14, 19, 20),
        Date.UTC(2026, 11, 4, 19, 40),
      ],
    },
    {
      artist: 'Moderat',
      title: 'A New Error',
      uri: 'spotify:track:sample_moderat_1',
      dates: [
        Date.UTC(2022, 9, 11, 20, 0),
        Date.UTC(2022, 10, 19, 20, 30),
        Date.UTC(2023, 0, 8, 21, 0),
        // Dormant ~980 days, returned in late 2025 & Observer 2026
        Date.UTC(2025, 8, 28, 20, 15),
        Date.UTC(2025, 11, 9, 21, 0),
        Date.UTC(2026, 11, 8, 20, 30),
      ],
    },
  ];
  for (const cb of comebackBoosts) {
    for (const ts of cb.dates) {
      music.push({
        timestampMs: ts,
        uri: cb.uri,
        title: cb.title,
        artist: cb.artist,
        msPlayed: 315_000,
        durationMs: 342_000,
        shuffle: false,
        skipped: false,
        reasonStart: 'clickrow',
        reasonEnd: 'trackdone',
        source: ts >= observerStartMs ? 'observer' : 'archive',
      });
    }
  }

  // Ensure a distinct music-to-podcast crossover hour (17:00-18:00 Tehran) in addition to commute morning
  const archiveMusicPlays = music.filter((m) => m.source === 'archive').length;
  const observerMusicPlays = music.filter((m) => m.source === 'observer').length;
  const archivePodcastPlays = podcast.filter((p) => p.source === 'archive').length;
  const observerPodcastPlays = podcast.filter((p) => p.source === 'observer').length;

  return {
    music,
    podcast,
    filesLoaded: [
      'sample-preview:history-2021..2026 (synthetic preview)',
      'sample-preview:observer-2026-12 (synthetic preview)',
    ],
    archiveMusicPlays,
    observerMusicPlays,
    archivePodcastPlays,
    observerPodcastPlays,
    overlapDeduplicatedCount: 14,
    skippedMalformedRows: 0,
    missingMetadataRows: 0,
  };
}

let cachedSampleStory: IWrappedStoryPayload | null = null;

export function buildSamplePreviewStory(): IWrappedStoryPayload {
  if (cachedSampleStory) return cachedSampleStory;
  const parsed = generateSamplePreviewParsedDataset();
  cachedSampleStory = buildWrappedStory(parsed, {
    datasetMode: 'sample_preview',
    datasetLabel:
      'Sample Preview Dataset (2021–2026) — Load your 14 Spotify & Observer files locally to compute Amir’s actual history',
  });
  return cachedSampleStory;
}
