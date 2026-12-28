import { buildTimeCapsules } from './time-capsules.js';
// Pure, portable, deterministic ingestion & storytelling analytics engine for Amir Wrapped.
// Runs identically in Node (local snapshot auto-load) and Browser (drag-and-drop 14 files).
// Zero external ML dependencies, zero Node-only imports, zero fabricated labels or emotions.

import type {
  ICoverageGap,
  IDataIntegritySummary,
  IForgottenArtistItem,
  IForgottenTrackItem,
  IGalaxyCluster,
  IGalaxyEdge,
  IGalaxyNode,
  IHourlyClockBin,
  IMonthlyTimelinePoint,
  IMusicalEra,
  IPodcastPersonalitySummary,
  IPodcastShowStat,
  IRawMusicPlay,
  IRawPodcastPlay,
  IRediscoveryItem,
  IShuffleArtistPoint,
  IShuffleParadoxSummary,
  IUnexpectedConnection,
  IWrappedStoryPayload,
} from './types.js';

export interface IInputTextFile {
  name: string;
  content: string;
}

export interface IParsedDatasetResult {
  music: IRawMusicPlay[];
  podcast: IRawPodcastPlay[];
  filesLoaded: string[];
  archiveMusicPlays: number;
  observerMusicPlays: number;
  archivePodcastPlays: number;
  observerPodcastPlays: number;
  overlapDeduplicatedCount: number;
  skippedMalformedRows: number;
  missingMetadataRows: number;
}

// ---- RFC-4180 TSV & Timestamp Parsing (matches all 14 snapshot files + Spotify JSON) ----

const TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)?$/;

export function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = TIMESTAMP_RE.exec(trimmed);
  if (!m) return null;
  const [, datePart, timePartRaw, zulu, sign, tzH, tzM] = m;
  let timePart = timePartRaw!;
  const dot = timePart.indexOf('.');
  if (dot !== -1 && timePart.length - dot - 1 > 3) {
    timePart = timePart.slice(0, dot + 4);
  }
  let tz = 'Z';
  if (zulu) {
    tz = 'Z';
  } else if (sign && tzH) {
    const h = Number(tzH);
    const min = tzM ? Number(tzM) : 0;
    if (!Number.isInteger(h) || !Number.isInteger(min) || h > 23 || min > 59) return null;
    tz = `${sign}${tzH}:${String(min).padStart(2, '0')}`;
  }
  const ms = Date.parse(`${datePart}T${timePart}${tz}`);
  return Number.isFinite(ms) ? ms : null;
}

function cleanField(raw: string | undefined): string | null {
  if (raw === undefined || raw === '' || raw === '\\N') return null;
  return raw;
}

function parseBool(raw: string | undefined): boolean | null {
  const v = cleanField(raw);
  if (v === null) return null;
  const low = v.toLowerCase();
  if (low === 'true' || low === 't' || low === '1') return true;
  if (low === 'false' || low === 'f' || low === '0') return false;
  return null;
}

function parseTsvSection(
  content: string,
  sectionName: string | null,
): { columns: string[]; rows: string[][] } {
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let cursor = 0;

  if (sectionName !== null) {
    const marker = `### ${sectionName}`;
    let found = -1;
    let lineStart = 0;
    while (lineStart <= normalized.length) {
      const nl = normalized.indexOf('\n', lineStart);
      const lineEnd = nl === -1 ? normalized.length : nl;
      if (normalized.slice(lineStart, lineEnd).trim() === marker) {
        found = nl === -1 ? normalized.length : nl + 1;
        break;
      }
      if (nl === -1) break;
      lineStart = nl + 1;
    }
    if (found === -1) return { columns: [], rows: [] };
    cursor = found;
  }

  const records: string[][] = [];
  const len = normalized.length;

  while (cursor < len) {
    if (normalized[cursor] === '\n') {
      cursor += 1;
      continue;
    }
    if (sectionName !== null && normalized.startsWith('### ', cursor)) {
      break;
    }
    const fields: string[] = [];
    let done = false;
    while (!done) {
      if (cursor >= len) {
        done = true;
        break;
      }
      if (normalized[cursor] === '"') {
        let field = '';
        cursor += 1;
        while (cursor < len) {
          const ch = normalized[cursor]!;
          if (ch === '"') {
            if (cursor + 1 < len && normalized[cursor + 1] === '"') {
              field += '"';
              cursor += 2;
            } else {
              cursor += 1;
              break;
            }
          } else {
            field += ch;
            cursor += 1;
          }
        }
        while (cursor < len && normalized[cursor] !== '\t' && normalized[cursor] !== '\n') {
          field += normalized[cursor]!;
          cursor += 1;
        }
        fields.push(field);
      } else {
        const start = cursor;
        while (cursor < len && normalized[cursor] !== '\t' && normalized[cursor] !== '\n') {
          cursor += 1;
        }
        fields.push(normalized.slice(start, cursor));
      }

      if (cursor < len && normalized[cursor] === '\t') {
        cursor += 1;
        if (cursor >= len || normalized[cursor] === '\n') {
          fields.push('');
          if (cursor < len && normalized[cursor] === '\n') cursor += 1;
          done = true;
        }
      } else {
        if (cursor < len && normalized[cursor] === '\n') cursor += 1;
        done = true;
      }
    }
    if (fields.length > 0 && !(fields.length === 1 && fields[0] === '')) {
      records.push(fields);
    }
  }

  if (records.length === 0) return { columns: [], rows: [] };
  return { columns: records[0]!, rows: records.slice(1) };
}

