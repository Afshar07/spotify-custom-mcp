// Portable multilingual normalization, canonicalization, tokenization, and circadian utilities.
// Zero Node-only dependencies so Cloudflare Workers can import this module directly.

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const ARABIC_DIACRITICS_RE = /[\u064b-\u065f\u0670\u06d6-\u06ed]/g;
const ZERO_WIDTH_RE = /[\u200b\u200d\u200e\u200f\ufeff]/g;
const ZWNJ_RE = /\u200c+/g;

const PERSIAN_DIGITS: Record<string, string> = {
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
};

const ARABIC_TO_PERSIAN: Record<string, string> = {
  'ي': 'ی',
  'ى': 'ی',
  'ئ': 'ی',
  'ك': 'ک',
  'ة': 'ه',
  'ۀ': 'ه',
  'أ': 'ا',
  'إ': 'ا',
  'آ': 'ا',
  'ؤ': 'و',
};

// Known multi-word artist names containing commas or ampersands that should NOT be split.
const ATOMIC_ARTIST_NAMES = new Set([
  'earth, wind & fire',
  'tyler, the creator',
  'crosby, stills, nash & young',
  'crosby, stills & nash',
  'simon & garfunkel',
  'hall & oates',
  'daryl hall & john oates',
  'chase & status',
  'above & beyond',
  'mumford & sons',
  'florence + the machine',
  'tom petty and the heartbreakers',
  'florence and the machine',
  'bruce springsteen & the e street band',
  'guns n roses',
  'ac/dc',
  'r&b',
]);

const EDITION_SUFFIX_PATTERNS: RegExp[] = [
  /\s*\((?:feat\.?|ft\.?|featuring|with)\s+[^)]*\)/gi,
  /\s*\[(?:feat\.?|ft\.?|featuring|with)\s+[^\]]*\]/gi,
  /\s*\([^)]*(?:remaster(?:ed)?|deluxe|bonus track|radio edit|explicit|clean|live|acoustic|mono|stereo|version|mix|edit|anniversary|expanded|reissue|original motion picture|soundtrack)[^)]*\)/gi,
  /\s*\[[^\]]*(?:remaster(?:ed)?|deluxe|bonus track|radio edit|explicit|clean|live|acoustic|mono|stereo|version|mix|edit|anniversary|expanded|reissue)[^\]]*\]/gi,
  /\s*[-–—]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?|deluxe|bonus track|radio edit|live(?: at[^-–—]*)?|acoustic|single version|album version|original mix|extended mix|remix).*$/gi,
  /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/gi,
];

const ENGLISH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by', 'can',
  'could', 'did', 'do', 'does', 'doing', 'done', 'ep', 'episode', 'for', 'from',
  'get', 'getting', 'got', 'had', 'has', 'have', 'he', 'her', 'here', 'hers', 'him',
  'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'like', 'make',
  'more', 'most', 'my', 'new', 'no', 'not', 'now', 'of', 'off', 'on', 'one', 'only',
  'or', 'other', 'our', 'out', 'over', 'part', 'podcast', 's', 'she', 'should',
  'show', 'so', 'some', 't', 'talk', 'talking', 'than', 'that', 'the', 'their',
  'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'up', 'us', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'why', 'will', 'with', 'without', 'would', 'you', 'your',
]);

const PERSIAN_STOPWORDS = new Set([
  'از', 'است', 'این', 'با', 'باد', 'باشد', 'برای', 'بر', 'به', 'بود', 'بودن', 'بی',
  'تا', 'تو', 'توی', 'جای', 'چرا', 'چه', 'چون', 'چی', 'چیز', 'حتی', 'خود', 'در',
  'دارد', 'دارم', 'دارند', 'داره', 'داشت', 'درباره', 'دیگر', 'دیگه', 'را', 'رو',
  'روی', 'زیر', 'شد', 'شده', 'شما', 'شو', 'قسمت', 'اپیزود', 'پادکست', 'فصل', 'شماره',
  'که', 'کرد', 'کردن', 'کرده', 'کن', 'کند', 'کنم', 'کنیم', 'ما', 'مثل', 'من', 'مورد',
  'می', 'میشه', 'نمی', 'نیست', 'ها', 'های', 'هایی', 'هر', 'هست', 'هستند', 'هم',
  'همان', 'همه', 'همین', 'هنوز', 'هیچ', 'و', 'ولی', 'یا', 'یک', 'یکی', 'یه', 'اون',
]);

/**
 * Normalizes text across Latin + Persian/Arabic scripts:
 * - NFKC canonical form
 * - Folds Latin diacritics (`JAŸ-Z` -> `jay-z`, `Tiësto` -> `tiesto`)
 * - Folds Arabic variants into standard Persian letters (`ي`->`ی`, `ك`->`ک`, etc.)
 * - Normalizes Persian/Arabic numerals to ASCII digits
 * - Replaces ZWNJ with a space so Persian compound tokens match consistently
 */
export function normalizeText(input: string): string {
  if (!input) return '';
  let out = input.normalize('NFKD');
  out = out.replace(COMBINING_MARKS_RE, '');
  out = out.replace(ARABIC_DIACRITICS_RE, '');
  out = out.replace(ZERO_WIDTH_RE, '');
  out = out.replace(ZWNJ_RE, ' ');
  let mapped = '';
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]!;
    mapped += ARABIC_TO_PERSIAN[ch] ?? PERSIAN_DIGITS[ch] ?? ch;
  }
  return mapped
    .toLowerCase()
    .replace(/[\u2018\u2019'`´]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalizes an artist display name into a stable lookup key. */
export function normalizeArtistKey(name: string): string {
  const base = normalizeText(name)
    .replace(/^the\s+/, (match) => match) // preserve "the ..." so "the weeknd" stays distinct
    .replace(/["""()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base;
}

/** Normalizes a podcast show name into a stable lookup key. */
export function normalizeShowKey(name: string): string {
  return normalizeText(name)
    .replace(/[|•·–—-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits a multi-artist credit string (e.g. `"Gdaal, The Done"` or `"JAŸ-Z, Eminem"`)
 * into normalized unique artist keys while preserving atomic band names.
 */
export function splitArtistCredits(artistField: string, explicitArtists?: string[]): string[] {
  const rawList: string[] = [];
  if (explicitArtists && explicitArtists.length > 0) {
    for (const item of explicitArtists) {
      if (item && item.trim()) rawList.push(item.trim());
    }
  } else if (artistField && artistField.trim()) {
    rawList.push(artistField.trim());
  }

  const keys: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawList) {
    const folded = normalizeText(raw);
    if (!folded) continue;
    if (ATOMIC_ARTIST_NAMES.has(folded)) {
      const key = normalizeArtistKey(raw);
      if (key && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
      continue;
    }

    const parts = raw
      .split(/\s*(?:,|;|×|\bx\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)
      .map((part) => part.trim())
      .filter(Boolean);

    for (const part of parts) {
      const key = normalizeArtistKey(part);
      if (key && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }

  return keys;
}

/** Strips remaster/deluxe/live/featuring suffixes so duplicate releases canonicalize together. */
export function normalizeTrackTitleForCanonical(title: string): string {
  let clean = normalizeText(title);
  for (const pattern of EDITION_SUFFIX_PATTERNS) {
    clean = clean.replace(pattern, ' ');
  }
  clean = clean
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean || normalizeText(title);
}

/** Builds a cross-release canonical song key (`primaryArtistKey::cleanTitle`). */
export function buildCanonicalTrackKey(title: string, primaryArtist: string): string {
  const artistKeys = splitArtistCredits(primaryArtist);
  const primaryKey = artistKeys[0] ?? normalizeArtistKey(primaryArtist);
  const cleanTitle = normalizeTrackTitleForCanonical(title);
  return `${primaryKey}::${cleanTitle}`;
}

/** Builds a canonical podcast episode key (`showKey::cleanTitle`). */
export function buildCanonicalEpisodeKey(showName: string, episodeTitle: string): string {
  const showKey = normalizeShowKey(showName);
  const cleanTitle = normalizeText(episodeTitle)
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `${showKey}::${cleanTitle}`;
}

/**
 * Bilingual English + Persian tokenizer for podcast BM25, show/topic matching,
 * and music vibe query alignment.
 */
export function tokenizeBilingual(text: string): string[] {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  const matches = normalized.match(/[\p{L}\p{N}]+/gu);
  if (!matches) return [];

  const tokens: string[] = [];
  for (const raw of matches) {
    if (raw.length < 2) continue;
    // Skip pure numbers unless they look like meaningful domain terms (e.g. 16 for Tabaghe 16, 2026)
    if (/^\d+$/.test(raw) && raw.length !== 4 && raw !== '16' && raw !== '360') continue;
    if (ENGLISH_STOPWORDS.has(raw) || PERSIAN_STOPWORDS.has(raw)) continue;

    // Light English plural stemming (conservative, preserves tech terms like "css", "js", "aws")
    let token = raw;
    if (/^[a-z]{5,}$/.test(token) && token.endsWith('ies')) {
      token = `${token.slice(0, -3)}y`;
    } else if (/^[a-z]{5,}$/.test(token) && token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us')) {
      token = token.slice(0, -1);
    }

    if (token.length >= 2 && !ENGLISH_STOPWORDS.has(token) && !PERSIAN_STOPWORDS.has(token)) {
      tokens.push(token);
    }
  }
  return tokens;
}

// ---- Timezone & Circadian Math ---------------------------------------------

export interface ILocalTimeParts {
  hour: number;
  dayOfWeek: number; // 0 = Sunday .. 6 = Saturday
  isWeekend: boolean;
  dayKey: string; // YYYY-MM-DD in local time
  weekKey: string; // YYYY-W## bucket
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    FORMATTER_CACHE.set(timeZone, formatter);
  }
  return formatter;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Extracts local hour, day-of-week, weekend flag, day key, and week key for a timestamp. */
export function getLocalTimeParts(timestampMs: number, timeZone = 'UTC'): ILocalTimeParts {
  const date = new Date(timestampMs);
  let year = '1970';
  let month = '01';
  let day = '01';
  let hour = 0;
  let dayOfWeek = 0;

  try {
    const parts = getFormatter(timeZone).formatToParts(date);
    for (const part of parts) {
      if (part.type === 'year') year = part.value;
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
      else if (part.type === 'hour') hour = Number(part.value) % 24;
      else if (part.type === 'weekday') dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
    }
  } catch {
    year = String(date.getUTCFullYear());
    month = String(date.getUTCMonth() + 1).padStart(2, '0');
    day = String(date.getUTCDate()).padStart(2, '0');
    hour = date.getUTCHours();
    dayOfWeek = date.getUTCDay();
  }

  const dayKey = `${year}-${month}-${day}`;
  const weekNum = Math.floor(timestampMs / (7 * 86_400_000));
  const weekKey = `${year}-w${weekNum}`;
  // Friday & Saturday or Saturday & Sunday: support standard Sat/Sun + Iran Thu/Fri gracefully via weekday weight;
  // here we use Fri+Sat for Asia/Tehran and Sat+Sun elsewhere.
  const isTehran = timeZone.toLowerCase().includes('tehran');
  const isWeekend = isTehran
    ? (dayOfWeek === 4 || dayOfWeek === 5) // Thu/Fri in Tehran
    : (dayOfWeek === 0 || dayOfWeek === 6);

  return { hour, dayOfWeek, isWeekend, dayKey, weekKey };
}

/** Circular distance in hours on a 24-hour clock in [0, 12]. */
export function circularHourDistance(h1: number, h2: number): number {
  const diff = Math.abs(((h1 % 24) + 24) % 24 - ((h2 % 24) + 24) % 24);
  return Math.min(diff, 24 - diff);
}

/**
 * Smooths a raw 24-hour histogram using a circular Gaussian / von-Mises-style kernel
 * and blends with a uniform prior so low-count items never overfit a single hour.
 */
export function smoothHourlyHistogram(
  rawCounts: number[],
  sigmaHours = 1.65,
  priorMass = 2.4,
): number[] {
  const smoothed = new Array<number>(24).fill(0);
  const twoSigmaSq = 2 * sigmaHours * sigmaHours;
  const totalRaw = rawCounts.reduce((acc, v) => acc + Math.max(0, v), 0);

  if (totalRaw <= 0) {
    return new Array<number>(24).fill(1 / 24);
  }

  for (let targetHour = 0; targetHour < 24; targetHour += 1) {
    let acc = priorMass / 24;
    for (let srcHour = 0; srcHour < 24; srcHour += 1) {
      const count = rawCounts[srcHour] ?? 0;
      if (count <= 0) continue;
      const dist = circularHourDistance(targetHour, srcHour);
      acc += count * Math.exp(-(dist * dist) / twoSigmaSq);
    }
    smoothed[targetHour] = acc;
  }

  const sum = smoothed.reduce((a, b) => a + b, 0);
  return sum > 0 ? smoothed.map((v) => roundNum(v / sum, 5)) : new Array<number>(24).fill(1 / 24);
}

/**
 * Computes bounded circadian lift in [-1, 1] comparing an item's local-hour probability
 * against the user's global baseline at that hour, damped by log-evidence.
 */
export function computeCircadianLift(
  entityHourly: number[] | undefined,
  globalHourly: number[],
  localHour: number,
  evidenceCount: number,
  minEvidence = 4,
): number {
  if (!entityHourly || entityHourly.length !== 24 || evidenceCount < minEvidence) {
    return 0;
  }
  const hourIdx = ((Math.floor(localHour) % 24) + 24) % 24;
  const pEntity = Math.max(entityHourly[hourIdx] ?? 1 / 24, 1e-4);
  const pGlobal = Math.max(globalHourly[hourIdx] ?? 1 / 24, 1e-4);
  const logRatio = Math.log(pEntity / pGlobal);
  const confidence = evidenceCount / (evidenceCount + 12);
  return clampNumber(Math.tanh(logRatio * 0.9) * confidence, -1, 1);
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

export function roundNum(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Exponential time decay factor: 0.5^(ageDays / halfLifeDays). */
export function exponentialDecay(ageMs: number, halfLifeDays: number): number {
  const clampedAgeDays = Math.max(0, ageMs / 86_400_000);
  return Math.pow(0.5, clampedAgeDays / halfLifeDays);
}