function colMap(columns: string[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (let i = 0; i < columns.length; i += 1) m[columns[i]!.trim()] = i;
  return m;
}

/**
 * Parses uploaded/local snapshot `.txt`/`.tsv` files AND/OR Spotify Extended Streaming History `.json` files.
 * Deduplicates Archive/Observer overlaps transparently (same URI within +-120s window).
 */
export function parseUploadedListeningFiles(files: IInputTextFile[]): IParsedDatasetResult {
  const musicRaw: IRawMusicPlay[] = [];
  const podcastRaw: IRawPodcastPlay[] = [];
  const filesLoaded: string[] = [];
  let skippedMalformedRows = 0;
  let missingMetadataRows = 0;

  interface ICatItem {
    trackName: string | null;
    artistName: string | null;
    albumName: string | null;
    trackUri: string | null;
    episodeName: string | null;
    showName: string | null;
    episodeUri: string | null;
  }
  const catalogById = new Map<string, ICatItem>();
  const catalogByUri = new Map<string, ICatItem>();

  interface IObsMeta {
    uri: string | null;
    itemName: string | null;
    creatorName: string | null;
    collectionName: string | null;
    durationMs?: number;
  }
  const mergeMeta = (a: IObsMeta | undefined, b: IObsMeta): IObsMeta =>
    !a
      ? b
      : {
          uri: a.uri ?? b.uri,
          itemName: a.itemName ?? b.itemName,
          creatorName: a.creatorName ?? b.creatorName,
          collectionName: a.collectionName ?? b.collectionName,
          durationMs: a.durationMs ?? b.durationMs,
        };

  const eventBySessionSeq = new Map<string, IObsMeta>();
  const eventMetaByUri = new Map<string, IObsMeta>();
  const metaByPlayId = new Map<string, IObsMeta>();

  const byLowerName = files.map((f) => ({
    base: f.name.split(/[\\/]/).pop() ?? f.name,
    low: (f.name.split(/[\\/]/).pop() ?? f.name).toLowerCase(),
    content: f.content,
  }));

  // 1. Historical Item Catalog
  for (const f of byLowerName) {
    if (f.low.includes('historical-item-catalog')) {
      filesLoaded.push(f.base);
      const { columns, rows } = parseTsvSection(f.content, null);
      const c = colMap(columns);
      for (const row of rows) {
        const id = cleanField(row[c.item_id ?? 0]);
        if (!id) continue;
        const item: ICatItem = {
          trackName: cleanField(row[c.master_metadata_track_name ?? 1]),
          artistName: cleanField(row[c.master_metadata_album_artist_name ?? 2]),
          albumName: cleanField(row[c.master_metadata_album_album_name ?? 3]),
          trackUri: cleanField(row[c.spotify_track_uri ?? 4]),
          episodeName: cleanField(row[c.episode_name ?? 5]),
          showName: cleanField(row[c.episode_show_name ?? 6]),
          episodeUri: cleanField(row[c.spotify_episode_uri ?? 7]),
        };
        catalogById.set(id, item);
        if (item.trackUri) catalogByUri.set(item.trackUri, item);
        if (item.episodeUri) catalogByUri.set(item.episodeUri, item);
      }
    }
  }

  // 2. Observer events metadata
  for (const f of byLowerName) {
    if (f.low.includes('observer-events')) {
      filesLoaded.push(f.base);
      const { columns, rows } = parseTsvSection(f.content, 'observer-events');
      const c = colMap(columns);
      for (const row of rows) {
        const sid = cleanField(row[c.session_id ?? 0]);
        const seq = cleanField(row[c.seq ?? 1]);
        const uri = cleanField(row[c.spotify_uri ?? 7]);
        const itemName = cleanField(row[c.item_name ?? 8]);
        const creatorName = cleanField(row[c.creator_name ?? 9]);
        const collectionName = cleanField(row[c.collection_name ?? 10]);
        const durRaw = cleanField(row[c.item_duration_ms ?? 12]);
        const durationMs =
          durRaw && Number.isFinite(Number(durRaw)) && Number(durRaw) > 0 ? Number(durRaw) : undefined;
        const meta: IObsMeta = { uri, itemName, creatorName, collectionName, durationMs };
        if (sid && seq) eventBySessionSeq.set(`${sid}::${seq}`, meta);
        if (uri && (itemName || creatorName || collectionName || durationMs)) {
          eventMetaByUri.set(uri, mergeMeta(eventMetaByUri.get(uri), meta));
        }
      }
    }
  }

  // 3. Observer playback evidence
  for (const f of byLowerName) {
    if (f.low.includes('observer-playback-evidence')) {
      filesLoaded.push(f.base);
      const { columns, rows } = parseTsvSection(f.content, 'latest-reconstructed-events');
      const c = colMap(columns);
      for (const row of rows) {
        const playId = cleanField(row[c.play_id ?? 1]);
        const captureId = cleanField(row[c.capture_id ?? 2]);
        const seq = cleanField(row[c.seq ?? 3]);
        if (!playId || !captureId || !seq) continue;
        const meta = eventBySessionSeq.get(`${captureId}::${seq}`);
        if (meta) metaByPlayId.set(playId, mergeMeta(metaByPlayId.get(playId), meta));
      }
    }
  }

  // 4. Archive history-YYYY*.txt
  for (const f of byLowerName) {
    if (/history-\d{4}/i.test(f.low) && !f.low.endsWith('.json')) {
      filesLoaded.push(f.base);
      const { columns, rows } = parseTsvSection(f.content, null);
      const c = colMap(columns);
      for (const row of rows) {
        const itemId = cleanField(row[c.item_id ?? 0]);
        const tsMs = parseTimestampMs(cleanField(row[c.ts ?? 1]));
        const msPlayed = Number(cleanField(row[c.ms_played ?? 2]) ?? '0');
        if (!itemId || tsMs === null || !Number.isFinite(msPlayed)) {
          skippedMalformedRows += 1;
          continue;
        }
        const item = catalogById.get(itemId);
        if (!item) {
          missingMetadataRows += 1;
          continue;
        }
        const reasonStart = cleanField(row[c.reason_start ?? 5]);
        const reasonEnd = cleanField(row[c.reason_end ?? 6]);
        const shuffle = parseBool(row[c.shuffle ?? 7]);
        const skipped = parseBool(row[c.skipped ?? 8]);

        if (item.trackUri && item.trackName && item.artistName) {
          musicRaw.push({
            timestampMs: tsMs,
            uri: item.trackUri,
            title: item.trackName,
            artist: item.artistName,
            ...(item.albumName ? { album: item.albumName } : {}),
            msPlayed: Math.max(0, msPlayed),
            shuffle,
            skipped,
            reasonStart,
            reasonEnd,
            source: 'archive',
          });
        } else if (item.showName && (item.episodeUri || item.episodeName)) {
          podcastRaw.push({
            timestampMs: tsMs,
            uri: item.episodeUri ?? `episode:${itemId}`,
            episodeTitle: item.episodeName ?? 'Untitled Episode',
            showName: item.showName,
            msPlayed: Math.max(0, msPlayed),
            reasonStart,
            reasonEnd,
            source: 'archive',
          });
        } else {
          missingMetadataRows += 1;
        }
      }
    }
  }

  // 5. Observer reconstructed plays
  for (const f of byLowerName) {
    if (f.low.includes('observer-reconstructed-plays')) {
      filesLoaded.push(f.base);
      const { columns, rows } = parseTsvSection(f.content, 'latest-reconstructed-plays');
      const c = colMap(columns);
      for (const row of rows) {
        const playId = cleanField(row[c.play_id ?? 0]);
        const startedAt = parseTimestampMs(cleanField(row[c.started_at ?? 9]));
        const endedAt = parseTimestampMs(cleanField(row[c.ended_at ?? 10]));
        const tsMs = endedAt ?? startedAt;
        const listenedMs = Number(cleanField(row[c.listened_ms ?? 11]) ?? '0');
        const contentType = (cleanField(row[c.content_type ?? 13]) ?? '').toLowerCase();
        const uri = cleanField(row[c.spotify_uri ?? 14]);
        if (tsMs === null || !uri || !Number.isFinite(listenedMs)) {
          skippedMalformedRows += 1;
          continue;
        }
        const playMeta = playId ? metaByPlayId.get(playId) : undefined;
        const uriMeta = eventMetaByUri.get(uri);
        const catMeta = catalogByUri.get(uri);

        const directItem = cleanField(row[c.item_name ?? 15]);
        const directCreator = cleanField(row[c.creator_name ?? 16]);
        const directCollection = cleanField(row[c.collection_name ?? 17]);
        const directDurRaw = cleanField(row[c.item_duration_ms ?? 29]);
        const directDur =
          directDurRaw && Number.isFinite(Number(directDurRaw)) && Number(directDurRaw) > 0
            ? Number(directDurRaw)
            : undefined;
        const durationMs = directDur ?? playMeta?.durationMs ?? uriMeta?.durationMs;
        const playOutcome = (cleanField(row[c.play_outcome ?? 28]) ?? '').toLowerCase();
        const sessionId = cleanField(row[c.listening_session_id ?? 33]) ?? undefined;
        const reasonEnd =
          playOutcome === 'completed' || playOutcome === 'near_complete'
            ? 'trackdone'
            : playOutcome === 'skipped' || playOutcome === 'quick_skip'
              ? 'fwdbtn'
              : cleanField(row[c.reason_end ?? 20]);
        const skipped = playOutcome.includes('skip') ? true : parseBool(row[c.skipped ?? 22]);

        if (contentType === 'music' || uri.startsWith('spotify:track:')) {
          const title = directItem ?? playMeta?.itemName ?? uriMeta?.itemName ?? catMeta?.trackName;
          const artist =
            directCreator ?? playMeta?.creatorName ?? uriMeta?.creatorName ?? catMeta?.artistName;
          const album =
            directCollection ??
            playMeta?.collectionName ??
            uriMeta?.collectionName ??
            catMeta?.albumName ??
            undefined;
          if (!title || !artist) {
            missingMetadataRows += 1;
            continue;
          }
          musicRaw.push({
            timestampMs: tsMs,
            uri,
            title,
            artist,
            ...(album ? { album } : {}),
            msPlayed: Math.max(0, listenedMs),
            ...(durationMs ? { durationMs } : {}),
            shuffle: parseBool(row[c.shuffle ?? 21]),
            skipped,
            reasonStart: cleanField(row[c.reason_start ?? 19]),
            reasonEnd,
            source: 'observer',
            ...(sessionId ? { sessionId } : {}),
          });
        } else if (contentType === 'podcast' || uri.startsWith('spotify:episode:')) {
          const episodeTitle =
            directItem ?? playMeta?.itemName ?? uriMeta?.itemName ?? catMeta?.episodeName;
          const showName =
            directCollection ??
            directCreator ??
            playMeta?.collectionName ??
            playMeta?.creatorName ??
            uriMeta?.collectionName ??
            uriMeta?.creatorName ??
            catMeta?.showName;
          if (!showName) {
            missingMetadataRows += 1;
            continue;
          }
          podcastRaw.push({
            timestampMs: tsMs,
            uri,
            episodeTitle: episodeTitle ?? 'Untitled Episode',
            showName,
            msPlayed: Math.max(0, listenedMs),
            ...(durationMs ? { durationMs } : {}),
            reasonStart: cleanField(row[c.reason_start ?? 19]),
            reasonEnd,
            source: 'observer',
            ...(sessionId ? { sessionId } : {}),
          });
        } else {
          missingMetadataRows += 1;
        }
      }
    }
  }

  // 6. Standard Spotify Extended Streaming History JSON files
  for (const f of byLowerName) {
    if (f.low.endsWith('.json')) {
      try {
        const parsed = JSON.parse(f.content) as unknown;
        if (!Array.isArray(parsed)) continue;
        filesLoaded.push(f.base);
        for (const row of parsed as Array<Record<string, unknown>>) {
          const tsMs = parseTimestampMs(typeof row.ts === 'string' ? row.ts : null);
          const msPlayed = typeof row.ms_played === 'number' ? row.ms_played : Number(row.ms_played ?? 0);
          if (tsMs === null || !Number.isFinite(msPlayed)) {
            skippedMalformedRows += 1;
            continue;
          }
          const trackUri = typeof row.spotify_track_uri === 'string' ? row.spotify_track_uri : null;
          const trackName =
            typeof row.master_metadata_track_name === 'string' ? row.master_metadata_track_name : null;
          const artistName =
            typeof row.master_metadata_album_artist_name === 'string'
              ? row.master_metadata_album_artist_name
              : null;
          const albumName =
            typeof row.master_metadata_album_album_name === 'string'
              ? row.master_metadata_album_album_name
              : undefined;
          const epUri = typeof row.spotify_episode_uri === 'string' ? row.spotify_episode_uri : null;
          const epName = typeof row.episode_name === 'string' ? row.episode_name : null;
          const showName = typeof row.episode_show_name === 'string' ? row.episode_show_name : null;

          if (trackUri && trackName && artistName) {
            musicRaw.push({
              timestampMs: tsMs,
              uri: trackUri,
              title: trackName,
              artist: artistName,
              ...(albumName ? { album: albumName } : {}),
              msPlayed: Math.max(0, msPlayed),
              shuffle: typeof row.shuffle === 'boolean' ? row.shuffle : null,
              skipped: typeof row.skipped === 'boolean' ? row.skipped : null,
              reasonStart: typeof row.reason_start === 'string' ? row.reason_start : null,
              reasonEnd: typeof row.reason_end === 'string' ? row.reason_end : null,
              source: 'archive',
            });
          } else if (showName && (epUri || epName)) {
            podcastRaw.push({
              timestampMs: tsMs,
              uri: epUri ?? `episode:${showName}:${epName ?? tsMs}`,
              episodeTitle: epName ?? 'Untitled Episode',
              showName,
              msPlayed: Math.max(0, msPlayed),
              reasonStart: typeof row.reason_start === 'string' ? row.reason_start : null,
              reasonEnd: typeof row.reason_end === 'string' ? row.reason_end : null,
              source: 'archive',
            });
          } else {
            missingMetadataRows += 1;
          }
        }
      } catch {
        skippedMalformedRows += 1;
      }
    }
  }

  // Deduplicate Archive / Observer overlaps: if an Observer play matches an Archive play
  // on the same URI within +-120 seconds, keep Archive as canonical and count the overlap.
  musicRaw.sort((a, b) => a.timestampMs - b.timestampMs);
  podcastRaw.sort((a, b) => a.timestampMs - b.timestampMs);

  let overlapDeduplicatedCount = 0;

  const dedup = <T extends { timestampMs: number; uri: string; source: 'archive' | 'observer' }>(
    rows: T[],
  ): T[] => {
    const archiveByUri = new Map<string, number[]>();
    for (const r of rows) {
      if (r.source === 'archive') {
        let arr = archiveByUri.get(r.uri);
        if (!arr) {
          arr = [];
          archiveByUri.set(r.uri, arr);
        }
        arr.push(r.timestampMs);
      }
    }
    const out: T[] = [];
    for (const r of rows) {
      if (r.source === 'observer') {
        const times = archiveByUri.get(r.uri);
        if (times && times.some((t) => Math.abs(t - r.timestampMs) <= 120_000)) {
          overlapDeduplicatedCount += 1;
          continue;
        }
      }
      out.push(r);
    }
    return out;
  };

  const music = dedup(musicRaw);
  const podcast = dedup(podcastRaw);

  let archiveMusicPlays = 0;
  let observerMusicPlays = 0;
  for (const m of music) {
    if (m.source === 'archive') archiveMusicPlays += 1;
    else observerMusicPlays += 1;
  }
  let archivePodcastPlays = 0;
  let observerPodcastPlays = 0;
  for (const p of podcast) {
    if (p.source === 'archive') archivePodcastPlays += 1;
    else observerPodcastPlays += 1;
  }

  return {
    music,
    podcast,
    filesLoaded,
    archiveMusicPlays,
    observerMusicPlays,
    archivePodcastPlays,
    observerPodcastPlays,
    overlapDeduplicatedCount,
    skippedMalformedRows,
    missingMetadataRows,
  };
}

// ---- Tehran Timezone Helpers (uses real IANA Asia/Tehran rules including historical DST) ----

// Iran permanently abolished DST in September 2022 (final fall-back on 2022-09-21T19:30:00Z).
const TEHRAN_POST_DST_CUTOFF_MS = Date.UTC(2022, 8, 22, 0, 0, 0);
const TEHRAN_FIXED_OFFSET_MS = 12_600_000; // UTC+03:30

const tehranFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Tehran',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  weekday: 'short',
  hour12: false,
});

export interface ITehranParts {
  year: number;
  month: number;
  monthKey: string;
  dayKey: string;
  hour: number;
  isWeekend: boolean; // Thu/Fri in Tehran or Sat/Sun? We use Iran weekend (Thu/Fri) OR global — let's label clearly!
}

export function getTehranParts(ms: number): ITehranParts {
  if (ms >= TEHRAN_POST_DST_CUTOFF_MS) {
    const shifted = new Date(ms + TEHRAN_FIXED_OFFSET_MS);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth() + 1;
    const day = shifted.getUTCDate();
    const hour = shifted.getUTCHours();
    const dow = shifted.getUTCDay();
    const mm = month < 10 ? `0${month}` : `${month}`;
    const dd = day < 10 ? `0${day}` : `${day}`;
    return {
      year,
      month,
      monthKey: `${year}-${mm}`,
      dayKey: `${year}-${mm}-${dd}`,
      hour,
      // Iran weekend is Thursday (4) & Friday (5)
      isWeekend: dow === 4 || dow === 5,
    };
  }

  const parts = tehranFormatter.formatToParts(new Date(ms));
  let year = 2026;
  let month = 1;
  let day = 1;
  let hour = 0;
  let weekday = 'Mon';
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'weekday') weekday = p.value;
  }
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return {
    year,
    month,
    monthKey: `${year}-${mm}`,
    dayKey: `${year}-${mm}-${dd}`,
    hour,
    // Iran weekend is Thursday & Friday
    isWeekend: weekday === 'Thu' || weekday === 'Fri',
  };
}

export function getTehranDayKey(ms: number): string {
  if (ms >= TEHRAN_POST_DST_CUTOFF_MS) {
    const shifted = new Date(ms + TEHRAN_FIXED_OFFSET_MS);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth() + 1;
    const day = shifted.getUTCDate();
    const mm = month < 10 ? `0${month}` : `${month}`;
    const dd = day < 10 ? `0${day}` : `${day}`;
    return `${year}-${mm}-${dd}`;
  }
  return getTehranParts(ms).dayKey;
}

// ---- Signal Classification (never confuses interruptions or missing data with dislike) ----

const INTERRUPTION_END = new Set([
  'logout',
  'remote',
  'unexpected-exit',
  'unexpected-exit-while-paused',
  'endplay',
  'unknown',
  '',
]);

function classifyPlay(ev: IRawMusicPlay): {
  kind: 'sustained' | 'explicit_skip' | 'shuffle_skip' | 'interruption';
  isIntentionalStart: boolean;
  isRepeatBack: boolean;
} {
  const start = (ev.reasonStart ?? '').toLowerCase();
  const end = (ev.reasonEnd ?? '').toLowerCase();
  const isIntentionalStart =
    (start === 'clickrow' || start === 'playbtn' || start === 'backbtn') && ev.shuffle !== true;
  const isRepeatBack = start === 'backbtn';
  const ratio = ev.durationMs && ev.durationMs > 0 ? ev.msPlayed / ev.durationMs : null;

  const isSustained =
    end === 'trackdone' ||
    ev.msPlayed >= 45_000 ||
    (ratio !== null && ratio >= 0.45 && ev.msPlayed >= 25_000);
  if (isSustained) {
    return { kind: 'sustained', isIntentionalStart, isRepeatBack };
  }

  const explicitSkipSignal = end === 'fwdbtn' || ev.skipped === true;
  if (
    !explicitSkipSignal ||
    INTERRUPTION_END.has(end) ||
    (ev.source === 'observer' && end !== 'fwdbtn' && ev.skipped !== true)
  ) {
    return { kind: 'interruption', isIntentionalStart, isRepeatBack };
  }

  if (ev.msPlayed < 30_000) {
    return {
      kind: ev.shuffle === true ? 'shuffle_skip' : 'explicit_skip',
      isIntentionalStart,
      isRepeatBack,
    };
  }
  return { kind: 'interruption', isIntentionalStart, isRepeatBack };
}

function round(v: number, digits = 2): number {
  const p = Math.pow(10, digits);
  return Math.round(v * p) / p;
}

function monthLabel(ym: string): string {
  const [y, m] = ym.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${names[(Number(m) - 1) % 12] ?? m} ${y}`;
}

function nextMonthKey(ym: string): string {
  const [yRaw, mRaw] = ym.split('-');
  let y = Number(yRaw);
  let m = Number(mRaw) + 1;
  if (m > 12) {
    m = 1;
    y += 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
}

const PERSIAN_SCRIPT_RE = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN_SCRIPT_RE = /[A-Za-z]/;

function detectScriptLanguage(text: string): 'persian' | 'english' | 'mixed' {
  const hasFa = PERSIAN_SCRIPT_RE.test(text);
  const hasEn = LATIN_SCRIPT_RE.test(text);
  if (hasFa && !hasEn) return 'persian';
  if (hasEn && !hasFa) return 'english';
  if (hasFa && hasEn) {
    const faChars = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
    const enChars = (text.match(/[A-Za-z]/g) ?? []).length;
    if (faChars > enChars * 1.4) return 'persian';
    if (enChars > faChars * 1.4) return 'english';
    return 'mixed';
  }
  return 'mixed';
}

// Verified prominent programs; writing system alone is not proof of audio language.
function podcastLanguage(show: string, title: string): 'persian' | 'english' | 'mixed' {
  if (/tabaghe\s*16|طبقه\s*[۱1]?[۶6]|channel\s*b|radiogeek|رادیوگیک|کارنکن|karnakon|بی.?پلاس|bplus/i.test(show)) return 'persian';
  if (/^syntax(?:\s|$)|^the changelog|^shoptalk show|^soft skills engineering|^latent space/i.test(show)) return 'english';
  return detectScriptLanguage(show + ' ' + title);
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'about', 'into', 'your', 'episode', 'ep',
  'part', 'podcast', 'show', 'with', 'how', 'why', 'what', 'when', 'who', 'are', 'you', 'our',
  'not', 'but', 'all', 'can', 'has', 'was', 'were', 'one', 'two', 'new', 'vol', 'season',
  'از', 'به', 'در', 'با', 'که', 'این', 'آن', 'برای', 'است', 'های', 'می', 'را', 'یک', 'قسمت',
  'اپیزود', 'پادکست', 'فصل', 'درباره', 'چرا', 'چگونه', 'های', 'شود', 'شده', 'بود', 'دارد',
]);

function extractTopicTokens(text: string): Array<{ term: string; script: 'persian' | 'latin' }> {
  const cleaned = text
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w));
  return cleaned.map((term) => ({
    term,
    script: PERSIAN_SCRIPT_RE.test(term) ? 'persian' : 'latin',
  }));
}

function jsDivergence(a: Map<string, number>, b: Map<string, number>): number {
  const keys = new Set([...a.keys(), ...b.keys()]);
  let d = 0;
  for (const k of keys) {
    const p = a.get(k) ?? 0;
    const q = b.get(k) ?? 0;
    const m = 0.5 * (p + q);
    if (p > 1e-9) d += 0.5 * p * Math.log2(p / m);
    if (q > 1e-9) d += 0.5 * q * Math.log2(q / m);
  }
  return d;
}

/**
 * Computes the complete, 100% programmatic "Amir Wrapped" story payload from parsed interactions.
 */
export function buildWrappedStory(
  parsed: IParsedDatasetResult,
  meta: {
    datasetMode: IDataIntegritySummary['datasetMode'];
    datasetLabel: string;
  },
): IWrappedStoryPayload {
  const music = [...parsed.music].sort((a, b) => a.timestampMs - b.timestampMs);
  const podcast = [...parsed.podcast].sort((a, b) => a.timestampMs - b.timestampMs);

  const allTimestamps: number[] = [];
  for (const m of music) allTimestamps.push(m.timestampMs);
  for (const p of podcast) allTimestamps.push(p.timestampMs);
  allTimestamps.sort((a, b) => a - b);

  const minMs = allTimestamps[0] ?? Date.now();
  const maxMs = allTimestamps[allTimestamps.length - 1] ?? Date.now();

  // Detect unrecorded coverage gaps (>= 21 consecutive days with zero recorded music or podcast events)
  const coverageGaps: ICoverageGap[] = [];
  for (let i = 1; i < allTimestamps.length; i += 1) {
    const diffDays = (allTimestamps[i]! - allTimestamps[i - 1]!) / 86_400_000;
    if (diffDays >= 21) {
      coverageGaps.push({
        startIso: new Date(allTimestamps[i - 1]!).toISOString().slice(0, 10),
        endIso: new Date(allTimestamps[i]!).toISOString().slice(0, 10),
        days: Math.round(diffDays),
        note: 'No recorded archive or Observer events during this window — treated as an unrecorded coverage gap, not inactivity.',
      });
    }
  }

  // ---- Pass 1: Aggregate global, monthly, hourly, artist, track, and shuffle statistics ----
  const activeDaysSet = new Set<string>();
  const uniqueArtistsSet = new Set<string>();
  const uniqueTracksSet = new Set<string>();

  let totalMusicMs = 0;
  let totalPodcastMs = 0;

  interface IMonthAccum {
    musicMs: number;
    podcastMs: number;
    plays: number;
    shuffleKnown: number;
    shuffleTrue: number;
    hasArchive: boolean;
    hasObserver: boolean;
    artistMs: Map<string, number>;
    trackCounts: Map<string, { title: string; artist: string; plays: number; ms: number }>;
  }
  const monthMap = new Map<string, IMonthAccum>();
  const getMonth = (mk: string): IMonthAccum => {
    let m = monthMap.get(mk);
    if (!m) {
      m = {
        musicMs: 0,
        podcastMs: 0,
        plays: 0,
        shuffleKnown: 0,
        shuffleTrue: 0,
        hasArchive: false,
        hasObserver: false,
        artistMs: new Map(),
        trackCounts: new Map(),
      };
      monthMap.set(mk, m);
    }
    return m;
  };

  interface IArtistStats {
    artist: string;
    totalMs: number;
    sustainedPlays: number;
    totalPlays: number;
    shuffleExposed: number;
    shuffleHeld: number;
    shuffleSkipped: number;
    intentionalPlays: number;
    firstMs: number;
    lastMs: number;
    lastSustainedMs: number;
    yearMs: Map<string, number>;
    monthMs: Map<string, number>;
    hourPlays: Float64Array;
    tracks: Map<string, { title: string; plays: number; ms: number }>;
  }
  const artistStats = new Map<string, IArtistStats>();
  const getArtist = (name: string, ts: number): IArtistStats => {
    let a = artistStats.get(name);
    if (!a) {
      a = {
        artist: name,
        totalMs: 0,
        sustainedPlays: 0,
        totalPlays: 0,
        shuffleExposed: 0,
        shuffleHeld: 0,
        shuffleSkipped: 0,
        intentionalPlays: 0,
        firstMs: ts,
        lastMs: ts,
        lastSustainedMs: 0,
        yearMs: new Map(),
        monthMs: new Map(),
        hourPlays: new Float64Array(24),
        tracks: new Map(),
      };
      artistStats.set(name, a);
    }
    return a;
  };

  interface ITrackStats {
    key: string;
    title: string;
    artist: string;
    sustainedPlays: number;
    totalPlays: number;
    totalMs: number;
    repeatBackCount: number;
    sustainedTimes: number[];
    monthCounts: Map<string, number>;
  }
  const trackStats = new Map<string, ITrackStats>();

  // Hourly Tehran clock bins
  const hourBins = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    musicMs: 0,
    podcastMs: 0,
    weekdayMusicMs: 0,
    weekendMusicMs: 0,
    musicPlays: 0,
    podcastPlays: 0,
    skipPlays: 0,
    classifiedPlays: 0,
    artistPlays: new Map<string, number>(),
    showMs: new Map<string, number>(),
  }));

  // Shuffle & rapid-switching counters
  let sustainedCount = 0;
  let explicitSkipCount = 0;
  let shuffleSkipCount = 0;
  let interruptedOrUncertainCount = 0;
  let shuffleExposedPlays = 0;
  let shuffleHeldPlays = 0;
  let nonShuffleKnownPlays = 0;
  let nonShuffleHeldPlays = 0;
  let intentionalKnownPlays = 0;
  let intentionalHeldPlays = 0;

  let curSkipStreak = 0;
  let prevAnyMusicTs = -Infinity;
  let rapidSwitchStreaks = 0;
  let longestSkipStreak = 0;
  let longestSkipStreakTs: number | null = null;

  // Sessionize music (30-min gap) for Taste Galaxy co-listening & marathon streak stats
  const sessions: Array<{ artists: string[]; orderedArtists: string[]; startMs: number }> = [];
  let curSessArtists = new Set<string>();
  let curSessOrdered: string[] = [];
  let curSessStart = 0;
  let prevMusicTs = -Infinity;

  const artistStreakSum = new Map<string, { totalRun: number; runs: number }>();
  const musicDayKeys: string[] = new Array(music.length);

  for (let i = 0; i < music.length; i += 1) {
    const ev = music[i]!;
    totalMusicMs += ev.msPlayed;
    uniqueArtistsSet.add(ev.artist);
    const trackKey = `${ev.title.toLowerCase().trim()}|||${ev.artist.toLowerCase().trim()}`;
    uniqueTracksSet.add(trackKey);

    const tp = getTehranParts(ev.timestampMs);
    musicDayKeys[i] = tp.dayKey;
    activeDaysSet.add(tp.dayKey);

    const mAcc = getMonth(tp.monthKey);
    mAcc.musicMs += ev.msPlayed;
    mAcc.plays += 1;
    if (ev.source === 'archive') mAcc.hasArchive = true;
    else mAcc.hasObserver = true;
    if (ev.shuffle !== null) {
      mAcc.shuffleKnown += 1;
      if (ev.shuffle) mAcc.shuffleTrue += 1;
    }
    mAcc.artistMs.set(ev.artist, (mAcc.artistMs.get(ev.artist) ?? 0) + ev.msPlayed);

    if (ev.timestampMs - prevAnyMusicTs > 30 * 60_000) {
      if (curSkipStreak >= 3) rapidSwitchStreaks += 1;
      curSkipStreak = 0;
    }
    prevAnyMusicTs = ev.timestampMs;
    const cls = classifyPlay(ev);
    const a = getArtist(ev.artist, ev.timestampMs);
    a.totalMs += ev.msPlayed;
    a.totalPlays += 1;
    a.firstMs = Math.min(a.firstMs, ev.timestampMs);
    a.lastMs = Math.max(a.lastMs, ev.timestampMs);
    const yrKey = String(tp.year);
    a.yearMs.set(yrKey, (a.yearMs.get(yrKey) ?? 0) + ev.msPlayed);
    a.monthMs.set(tp.monthKey, (a.monthMs.get(tp.monthKey) ?? 0) + ev.msPlayed);

    let tsRec = trackStats.get(trackKey);
    if (!tsRec) {
      tsRec = {
        key: trackKey,
        title: ev.title,
        artist: ev.artist,
        sustainedPlays: 0,
        totalPlays: 0,
        totalMs: 0,
        repeatBackCount: 0,
        sustainedTimes: [],
        monthCounts: new Map(),
      };
      trackStats.set(trackKey, tsRec);
    }
    tsRec.totalPlays += 1;
    tsRec.totalMs += ev.msPlayed;
    if (cls.isRepeatBack) tsRec.repeatBackCount += 1;

    const hb = hourBins[tp.hour]!;
    hb.musicMs += ev.msPlayed;
    hb.musicPlays += 1;
    if (tp.isWeekend) hb.weekendMusicMs += ev.msPlayed;
    else hb.weekdayMusicMs += ev.msPlayed;

    if (cls.kind === 'sustained') {
      sustainedCount += 1;
      a.sustainedPlays += 1;
      a.lastSustainedMs = Math.max(a.lastSustainedMs, ev.timestampMs);
      a.hourPlays[tp.hour] = a.hourPlays[tp.hour]! + 1;
      hb.classifiedPlays += 1;
      hb.artistPlays.set(ev.artist, (hb.artistPlays.get(ev.artist) ?? 0) + 1);

      const mt = mAcc.trackCounts.get(trackKey) ?? { title: ev.title, artist: ev.artist, plays: 0, ms: 0 };
      mt.plays += 1;
      mt.ms += ev.msPlayed;
      mAcc.trackCounts.set(trackKey, mt);

      const at = a.tracks.get(trackKey) ?? { title: ev.title, plays: 0, ms: 0 };
      at.plays += 1;
      at.ms += ev.msPlayed;
      a.tracks.set(trackKey, at);

      tsRec.sustainedPlays += 1;
      tsRec.sustainedTimes.push(ev.timestampMs);
      tsRec.monthCounts.set(tp.monthKey, (tsRec.monthCounts.get(tp.monthKey) ?? 0) + 1);

      if (ev.shuffle === true) {
        shuffleExposedPlays += 1;
        shuffleHeldPlays += 1;
        a.shuffleExposed += 1;
        a.shuffleHeld += 1;
      } else if (ev.shuffle === false) {
        nonShuffleKnownPlays += 1;
        nonShuffleHeldPlays += 1;
      }
      if (cls.isIntentionalStart) {
        intentionalKnownPlays += 1;
        intentionalHeldPlays += 1;
        a.intentionalPlays += 1;
      }

      if (curSkipStreak >= 3) rapidSwitchStreaks += 1;
      curSkipStreak = 0;

      // Session tracking for Galaxy co-listening & back-to-back runs
      if (ev.timestampMs - prevMusicTs > 30 * 60_000) {
        if (curSessArtists.size > 0) {
          sessions.push({
            artists: [...curSessArtists],
            orderedArtists: curSessOrdered,
            startMs: curSessStart,
          });
        }
        curSessArtists = new Set();
        curSessOrdered = [];
        curSessStart = ev.timestampMs;
      }
      curSessArtists.add(ev.artist);
      curSessOrdered.push(ev.artist);
      prevMusicTs = ev.timestampMs;
    } else if (cls.kind === 'explicit_skip' || cls.kind === 'shuffle_skip') {
      hb.classifiedPlays += 1;
      hb.skipPlays += 1;
      if (cls.kind === 'shuffle_skip') {
        shuffleSkipCount += 1;
        shuffleExposedPlays += 1;
        a.shuffleExposed += 1;
        a.shuffleSkipped += 1;
      } else {
        explicitSkipCount += 1;
        if (ev.shuffle === false) nonShuffleKnownPlays += 1;
        if (cls.isIntentionalStart) intentionalKnownPlays += 1;
      }
      curSkipStreak += 1;
      if (curSkipStreak > longestSkipStreak) {
        longestSkipStreak = curSkipStreak;
        longestSkipStreakTs = ev.timestampMs;
      }
    } else {
      interruptedOrUncertainCount += 1;
      if (curSkipStreak >= 3) rapidSwitchStreaks += 1;
      curSkipStreak = 0;
    }
  }
  if (curSkipStreak >= 3) rapidSwitchStreaks += 1;
  if (curSessArtists.size > 0) {
    sessions.push({
      artists: [...curSessArtists],
      orderedArtists: curSessOrdered,
      startMs: curSessStart,
    });
  }

  // Compute average consecutive run length per artist within sessions
  for (const s of sessions) {
    let i = 0;
    while (i < s.orderedArtists.length) {
      const art = s.orderedArtists[i]!;
      let run = 1;
      while (i + run < s.orderedArtists.length && s.orderedArtists[i + run] === art) run += 1;
      const rec = artistStreakSum.get(art) ?? { totalRun: 0, runs: 0 };
      rec.totalRun += run;
      rec.runs += 1;
      artistStreakSum.set(art, rec);
      i += run;
    }
  }

  // ---- Pass 2: Podcast Aggregation ----
  const uniqueShowsSet = new Set<string>();
  const uniqueEpisodesSet = new Set<string>();

  interface IEpAccum {
    uri: string;
    episodeTitle: string;
    showName: string;
    totalMs: number;
    durationMs: number | null;
    sessionTimestamps: number[];
    lastEventMs: number;
  }
  const epMap = new Map<string, IEpAccum>();

  interface IShowAccum {
    showName: string;
    totalMs: number;
    plays: number;
    episodes: Set<string>;
    years: Set<string>;
    languageHours: Record<'persian' | 'english' | 'mixed', number>;
    languagePlays: Record<'persian' | 'english' | 'mixed', number>;
  }
  const showMap = new Map<string, IShowAccum>();
  const podYearLang = new Map<string, { faMs: number; enMs: number; mixedMs: number; plays: number }>();

  const podMidMs = podcast.length > 0 ? podcast[Math.floor(podcast.length / 2)]!.timestampMs : maxMs;
  const earlyTopicCounts = new Map<string, { count: number; script: 'persian' | 'latin' }>();
  const recentTopicCounts = new Map<string, { count: number; script: 'persian' | 'latin' }>();
  const podcastDayKeys: string[] = new Array(podcast.length);

  for (let i = 0; i < podcast.length; i += 1) {
    const ev = podcast[i]!;
    totalPodcastMs += ev.msPlayed;
    uniqueShowsSet.add(ev.showName);
    const epKey = ev.uri || `${ev.showName}::${ev.episodeTitle}`;
    uniqueEpisodesSet.add(epKey);

    const tp = getTehranParts(ev.timestampMs);
    podcastDayKeys[i] = tp.dayKey;
    activeDaysSet.add(tp.dayKey);

    const mAcc = getMonth(tp.monthKey);
    mAcc.podcastMs += ev.msPlayed;
    if (ev.source === 'archive') mAcc.hasArchive = true;
    else mAcc.hasObserver = true;

    const hb = hourBins[tp.hour]!;
    hb.podcastMs += ev.msPlayed;
    hb.podcastPlays += 1;
    hb.showMs.set(ev.showName, (hb.showMs.get(ev.showName) ?? 0) + ev.msPlayed);

    const lang = podcastLanguage(ev.showName, ev.episodeTitle);
    let sh = showMap.get(ev.showName);
    if (!sh) {
      sh = {
        showName: ev.showName,
        totalMs: 0,
        plays: 0,
        episodes: new Set(),
        years: new Set(),
        languageHours: { persian: 0, english: 0, mixed: 0 },
        languagePlays: { persian: 0, english: 0, mixed: 0 },
      };
      showMap.set(ev.showName, sh);
    }
    sh.totalMs += ev.msPlayed;
    sh.plays += 1;
    sh.languageHours[lang] += ev.msPlayed;
    sh.languagePlays[lang] += 1;
    sh.episodes.add(epKey);
    sh.years.add(String(tp.year));

    const yl = podYearLang.get(String(tp.year)) ?? { faMs: 0, enMs: 0, mixedMs: 0, plays: 0 };
    if (lang === 'persian') yl.faMs += ev.msPlayed;
    else if (lang === 'english') yl.enMs += ev.msPlayed;
    else yl.mixedMs += ev.msPlayed;
    yl.plays += 1;
    podYearLang.set(String(tp.year), yl);

    let ep = epMap.get(epKey);
    if (!ep) {
      ep = {
        uri: epKey,
        episodeTitle: ev.episodeTitle,
        showName: ev.showName,
        totalMs: 0,
        durationMs: ev.durationMs ?? null,
        sessionTimestamps: [],
        lastEventMs: -Infinity,
      };
      epMap.set(epKey, ep);
    }
    ep.totalMs += ev.msPlayed;
    if (!ep.durationMs && ev.durationMs) ep.durationMs = ev.durationMs;
    if (
      ep.sessionTimestamps.length === 0 ||
      ev.timestampMs - ep.lastEventMs > 45 * 60_000
    ) {
      ep.sessionTimestamps.push(ev.timestampMs);
    }
    ep.lastEventMs = ev.timestampMs;

    // Topic tokens from meaningful listens (>= 2 min)
    if (ev.msPlayed >= 120_000) {
      const targetMap = ev.timestampMs <= podMidMs ? earlyTopicCounts : recentTopicCounts;
      const seenToks = new Set<string>();
      for (const tok of extractTopicTokens(ev.episodeTitle)) {
        if (seenToks.has(tok.term)) continue;
        seenToks.add(tok.term);
        const prev = targetMap.get(tok.term);
        if (prev) prev.count += 1;
        else targetMap.set(tok.term, { count: 1, script: tok.script });
      }
    }
  }

  // ---- Chapter 1: Monthly Timeline & Programmatic Era Detection ----
  const startMonthKey = getTehranParts(minMs).monthKey;
  const endMonthKey = getTehranParts(maxMs).monthKey;
  const monthlyTimeline: IMonthlyTimelinePoint[] = [];

  let cursorMonth = startMonthKey;
  let guard = 0;
  while (cursorMonth <= endMonthKey && guard < 180) {
    guard += 1;
    const m = monthMap.get(cursorMonth);
    if (!m || (m.musicMs === 0 && m.podcastMs === 0)) {
      monthlyTimeline.push({
        monthKey: cursorMonth,
        label: monthLabel(cursorMonth),
        musicHours: 0,
        podcastHours: 0,
        playCount: 0,
        uniqueArtists: 0,
        top3Share: 0,
        shuffleShare: 0,
        sourceMix: 'gap',
        isCoverageGap: true,
        topArtists: [],
      });
    } else {
      const sortedArt = [...m.artistMs.entries()].sort((a, b) => b[1] - a[1]);
      const denom = Math.max(1, m.musicMs);
      const top3Ms = sortedArt.slice(0, 3).reduce((s, x) => s + x[1], 0);
      monthlyTimeline.push({
        monthKey: cursorMonth,
        label: monthLabel(cursorMonth),
        musicHours: round(m.musicMs / 3_600_000, 2),
        podcastHours: round(m.podcastMs / 3_600_000, 2),
        playCount: m.plays,
        uniqueArtists: m.artistMs.size,
        top3Share: round(top3Ms / denom, 3),
        shuffleShare: m.shuffleKnown > 0 ? round(m.shuffleTrue / m.shuffleKnown, 3) : 0,
        sourceMix:
          m.hasArchive && m.hasObserver ? 'mixed' : m.hasObserver ? 'observer' : 'archive',
        isCoverageGap: false,
        topArtists: sortedArt.slice(0, 8).map(([artist, ms]) => ({
          artist,
          hours: round(ms / 3_600_000, 2),
          share: round(ms / denom, 3),
        })),
      });
    }
    cursorMonth = nextMonthKey(cursorMonth);
  }

  // Top 8 artists overall for the era streamgraph river
  const topRiverArtists = [...artistStats.values()]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 8)
    .map((a) => a.artist);

  // Programmatic era segmentation using sliding-window JSD shift detection across active months
  const activeMonths = monthlyTimeline.filter((m) => !m.isCoverageGap && m.musicHours > 0.1);
  const eraCutIndices: number[] = [0];
  const minEraMonths = Math.max(3, Math.floor(activeMonths.length / 6));

  if (activeMonths.length >= 6) {
    const windowDist = (from: number, to: number): Map<string, number> => {
      const dist = new Map<string, number>();
      let tot = 0;
      for (let i = from; i < to; i += 1) {
        const mAcc = monthMap.get(activeMonths[i]!.monthKey);
        if (!mAcc) continue;
        for (const [art, ms] of mAcc.artistMs) {
          dist.set(art, (dist.get(art) ?? 0) + ms);
          tot += ms;
        }
      }
      if (tot > 0) for (const [k, v] of dist) dist.set(k, v / tot);
      return dist;
    };

    const shifts: Array<{ idx: number; jsd: number }> = [];
    for (let i = minEraMonths; i <= activeMonths.length - minEraMonths; i += 1) {
      const left = windowDist(Math.max(0, i - minEraMonths), i);
      const right = windowDist(i, Math.min(activeMonths.length, i + minEraMonths));
      shifts.push({ idx: i, jsd: jsDivergence(left, right) });
    }
    shifts.sort((a, b) => b.jsd - a.jsd);
    const desiredEras = activeMonths.length >= 24 ? 5 : activeMonths.length >= 12 ? 4 : 3;
    for (const s of shifts) {
      if (eraCutIndices.length >= desiredEras) break;
      if (eraCutIndices.every((c) => Math.abs(c - s.idx) >= minEraMonths)) {
        eraCutIndices.push(s.idx);
      }
    }
    eraCutIndices.sort((a, b) => a - b);
  }

  const detectedEras: IMusicalEra[] = [];
  for (let e = 0; e < eraCutIndices.length; e += 1) {
    const startIdx = eraCutIndices[e]!;
    const endIdx = e + 1 < eraCutIndices.length ? eraCutIndices[e + 1]! : activeMonths.length;
    const slice = activeMonths.slice(startIdx, endIdx);
    if (slice.length === 0) continue;

    const eraArtistMs = new Map<string, number>();
    const eraTracks = new Map<string, { title: string; artist: string; plays: number; ms: number }>();
    let eraMs = 0;
    let eraPlays = 0;
    let shufKnown = 0;
    let shufTrue = 0;

    for (const mp of slice) {
      const mAcc = monthMap.get(mp.monthKey)!;
      eraMs += mAcc.musicMs;
      eraPlays += mAcc.plays;
      shufKnown += mAcc.shuffleKnown;
      shufTrue += mAcc.shuffleTrue;
      for (const [art, ms] of mAcc.artistMs) {
        eraArtistMs.set(art, (eraArtistMs.get(art) ?? 0) + ms);
      }
      for (const [tk, tv] of mAcc.trackCounts) {
        const prev = eraTracks.get(tk);
        if (prev) {
          prev.plays += tv.plays;
          prev.ms += tv.ms;
        } else {
          eraTracks.set(tk, { ...tv });
        }
      }
    }

    const domArtists = [...eraArtistMs.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([artist, ms]) => ({
        artist,
        hours: round(ms / 3_600_000, 1),
        share: round(ms / Math.max(1, eraMs), 3),
      }));
    const top3Share = domArtists.slice(0, 3).reduce((s, a) => s + a.share, 0);
    const sigTracks = [...eraTracks.values()]
      .sort((a, b) => b.plays - a.plays || b.ms - a.ms)
      .slice(0, 4)
      .map((t) => ({
        title: t.title,
        artist: t.artist,
        plays: t.plays,
        hours: round(t.ms / 3_600_000, 1),
      }));

    const lead = domArtists[0]?.artist ?? 'Diverse Rotation';
    const second = domArtists[1]?.artist;
    const shufRate = shufKnown > 0 ? shufTrue / shufKnown : 0;
    const title = second ? `${lead} & ${second}` : lead;

    detectedEras.push({
      id: `era_${e + 1}`,
      index: e + 1,
      title,
      startMonth: slice[0]!.monthKey,
      endMonth: slice[slice.length - 1]!.monthKey,
      monthCount: slice.length,
      totalHours: round(eraMs / 3_600_000, 1),
      playCount: eraPlays,
      uniqueArtists: eraArtistMs.size,
      concentrationTop3: round(top3Share, 3),
      shuffleRate: round(shufRate, 3),
      dominantArtists: domArtists,
      signatureTracks: sigTracks,
      observation: `${round(eraMs / 3_600_000, 1)}h across ${eraArtistMs.size} artists (${Math.round(top3Share * 100)}% concentrated in top 3: ${domArtists.slice(0, 3).map((a) => a.artist).join(', ')}).`,
      interpretation:
        top3Share >= 0.42
          ? 'High-focus rotation anchored tightly around a small core of repeat artists.'
          : shufRate >= 0.55
            ? 'Broad, high-shuffle period spreading listening time across a wider artist catalog.'
            : 'Balanced rotational window mixing core favorites with steady catalog exploration.',
    });
  }

  // ---- Chapter 2: Taste Galaxy (Co-Listening Network + Deterministic Label Propagation Clusters) ----
  const topGalaxyArtists = [...artistStats.values()]
    .filter((a) => a.sustainedPlays >= 3)
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 48);
  const galaxySet = new Set(topGalaxyArtists.map((a) => a.artist));

  const artistSessionCount = new Map<string, number>();
  const pairCoSessions = new Map<string, number>();
  let totalValidSessions = 0;

  for (const s of sessions) {
    const filtered = s.artists.filter((a) => galaxySet.has(a));
    if (filtered.length < 2) continue;
    totalValidSessions += 1;
    for (const a of filtered) {
      artistSessionCount.set(a, (artistSessionCount.get(a) ?? 0) + 1);
    }
    for (let i = 0; i < filtered.length; i += 1) {
      for (let j = i + 1; j < filtered.length; j += 1) {
        const a = filtered[i]!;
        const b = filtered[j]!;
        const key = a < b ? `${a}|||${b}` : `${b}|||${a}`;
        pairCoSessions.set(key, (pairCoSessions.get(key) ?? 0) + 1);
      }
    }
  }

  const edges: IGalaxyEdge[] = [];
  const adj = new Map<string, Array<{ neighbor: string; coSessions: number; pmi: number; weight: number }>>();
  for (const [pairKey, co] of pairCoSessions) {
    if (co < 2) continue;
    const [a, b] = pairKey.split('|||') as [string, string];
    const ca = artistSessionCount.get(a) ?? 1;
    const cb = artistSessionCount.get(b) ?? 1;
    const pmi = Math.log((co * Math.max(1, totalValidSessions)) / (ca * cb));
    if (pmi <= 0.1) continue;
    const weight = round(Math.min(1, (pmi / 3.5) * Math.min(1, Math.log1p(co) / Math.log1p(12))), 3);
    edges.push({ source: a, target: b, coSessions: co, pmi: round(pmi, 2), weight });
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a)!.push({ neighbor: b, coSessions: co, pmi: round(pmi, 2), weight });
    adj.get(b)!.push({ neighbor: a, coSessions: co, pmi: round(pmi, 2), weight });
  }
  edges.sort((a, b) => b.weight - a.weight || b.coSessions - a.coSessions);
  const keptEdges = edges.slice(0, 140);

  // Deterministic weighted label propagation into 4..6 taste clusters
  const labels = new Map<string, number>();
  topGalaxyArtists.forEach((a, idx) => labels.set(a.artist, idx));
  for (let iter = 0; iter < 12; iter += 1) {
    for (const a of topGalaxyArtists) {
      const nbrs = adj.get(a.artist);
      if (!nbrs || nbrs.length === 0) continue;
      const scores = new Map<number, number>();
      for (const n of nbrs) {
        const lbl = labels.get(n.neighbor)!;
        scores.set(lbl, (scores.get(lbl) ?? 0) + n.weight);
      }
      let bestLbl = labels.get(a.artist)!;
      let bestScore = -1;
      for (const [lbl, sc] of scores) {
        if (sc > bestScore || (sc === bestScore && lbl < bestLbl)) {
          bestScore = sc;
          bestLbl = lbl;
        }
      }
      labels.set(a.artist, bestLbl);
    }
  }

  // Group into compact cluster IDs ordered by total hours (merge tiny 1-node clusters into nearest or "Independent")
  const rawClusterMembers = new Map<number, IArtistStats[]>();
  for (const a of topGalaxyArtists) {
    const lbl = labels.get(a.artist)!;
    const list = rawClusterMembers.get(lbl) ?? [];
    list.push(a);
    rawClusterMembers.set(lbl, list);
  }
  const sortedClusterLists = [...rawClusterMembers.values()].sort(
    (a, b) =>
      b.reduce((s, x) => s + x.totalMs, 0) - a.reduce((s, x) => s + x.totalMs, 0),
  );
  const maxClusters = 6;
  const finalClusterLists = sortedClusterLists.slice(0, maxClusters);
  if (sortedClusterLists.length > maxClusters) {
    const overflow = sortedClusterLists.slice(maxClusters).flat();
    finalClusterLists[finalClusterLists.length - 1]!.push(...overflow);
  }

  const artistToCluster = new Map<string, number>();
  const totalGalaxyMs = topGalaxyArtists.reduce((s, a) => s + a.totalMs, 0);
  const clusters: IGalaxyCluster[] = finalClusterLists.map((members, cid) => {
    members.sort((a, b) => b.totalMs - a.totalMs);
    for (const m of members) artistToCluster.set(m.artist, cid);
    const anchors = members.slice(0, 3).map((m) => m.artist);
    const cMs = members.reduce((s, m) => s + m.totalMs, 0);
    return {
      id: cid,
      label: anchors.slice(0, 2).join(' · '),
      anchorArtists: anchors,
      artistCount: members.length,
      totalHours: round(cMs / 3_600_000, 1),
      shareOfHours: round(cMs / Math.max(1, totalGalaxyMs), 3),
    };
  });

  const nodes: IGalaxyNode[] = topGalaxyArtists.map((a) => {
    const cid = artistToCluster.get(a.artist) ?? 0;
    const nbrs = (adj.get(a.artist) ?? []).sort((x, y) => y.weight - x.weight);
    // Bridge score = share of edge weight connecting to DIFFERENT clusters
    let totalW = 0;
    let crossW = 0;
    for (const n of nbrs) {
      totalW += n.weight;
      if (artistToCluster.get(n.neighbor) !== cid) crossW += n.weight;
    }
    const bridgeScore = totalW > 0 ? round(crossW / totalW, 3) : 0;

    let peakYear = '';
    let peakYearMs = -1;
    for (const [yr, ms] of a.yearMs) {
      if (ms > peakYearMs) {
        peakYearMs = ms;
        peakYear = yr;
      }
    }
    let peakHour = 0;
    let peakHourCnt = -1;
    for (let h = 0; h < 24; h += 1) {
      if (a.hourPlays[h]! > peakHourCnt) {
        peakHourCnt = a.hourPlays[h]!;
        peakHour = h;
      }
    }

    return {
      id: a.artist,
      artist: a.artist,
      clusterId: cid,
      clusterLabel: clusters[cid]?.label ?? 'Cluster',
      hours: round(a.totalMs / 3_600_000, 1),
      sustainedPlays: a.sustainedPlays,
      bridgeScore,
      peakYear,
      peakHourTehran: peakHour,
      topTracks: [...a.tracks.values()]
        .sort((x, y) => y.plays - x.plays)
        .slice(0, 5)
        .map((t) => ({ title: t.title, plays: t.plays, hours: round(t.ms / 3_600_000, 1) })),
      topNeighbors: nbrs.slice(0, 5).map((n) => ({
        artist: n.neighbor,
        coSessions: n.coSessions,
        pmi: n.pmi,
      })),
    };
  });

  // ---- Chapter 3: My Listening Clock (24h Asia/Tehran) ----
  const totalHourMusicPlays = hourBins.reduce((s, h) => s + h.musicPlays, 0);
  const hourlyBins: IHourlyClockBin[] = hourBins.map((hb) => {
    const globalShare = hb.musicPlays / Math.max(1, totalHourMusicPlays);
    const artistLifts: Array<{ artist: string; lift: number; plays: number }> = [];
    for (const [art, cnt] of hb.artistPlays) {
      if (cnt < 3) continue;
      const st = artistStats.get(art);
      if (!st || st.sustainedPlays < 10) continue;
      const artShare = cnt / st.sustainedPlays;
      const lift = artShare / Math.max(0.01, globalShare);
      artistLifts.push({ artist: art, lift: round(lift, 2), plays: cnt });
    }
    artistLifts.sort((a, b) => b.lift * Math.log1p(b.plays) - a.lift * Math.log1p(a.plays));

    const topShows = [...hb.showMs.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([show, ms]) => ({ show, hours: round(ms / 3_600_000, 2) }));

    return {
      hour: hb.hour,
      label: `${String(hb.hour).padStart(2, '0')}:00`,
      musicHours: round(hb.musicMs / 3_600_000, 2),
      podcastHours: round(hb.podcastMs / 3_600_000, 2),
      weekdayMusicHours: round(hb.weekdayMusicMs / 3_600_000, 2),
      weekendMusicHours: round(hb.weekendMusicMs / 3_600_000, 2),
      musicPlays: hb.musicPlays,
      podcastPlays: hb.podcastPlays,
      skipRate: hb.classifiedPlays > 0 ? round(hb.skipPlays / hb.classifiedPlays, 3) : 0,
      topArtists: artistLifts.slice(0, 4),
      topShows,
    };
  });

  const peakMusicHour = [...hourlyBins].sort((a, b) => b.musicHours - a.musicHours)[0]?.hour ?? 21;
  const peakPodcastHour =
    [...hourlyBins].sort((a, b) => b.podcastHours - a.podcastHours)[0]?.hour ?? 18;
  const nightMs = [22, 23, 0, 1, 2, 3].reduce((s, h) => s + hourBins[h]!.musicMs, 0);
  const dayMs = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17].reduce((s, h) => s + hourBins[h]!.musicMs, 0);

  // ---- Chapter 4: The Shuffle Paradox ----
  const minShuffleExp = Math.max(8, Math.min(20, Math.floor(shuffleExposedPlays / 120)));
  const scatterPoints: IShuffleArtistPoint[] = [...artistStats.values()]
    .filter((a) => a.shuffleExposed >= minShuffleExp)
    .map((a) => ({
      artist: a.artist,
      shuffleExposedPlays: a.shuffleExposed,
      shuffleHoldRate: round(a.shuffleHeld / Math.max(1, a.shuffleExposed), 3),
      shuffleSkipRate: round(a.shuffleSkipped / Math.max(1, a.shuffleExposed), 3),
      intentionalPlays: a.intentionalPlays,
      totalSustainedPlays: a.sustainedPlays,
      avgListenedSec: round(a.totalMs / Math.max(1, a.totalPlays) / 1000, 1),
    }))
    .sort((a, b) => b.shuffleExposedPlays - a.shuffleExposedPlays)
    .slice(0, 60);

  const topSkipStoppers = [...scatterPoints]
    .sort((a, b) => b.shuffleHoldRate - a.shuffleHoldRate || b.shuffleExposedPlays - a.shuffleExposedPlays)
    .slice(0, 8);
  const mostSkippedInShuffle = [...scatterPoints]
    .sort((a, b) => b.shuffleSkipRate - a.shuffleSkipRate || b.shuffleExposedPlays - a.shuffleExposedPlays)
    .slice(0, 8);

  const shuffleParadox: IShuffleParadoxSummary = {
    totalClassifiedMusic: sustainedCount + explicitSkipCount + shuffleSkipCount,
    sustainedCount,
    explicitSkipCount,
    shuffleSkipCount,
    interruptedOrUncertainCount,
    shuffleExposedPlays,
    shuffleHoldRate: round(shuffleHeldPlays / Math.max(1, shuffleExposedPlays), 3),
    nonShuffleHoldRate: round(nonShuffleHeldPlays / Math.max(1, nonShuffleKnownPlays), 3),
    intentionalHoldRate: round(intentionalHeldPlays / Math.max(1, intentionalKnownPlays), 3),
    rapidSwitchStreaks,
    longestSkipStreak,
    longestSkipStreakDateIso: longestSkipStreakTs
      ? new Date(longestSkipStreakTs).toISOString().slice(0, 10)
      : null,
    topSkipStoppers,
    mostSkippedInShuffle,
    scatterPoints,
    evidenceNote:
      'Only plays with explicit skip evidence (fwdbtn or skipped=true under 30s) are counted as skips. Interrupted sessions (logout, remote switch, endplay, or uncertain Observer cutoffs) are excluded so interruptions are never confused with dislike.',
  };

  // ---- Chapter 5: Forgotten Favorites & Rediscoveries ----
  const dormantThresholdDays = 120;
  const forgottenTracks: IForgottenTrackItem[] = [];
  const rediscoveries: IRediscoveryItem[] = [];

  const timelineSpan = Math.max(1, maxMs - minMs);

  for (const t of trackStats.values()) {
    if (t.sustainedPlays < 6) continue;
    const times = t.sustainedTimes;
    const lastMs = times[times.length - 1]!;
    const daysDormant = Math.round((maxMs - lastMs) / 86_400_000);

    let peakMonth = '';
    let peakMonthCnt = -1;
    for (const [mk, cnt] of t.monthCounts) {
      if (cnt > peakMonthCnt) {
        peakMonthCnt = cnt;
        peakMonth = mk;
      }
    }

    if (daysDormant >= dormantThresholdDays) {
      const overlapsGap = coverageGaps.some((g) => Date.parse(g.endIso) + 86_400_000 > lastMs);
      forgottenTracks.push({
        title: t.title,
        artist: t.artist,
        sustainedPlays: t.sustainedPlays,
        totalHours: round(t.totalMs / 3_600_000, 1),
        peakPeriod: peakMonth ? monthLabel(peakMonth) : '',
        lastPlayedIso: new Date(lastMs).toISOString().slice(0, 10),
        daysDormant,
        overlapsCoverageGap: overlapsGap,
      });
    }

    // Detect largest gap followed by >= 2 sustained plays (true rediscovery)
    let bestGapDays = 0;
    let bestGapIdx = -1;
    for (let i = 1; i < times.length; i += 1) {
      const gapDays = Math.round((times[i]! - times[i - 1]!) / 86_400_000);
      const before = i;
      const after = times.length - i;
      if (gapDays >= 90 && before >= 3 && after >= 2 && gapDays > bestGapDays) {
        bestGapDays = gapDays;
        bestGapIdx = i;
      }
    }
    if (bestGapIdx > 0) {
      const sparkline = Array.from({ length: 12 }, () => 0);
      for (const ts of times) {
        const b = Math.min(11, Math.floor(((ts - minMs) / timelineSpan) * 12));
        sparkline[b] = sparkline[b]! + 1;
      }
      rediscoveries.push({
        title: t.title,
        artist: t.artist,
        gapDays: bestGapDays,
        beforePlays: bestGapIdx,
        afterPlays: times.length - bestGapIdx,
        dormantFromIso: new Date(times[bestGapIdx - 1]!).toISOString().slice(0, 10),
        returnedIso: new Date(times[bestGapIdx]!).toISOString().slice(0, 10),
        overlapsCoverageGap: coverageGaps.some(g => Date.parse(g.endIso) + 86_400_000 > times[bestGapIdx - 1]! && Date.parse(g.startIso) < times[bestGapIdx]!),
        sparkline,
      });
    }
  }

  forgottenTracks.sort((a, b) => b.sustainedPlays - a.sustainedPlays || b.daysDormant - a.daysDormant);
  rediscoveries.sort((a, b) => b.gapDays * Math.log1p(b.afterPlays) - a.gapDays * Math.log1p(a.afterPlays));

  const forgottenArtists: IForgottenArtistItem[] = [];
  for (const a of artistStats.values()) {
    if (a.sustainedPlays < 15 || a.lastSustainedMs <= 0) continue;
    const daysDormant = Math.round((maxMs - a.lastSustainedMs) / 86_400_000);
    if (daysDormant < dormantThresholdDays) continue;
    let peakMonth = '';
    let peakMs = -1;
    for (const [mk, ms] of a.monthMs) {
      if (ms > peakMs) {
        peakMs = ms;
        peakMonth = mk;
      }
    }
    const sigTrack = [...a.tracks.values()].sort((x, y) => y.plays - x.plays)[0]?.title ?? '';
    forgottenArtists.push({
      artist: a.artist,
      sustainedPlays: a.sustainedPlays,
      totalHours: round(a.totalMs / 3_600_000, 1),
      peakPeriod: peakMonth ? monthLabel(peakMonth) : '',
      lastPlayedIso: new Date(a.lastSustainedMs).toISOString().slice(0, 10),
      daysDormant,
      signatureTrack: sigTrack,
      overlapsCoverageGap: coverageGaps.some(g => Date.parse(g.endIso) + 86_400_000 > a.lastSustainedMs),
    });
  }
  forgottenArtists.sort((a, b) => b.totalHours - a.totalHours);

  // ---- Chapter 6: Podcast Personality ----
  let persianMs = 0;
  let englishMs = 0;
  let mixedMs = 0;
  let persianPlays = 0;
  let englishPlays = 0;

  let multiSessionEpCount = 0;
  let longestMultiEp: IPodcastPersonalitySummary['longestMultiSessionEpisode'] = null;

  const showEpStats = new Map<
    string,
    { multiEps: number; totalEps: number; completedEps: number; knownDurEps: number }
  >();

  for (const ep of epMap.values()) {
    const sessCnt = ep.sessionTimestamps.length;
    const isMulti = sessCnt >= 2;
    if (isMulti) {
      multiSessionEpCount += 1;
      if (
        !longestMultiEp ||
        sessCnt > longestMultiEp.sessionCount ||
        (sessCnt === longestMultiEp.sessionCount && ep.totalMs / 60_000 > longestMultiEp.totalMinutes)
      ) {
        longestMultiEp = {
          episodeTitle: ep.episodeTitle,
          showName: ep.showName,
          sessionCount: sessCnt,
          totalMinutes: Math.round(ep.totalMs / 60_000),
        };
      }
    }
    const st = showEpStats.get(ep.showName) ?? {
      multiEps: 0,
      totalEps: 0,
      completedEps: 0,
      knownDurEps: 0,
    };
    st.totalEps += 1;
    if (isMulti) st.multiEps += 1;
    if (ep.durationMs && ep.durationMs > 0) {
      st.knownDurEps += 1;
      if (ep.totalMs >= ep.durationMs * 0.8) st.completedEps += 1;
    }
    showEpStats.set(ep.showName, st);
  }

  const topShows: IPodcastShowStat[] = [...showMap.values()]
    .map((sh) => {
      persianMs += sh.languageHours.persian;
      englishMs += sh.languageHours.english;
      mixedMs += sh.languageHours.mixed;
      persianPlays += sh.languagePlays.persian;
      englishPlays += sh.languagePlays.english;
      const language: IPodcastShowStat['language'] = sh.languageHours.persian > sh.totalMs * 0.7 ? 'persian' :
        sh.languageHours.english > sh.totalMs * 0.7 ? 'english' : 'mixed';
      const es = showEpStats.get(sh.showName);
      return {
        showName: sh.showName,
        language,
        hours: round(sh.totalMs / 3_600_000, 1),
        plays: sh.plays,
        uniqueEpisodes: sh.episodes.size,
        multiSessionEpisodes: es?.multiEps ?? 0,
        multiSessionRate: es && es.totalEps > 0 ? round(es.multiEps / es.totalEps, 3) : 0,
        avgSessionMinutes: round(sh.totalMs / Math.max(1, sh.plays) / 60_000, 1),
        estimatedCompletionRate:
          es && es.knownDurEps >= 2 ? round(es.completedEps / es.knownDurEps, 3) : null,
        activeYears: [...sh.years].sort(),
      };
    })
    .sort((a, b) => b.hours - a.hours)
    .slice(0, 12);

  const podDenom = Math.max(1, persianMs + englishMs + mixedMs);
  const yearlyLanguageEvolution = [...podYearLang.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([year, v]) => ({
      year,
      persianHours: round(v.faMs / 3_600_000, 1),
      englishHours: round(v.enMs / 3_600_000, 1),
      mixedHours: round(v.mixedMs / 3_600_000, 1),
      totalPlays: v.plays,
    }));

  const earlyTopicTerms = [...earlyTopicCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 14)
    .map(([term, v]) => ({ term, count: v.count, script: v.script }));
  const recentTopicTerms = [...recentTopicCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 14)
    .map(([term, v]) => ({ term, count: v.count, script: v.script }));

  const podcasts: IPodcastPersonalitySummary = {
    totalHours: round(totalPodcastMs / 3_600_000, 1),
    totalPlays: podcast.length,
    uniqueShows: uniqueShowsSet.size,
    uniqueEpisodes: uniqueEpisodesSet.size,
    languageSplit: {
      persianHours: round(persianMs / 3_600_000, 1),
      englishHours: round(englishMs / 3_600_000, 1),
      mixedHours: round(mixedMs / 3_600_000, 1),
      persianShare: round(persianMs / podDenom, 3),
      englishShare: round(englishMs / podDenom, 3),
      persianPlays,
      englishPlays,
    },
    yearlyLanguageEvolution,
    topShows,
    multiSessionRateOverall:
      epMap.size > 0 ? round(multiSessionEpCount / epMap.size, 3) : 0,
    longestMultiSessionEpisode: longestMultiEp,
    earlyTopicTerms,
    recentTopicTerms,
    evidenceNote:
      'Language is known for selected identified shows; others are estimates from title script, not spoken language. Mixed/unknown is separate. The duration coverage proxy uses accumulated listening (rewinds can inflate it), not Spotify-confirmed completion. Sessions are runs separated by >45 minutes between records of an episode.',
  };

  // ---- Chapter 7: At Least 6 Programmatically Discovered Unexpected Connections ----
  const unexpectedConnections: IUnexpectedConnection[] = [];

  // Surprise 1: The Cross-Cluster Bridge Artist
  const topBridges = [...nodes]
    .filter((n) => n.topNeighbors.length >= 2 && n.bridgeScore > 0)
    .sort((a, b) => b.bridgeScore * Math.log1p(b.hours) - a.bridgeScore * Math.log1p(a.hours))
    .slice(0, 5);
  if (topBridges[0]) {
    const b = topBridges[0];
    unexpectedConnections.push({
      id: 'bridge_artist',
      kicker: 'Network Topology',
      headline: `${b.artist} is the hidden bridge connecting separate taste worlds`,
      heroMetric: `${Math.round(b.bridgeScore * 100)}%`,
      heroMetricLabel: 'of co-listening edge weight crosses cluster boundaries',
      observation: `${b.artist} sits in the "${b.clusterLabel}" cluster (${b.hours}h), yet ${Math.round(b.bridgeScore * 100)}% of its session co-listening strength links directly to artists outside its own cluster.`,
      interpretation:
        'Rather than staying inside a single mood pocket, this artist repeatedly serves as a transition hinge when your sessions pivot between different listening styles.',
      evidenceColumns: ['Artist', 'Home Cluster', 'Cross-Cluster Share', 'Hours', 'Top Co-Listened Neighbor'],
      evidenceRows: topBridges.map((x) => [
        x.artist,
        x.clusterLabel,
        `${Math.round(x.bridgeScore * 100)}%`,
        `${x.hours}h`,
        x.topNeighbors[0]?.artist ?? '—',
      ]),
    });
  }

  // Surprise 2: Strongest Nocturnal vs Daytime Circadian Inversion (Tehran Time)
  const circadianRanked = [...artistStats.values()]
    .filter((a) => a.sustainedPlays >= 12)
    .map((a) => {
      const night = [22, 23, 0, 1, 2, 3].reduce((s, h) => s + a.hourPlays[h]!, 0);
      const day = [9, 10, 11, 12, 13, 14, 15, 16, 17].reduce((s, h) => s + a.hourPlays[h]!, 0);
      return {
        artist: a.artist,
        plays: a.sustainedPlays,
        nightShare: night / a.sustainedPlays,
        dayShare: day / a.sustainedPlays,
      };
    });
  const topNightOwl = [...circadianRanked].sort((a, b) => b.nightShare - a.nightShare)[0];
  const topDaylight = [...circadianRanked].sort((a, b) => b.dayShare - a.dayShare)[0];
  if (topNightOwl && topDaylight && topNightOwl.artist !== topDaylight.artist) {
    unexpectedConnections.push({
      id: 'circadian_inversion',
      kicker: 'Tehran Circadian Split',
      headline: `${topNightOwl.artist} belongs to late-night Tehran, while ${topDaylight.artist} owns daylight`,
      heroMetric: `${Math.round(topNightOwl.nightShare * 100)}% vs ${Math.round(topDaylight.dayShare * 100)}%`,
      heroMetricLabel: 'after-22:00 share vs 09:00–17:59 share',
      observation: `${Math.round(topNightOwl.nightShare * 100)}% of sustained ${topNightOwl.artist} plays (${topNightOwl.plays} total) occur between 22:00 and 03:59 Tehran time, whereas ${Math.round(topDaylight.dayShare * 100)}% of ${topDaylight.artist} plays (${topDaylight.plays} total) happen between 09:00 and 17:59.`,
      interpretation:
        'These recorded plays suggest a time-of-day association, not a reliable prediction of future listening. Sample sizes are shown.',
      evidenceColumns: ['Artist', 'Sustained Plays', 'Late Night (22–03h)', 'Daytime (09–17h)'],
      evidenceRows: [
        topNightOwl,
        ...[...circadianRanked].sort((a, b) => b.nightShare - a.nightShare).slice(1, 3),
        topDaylight,
        ...[...circadianRanked].sort((a, b) => b.dayShare - a.dayShare).slice(1, 3),
      ].map((x) => [
        x.artist,
        String(x.plays),
        `${Math.round(x.nightShare * 100)}%`,
        `${Math.round(x.dayShare * 100)}%`,
      ]),
    });
  }

  // Surprise 3: The Shuffle Immunity Outlier (highest hold rate outside top-3 most-played artists)
  const top3Overall = new Set(topRiverArtists.slice(0, 3));
  const shuffleImmunity = scatterPoints
    .filter((p) => !top3Overall.has(p.artist))
    .sort((a, b) => b.shuffleHoldRate - a.shuffleHoldRate || b.shuffleExposedPlays - a.shuffleExposedPlays)
    .slice(0, 5);
  if (shuffleImmunity[0]) {
    const s0 = shuffleImmunity[0];
    unexpectedConnections.push({
      id: 'shuffle_immunity',
      kicker: 'The Shuffle Paradox',
      headline: `${s0.artist} held your attention above the overall shuffle average`,
      heroMetric: `${Math.round(s0.shuffleHoldRate * 100)}%`,
      heroMetricLabel: `shuffle hold rate across ${s0.shuffleExposedPlays} shuffle plays`,
      observation: `Outside your top 3 overall artists by hours, ${s0.artist} achieved a ${Math.round(s0.shuffleHoldRate * 100)}% sustained-listen rate whenever Spotify surfaced it on shuffle (vs ${Math.round(shuffleParadox.shuffleHoldRate * 100)}% overall shuffle average).`,
      interpretation:
        'This is an observed rate for classified shuffle plays, not a causal measure of your preference.',
      evidenceColumns: ['Artist', 'Shuffle Hold Rate', 'Shuffle Plays', 'Intentional Plays', 'Avg Listen (s)'],
      evidenceRows: shuffleImmunity.map((x) => [
        x.artist,
        `${Math.round(x.shuffleHoldRate * 100)}%`,
        String(x.shuffleExposedPlays),
        String(x.intentionalPlays),
        `${x.avgListenedSec}s`,
      ]),
    });
  }

  // Surprise 4: Marathon Artists vs Single-Track Cameo Artists
  const streakRanked = [...artistStreakSum.entries()]
    .filter(([art, st]) => st.runs >= 6 && (artistStats.get(art)?.sustainedPlays ?? 0) >= 15)
    .map(([art, st]) => ({
      artist: art,
      avgRun: round(st.totalRun / st.runs, 2),
      runs: st.runs,
      hours: round((artistStats.get(art)?.totalMs ?? 0) / 3_600_000, 1),
    }))
    .sort((a, b) => b.avgRun - a.avgRun);
  if (streakRanked.length >= 2) {
    const marathon = streakRanked[0]!;
    const cameo = streakRanked[streakRanked.length - 1]!;
    unexpectedConnections.push({
      id: 'marathon_vs_cameo',
      kicker: 'Session Mechanics',
      headline: `${marathon.artist} triggers back-to-back runs while ${cameo.artist} arrives as a one-track cameo`,
      heroMetric: `${marathon.avgRun}x vs ${cameo.avgRun}x`,
      heroMetricLabel: 'average consecutive tracks per session appearance',
      observation: `When ${marathon.artist} appears in a session, you average ${marathon.avgRun} consecutive sustained tracks in a row (${marathon.runs} session runs), compared to ${cameo.avgRun} tracks per appearance for ${cameo.artist}.`,
      interpretation:
        'Some artists function as deep-dive listening environments where one track pulls you into the next, while others act as punctual accents inside mixed playlists.',
      evidenceColumns: ['Artist', 'Avg Consecutive Tracks', 'Session Runs', 'Total Hours'],
      evidenceRows: [...streakRanked.slice(0, 3), ...streakRanked.slice(-2)].map((x) => [
        x.artist,
        `${x.avgRun} tracks`,
        String(x.runs),
        `${x.hours}h`,
      ]),
    });
  }

  // Surprise 5: The Longest Comeback Arc
  if (rediscoveries[0]) {
    const topRed = rediscoveries[0];
    unexpectedConnections.push({
      id: 'longest_comeback',
      kicker: 'Memory & Return',
      headline: `"${topRed.title}" returned after ${topRed.gapDays} days between recorded sustained listens`,
      heroMetric: `${topRed.gapDays} days`,
      heroMetricLabel: `gap between ${topRed.dormantFromIso} and ${topRed.returnedIso}`,
      observation: `"${topRed.title}" by ${topRed.artist} logged ${topRed.beforePlays} sustained listens before the last recorded sustained play on ${topRed.dormantFromIso}, then returned on ${topRed.returnedIso} for ${topRed.afterPlays} additional sustained listens.`,
      interpretation:
        'A gap between recorded sustained plays is not proof of absence, especially during missing archive coverage.',
      evidenceColumns: ['Track', 'Artist', 'Recorded gap', 'Plays Before', 'Plays After', 'Return Date'],
      evidenceRows: rediscoveries.slice(0, 5).map((r) => [
        r.title,
        r.artist,
        `${r.gapDays}d`,
        String(r.beforePlays),
        String(r.afterPlays),
        r.returnedIso,
      ]),
    });
  }

  // Surprise 6: The Music-to-Podcast Crossover Hour (or Instant Replay Trigger)
  const podHoursRanked = [...hourlyBins]
    .filter((h) => h.podcastHours + h.musicHours >= 10)
    .map((h) => ({
      hour: h.label,
      podShare: h.podcastHours / Math.max(0.01, h.musicHours + h.podcastHours),
      podcastHours: h.podcastHours,
      musicHours: h.musicHours,
    }))
    .sort((a, b) => b.podShare - a.podShare);

  if (podHoursRanked[0] && podHoursRanked[0].podcastHours > 0) {
    const bestPodH = podHoursRanked[0];
    unexpectedConnections.push({
      id: 'podcast_crossover',
      kicker: 'Format Switching',
      headline: `At ${bestPodH.hour} Tehran time, podcasts claim their highest share of your listening`,
      heroMetric: `${Math.round(bestPodH.podShare * 100)}%`,
      heroMetricLabel: `of audio time at ${bestPodH.hour} goes to podcasts`,
      observation: `Across the dataset, ${bestPodH.hour} Tehran time logs ${bestPodH.podcastHours}h of podcasts vs ${bestPodH.musicHours}h of music (${Math.round(bestPodH.podShare * 100)}% podcast share), while ${Math.round(podcasts.multiSessionRateOverall * 100)}% of podcast episodes span multiple sessions.`,
      interpretation:
        'This compares recorded audio time by playback timestamp; it does not establish why you chose a format.',
      evidenceColumns: ['Tehran Hour', 'Podcast Share', 'Podcast Hours', 'Music Hours'],
      evidenceRows: podHoursRanked.slice(0, 5).map((h) => [
        h.hour,
        `${Math.round(h.podShare * 100)}%`,
        `${h.podcastHours}h`,
        `${h.musicHours}h`,
      ]),
    });
  }

  // Bonus Surprise 7: Highest Instant-Replay (`backbtn`) Track if present
  const topRepeats = [...trackStats.values()]
    .filter((t) => t.repeatBackCount >= 2 && t.sustainedPlays >= 4)
    .sort((a, b) => b.repeatBackCount / b.totalPlays - a.repeatBackCount / a.totalPlays)
    .slice(0, 5);
  if (topRepeats[0]) {
    const r0 = topRepeats[0];
    unexpectedConnections.push({
      id: 'replay_magnet',
      kicker: 'Immediate Rewind',
      headline: `"${r0.title}" is your strongest instant-replay trigger`,
      heroMetric: `${r0.repeatBackCount}x`,
      heroMetricLabel: `restarted via back button (${Math.round((r0.repeatBackCount / r0.totalPlays) * 100)}% of plays)`,
      observation: `"${r0.title}" by ${r0.artist} was manually restarted via backbtn ${r0.repeatBackCount} times across ${r0.totalPlays} plays.`,
      interpretation:
        'Back-button events may indicate replays or navigating backward. They do not prove your motivation.',
      evidenceColumns: ['Track', 'Artist', 'Back-Button Restarts', 'Total Plays', 'Restart Rate'],
      evidenceRows: topRepeats.map((x) => [
        x.title,
        x.artist,
        String(x.repeatBackCount),
        String(x.totalPlays),
        `${Math.round((x.repeatBackCount / x.totalPlays) * 100)}%`,
      ]),
    });
  }

  const integrity: IDataIntegritySummary = {
    datasetMode: meta.datasetMode,
    datasetLabel: meta.datasetLabel,
    filesLoaded: parsed.filesLoaded,
    dateMinIso: allTimestamps.length > 0 ? new Date(minMs).toISOString().slice(0, 10) : null,
    dateMaxIso: allTimestamps.length > 0 ? new Date(maxMs).toISOString().slice(0, 10) : null,
    totalMusicPlays: music.length,
    totalPodcastPlays: podcast.length,
    archiveMusicPlays: parsed.archiveMusicPlays,
    observerMusicPlays: parsed.observerMusicPlays,
    archivePodcastPlays: parsed.archivePodcastPlays,
    observerPodcastPlays: parsed.observerPodcastPlays,
    overlapDeduplicatedCount: parsed.overlapDeduplicatedCount,
    skippedMalformedRows: parsed.skippedMalformedRows,
    missingMetadataRows: parsed.missingMetadataRows,
    totalMusicHours: round(totalMusicMs / 3_600_000, 1),
    totalPodcastHours: round(totalPodcastMs / 3_600_000, 1),
    uniqueArtists: uniqueArtistsSet.size,
    uniqueTracks: uniqueTracksSet.size,
    uniqueShows: uniqueShowsSet.size,
    uniqueEpisodes: uniqueEpisodesSet.size,
    activeDays: activeDaysSet.size,
    coverageGaps,
    playbackDefinitionNote:
      'Sustained play = trackdone, >=45s listened, or >=45% of known duration. Explicit/shuffle skip = fwdbtn or skipped=true under 30s. Interruptions (logout, remote, endplay, or uncertain Observer cutoffs) are separated and never treated as negative dislike. Archive + Observer overlaps within +-120s on the same URI are deduplicated keeping Archive as canonical.',
  };

  return {
    generatedAtIso: new Date().toISOString(),
    timeZone: 'Asia/Tehran',
    integrity,
    eras: {
      monthlyTimeline,
      detectedEras,
      topRiverArtists,
    },
    galaxy: {
      clusters,
      nodes,
      edges: keptEdges,
    },
    clock: {
      hourlyBins,
      peakMusicHour,
      peakPodcastHour,
      nightOwlShare: round(nightMs / Math.max(1, totalMusicMs), 3),
      daytimeShare: round(dayMs / Math.max(1, totalMusicMs), 3),
      tehranTimezoneNote:
        'All timestamps are converted to Asia/Tehran local time using IANA timezone rules (including Iran DST transitions prior to 2023). Weekend split uses Iranian weekend (Thursday & Friday).',
    },
    shuffleParadox,
    forgotten: {
      forgottenTracks: forgottenTracks.slice(0, 18),
      forgottenArtists: forgottenArtists.slice(0, 14),
      rediscoveries: rediscoveries.slice(0, 12),
    },
    podcasts,
    unexpectedConnections: unexpectedConnections.slice(0, 7),
    timeCapsules: buildTimeCapsules(music, podcast, { musicDayKeys, podcastDayKeys }),
  };
}
