// Node-side unified data ingestor for the V3 recommendation engine.
// Supports:
//   1. Snapshot TSV directories (`historical-item-catalog.txt`, `history-*.txt`,
//      `observer-events.txt`, `observer-reconstructed-plays.txt`, `observer-playback-evidence.txt`)
//   2. Raw Spotify Extended Streaming History JSON directories (`Streaming_History_Audio_*.json`, `endsong_*.json`)

import { access, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { IMusicInteraction, IPodcastInteraction } from './types.js';

export const DEFAULT_INGEST_CONCURRENCY = 6;

export interface IIngestOptions {
  concurrency?: number;
}

export interface IIngestionFailureSample {
  source: string;
  reason: string;
  detail: string;
}

export interface IIngestionSummary {
  sourcesRead: string[];
  archiveMusicCount: number;
  observerMusicCount: number;
  archivePodcastCount: number;
  observerPodcastCount: number;
  skippedRows: number;
  failureReasons: Record<string, number>;
  failureSamples: IIngestionFailureSample[];
}

export interface IIngestedDataset {
  music: IMusicInteraction[];
  podcast: IPodcastInteraction[];
  summary: IIngestionSummary;
}

interface ICatalogItem {
  itemId: string;
  trackName: string | null;
  artistName: string | null;
  albumName: string | null;
  trackUri: string | null;
  episodeName: string | null;
  showName: string | null;
  episodeUri: string | null;
}

interface IObserverEventMeta {
  uri: string | null;
  itemName: string | null;
  creatorName: string | null;
  collectionName: string | null;
  durationMs: number | undefined;
}

const MAX_FAILURE_SAMPLES = 25;

// Matches ISO-8601 and PostgreSQL timestamps:
//   2026-12-01T16:03:51.226Z
//   2026-12-01 16:03:51.226+00
//   2026-12-01 16:03:51-05
//   2026-12-01 16:03:51.123456+0330
//   2026-12-01T16:03:51+03:30
const TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)?$/;

/**
 * Parses ISO-8601 and PostgreSQL timestamps into Unix epoch milliseconds.
 * Normalizes valid timezone offsets (`+00`, `-05`, `+0330`, `+03:30`, `Z`) and
 * rejects malformed dates or out-of-range timezone offsets cleanly.
 */
export function parseTimestampMs(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const [, datePart, timePart, zulu, sign, tzHoursRaw, tzMinsRaw] = match;

  // Truncate sub-millisecond precision (e.g. Postgres microseconds .123456 -> .123)
  let normalizedTime = timePart!;
  const dotIdx = normalizedTime.indexOf('.');
  if (dotIdx !== -1 && normalizedTime.length - dotIdx - 1 > 3) {
    normalizedTime = normalizedTime.slice(0, dotIdx + 4);
  }

  let tzSuffix = '';
  if (zulu) {
    tzSuffix = 'Z';
  } else if (sign && tzHoursRaw) {
    const tzH = Number(tzHoursRaw);
    const tzM = tzMinsRaw !== undefined ? Number(tzMinsRaw) : 0;
    if (!Number.isInteger(tzH) || !Number.isInteger(tzM) || tzH > 23 || tzM > 59) {
      return null;
    }
    const mm = String(tzM).padStart(2, '0');
    tzSuffix = `${sign}${tzHoursRaw}:${mm}`;
  } else {
    // Timestamp with no timezone offset: treat as UTC to stay deterministic across hosts
    tzSuffix = 'Z';
  }

  const normalized = `${datePart}T${normalizedTime}${tzSuffix}`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function cleanTsvField(raw: string | undefined): string | null {
  if (raw === undefined || raw === '' || raw === '\\N') return null;
  return raw;
}

function parseBoolField(raw: string | undefined): boolean | null {
  const val = cleanTsvField(raw);
  if (val === null) return null;
  const lower = val.toLowerCase();
  if (lower === 'true' || lower === 't' || lower === '1') return true;
  if (lower === 'false' || lower === 'f' || lower === '0') return false;
  return null;
}

/**
 * Parses a single RFC-4180 tab-delimited line, supporting quoted fields (`"..."`)
 * with escaped doubled quotes (`""`) and embedded tabs.
 */
export function parseTsvLine(line: string): string[] {
  const fields: string[] = [];
  let i = 0;
  const len = line.length;

  while (i <= len) {
    if (i === len) {
      // Trailing tab produced an empty final field if previous char was \t
      if (len > 0 && line[len - 1] === '\t') {
        fields.push('');
      }
      break;
    }

    if (line[i] === '"') {
      // Quoted field
      let field = '';
      i += 1; // skip opening quote
      while (i < len) {
        const ch = line[i]!;
        if (ch === '"') {
          if (i + 1 < len && line[i + 1] === '"') {
            field += '"';
            i += 2;
          } else {
            i += 1; // closing quote
            break;
          }
        } else {
          field += ch;
          i += 1;
        }
      }
      // Consume any unexpected trailing chars until next tab (defensive for malformed exports)
      while (i < len && line[i] !== '\t') {
        field += line[i]!;
        i += 1;
      }
      fields.push(field);
      if (i < len && line[i] === '\t') {
        i += 1;
      } else {
        break;
      }
    } else {
      // Unquoted field
      const tabIdx = line.indexOf('\t', i);
      if (tabIdx === -1) {
        fields.push(line.slice(i));
        break;
      }
      fields.push(line.slice(i, tabIdx));
      i = tabIdx + 1;
    }
  }

  return fields;
}

/**
 * Parses a named `### section-name` TSV table inside a multi-section snapshot file,
 * or a plain TSV file if `sectionName` is null.
 * Supports RFC-4180 quoted TSV fields (including embedded tabs, escaped `""`, and multiline quotes).
 */
export function parseTsvSection(
  content: string,
  sectionName: string | null,
): { columns: string[]; rows: string[][] } {
  const normalizedContent = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let cursor = 0;

  if (sectionName !== null) {
    const marker = `### ${sectionName}`;
    let foundPos = -1;
    let lineStart = 0;
    while (lineStart <= normalizedContent.length) {
      const nl = normalizedContent.indexOf('\n', lineStart);
      const lineEnd = nl === -1 ? normalizedContent.length : nl;
      const line = normalizedContent.slice(lineStart, lineEnd);
      if (line.trim() === marker) {
        foundPos = nl === -1 ? normalizedContent.length : nl + 1;
        break;
      }
      if (nl === -1) break;
      lineStart = nl + 1;
    }
    if (foundPos === -1) return { columns: [], rows: [] };
    cursor = foundPos;
  }

  // Extract section slice up to next `### ` section header (outside quotes)
  const records: string[][] = [];
  const len = normalizedContent.length;

  while (cursor < len) {
    // Skip blank lines
    if (normalizedContent[cursor] === '\n') {
      cursor += 1;
      continue;
    }
    // Check for next section header at start of line
    if (
      sectionName !== null &&
      normalizedContent.startsWith('### ', cursor)
    ) {
      break;
    }

    // Parse one RFC-4180 tab-delimited record (may span multiple lines inside quotes)
    const fields: string[] = [];
    let recordDone = false;
    while (!recordDone) {
      if (cursor >= len) {
        recordDone = true;
        break;
      }
      if (normalizedContent[cursor] === '"') {
        let field = '';
        cursor += 1; // opening quote
        while (cursor < len) {
          const ch = normalizedContent[cursor]!;
          if (ch === '"') {
            if (cursor + 1 < len && normalizedContent[cursor + 1] === '"') {
              field += '"';
              cursor += 2;
            } else {
              cursor += 1; // closing quote
              break;
            }
          } else {
            field += ch;
            cursor += 1;
          }
        }
        while (cursor < len && normalizedContent[cursor] !== '\t' && normalizedContent[cursor] !== '\n') {
          field += normalizedContent[cursor]!;
          cursor += 1;
        }
        fields.push(field);
      } else {
        const start = cursor;
        while (cursor < len && normalizedContent[cursor] !== '\t' && normalizedContent[cursor] !== '\n') {
          cursor += 1;
        }
        fields.push(normalizedContent.slice(start, cursor));
      }

      if (cursor < len && normalizedContent[cursor] === '\t') {
        cursor += 1;
        // If line ends right after tab, append final empty field and finish record
        if (cursor >= len || normalizedContent[cursor] === '\n') {
          fields.push('');
          if (cursor < len && normalizedContent[cursor] === '\n') cursor += 1;
          recordDone = true;
        }
      } else {
        if (cursor < len && normalizedContent[cursor] === '\n') {
          cursor += 1;
        }
        recordDone = true;
      }
    }

    if (fields.length > 0 && !(fields.length === 1 && fields[0] === '')) {
      records.push(fields);
    }
  }

  if (records.length === 0) return { columns: [], rows: [] };
  const [columns, ...rows] = records;
  return { columns: columns!, rows };
}

function colIndexMap(columns: string[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (let i = 0; i < columns.length; i += 1) {
    map[columns[i]!.trim()] = i;
  }
  return map;
}

class FailureTracker {
  public skippedRows = 0;
  public readonly reasons: Record<string, number> = {};
  public readonly samples: IIngestionFailureSample[] = [];

  public record(source: string, reason: string, detail: string): void {
    this.skippedRows += 1;
    this.reasons[reason] = (this.reasons[reason] ?? 0) + 1;
    if (this.samples.length < MAX_FAILURE_SAMPLES) {
      this.samples.push({ source, reason, detail });
    }
  }

  public merge(other: Pick<IIngestionSummary, 'skippedRows' | 'failureReasons' | 'failureSamples'>): void {
    this.skippedRows += other.skippedRows;
    for (const [k, v] of Object.entries(other.failureReasons)) {
      this.reasons[k] = (this.reasons[k] ?? 0) + v;
    }
    for (const s of other.failureSamples) {
      if (this.samples.length >= MAX_FAILURE_SAMPLES) break;
      this.samples.push(s);
    }
  }
}

function mergeObserverMeta(
  existing: IObserverEventMeta | undefined,
  incoming: IObserverEventMeta,
): IObserverEventMeta {
  if (!existing) return incoming;
  return {
    uri: existing.uri ?? incoming.uri,
    itemName: existing.itemName ?? incoming.itemName,
    creatorName: existing.creatorName ?? incoming.creatorName,
    collectionName: existing.collectionName ?? incoming.collectionName,
    durationMs: existing.durationMs ?? incoming.durationMs,
  };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(
    1,
    Math.floor(Number.isFinite(concurrency) ? concurrency : DEFAULT_INGEST_CONCURRENCY),
  );
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const currentIndex = nextIndex;
      if (currentIndex >= items.length) return;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
    }
  };

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Ingests a TSV snapshot directory (`historical-item-catalog.txt`, `history-*.txt`,
 * `observer-events.txt`, `observer-reconstructed-plays.txt`, `observer-playback-evidence.txt`).
 */
export async function ingestSnapshotTsvDirectory(
  dirPath: string,
  options: IIngestOptions = {},
): Promise<IIngestedDataset> {
  const concurrency = options.concurrency ?? DEFAULT_INGEST_CONCURRENCY;
  const music: IMusicInteraction[] = [];
  const podcast: IPodcastInteraction[] = [];
  const sourcesRead: string[] = [];
  const failures = new FailureTracker();
  let archiveMusicCount = 0;
  let observerMusicCount = 0;
  let archivePodcastCount = 0;
  let observerPodcastCount = 0;

  // 1. Load historical item catalog
  const catalogById = new Map<string, ICatalogItem>();
  const catalogByUri = new Map<string, ICatalogItem>();
  const catalogPath = path.join(dirPath, 'historical-item-catalog.txt');
  if (await pathExists(catalogPath)) {
    sourcesRead.push(catalogPath);
    const { columns, rows } = parseTsvSection(await readFile(catalogPath, 'utf8'), null);
    const c = colIndexMap(columns);
    for (const row of rows) {
      const itemId = cleanTsvField(row[c.item_id ?? 0]);
      if (!itemId) continue;
      const item: ICatalogItem = {
        itemId,
        trackName: cleanTsvField(row[c.master_metadata_track_name ?? 1]),
        artistName: cleanTsvField(row[c.master_metadata_album_artist_name ?? 2]),
        albumName: cleanTsvField(row[c.master_metadata_album_album_name ?? 3]),
        trackUri: cleanTsvField(row[c.spotify_track_uri ?? 4]),
        episodeName: cleanTsvField(row[c.episode_name ?? 5]),
        showName: cleanTsvField(row[c.episode_show_name ?? 6]),
        episodeUri: cleanTsvField(row[c.spotify_episode_uri ?? 7]),
      };
      catalogById.set(itemId, item);
      if (item.trackUri) catalogByUri.set(item.trackUri, item);
      if (item.episodeUri) catalogByUri.set(item.episodeUri, item);
    }
  }

  // 2. Load history-YYYY.txt files with bounded concurrency, merging in sorted filename order
  const entries = (await readdir(dirPath)).sort();
  const historyFiles = entries.filter((f) => /^history-\d{4}\.txt$/i.test(f));
  const parsedHistoryFiles = await mapWithConcurrency(historyFiles, concurrency, async (fileName) => {
    const filePath = path.join(dirPath, fileName);
    const content = await readFile(filePath, 'utf8');
    const fileMusic: IMusicInteraction[] = [];
    const filePodcast: IPodcastInteraction[] = [];
    const fileFailures = new FailureTracker();
    let fileArchiveMusic = 0;
    let fileArchivePodcast = 0;

    const { columns, rows } = parseTsvSection(content, null);
    const c = colIndexMap(columns);
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
      const row = rows[rowIdx]!;
      const itemId = cleanTsvField(row[c.item_id ?? 0]);
      const tsRaw = cleanTsvField(row[c.ts ?? 1]);
      const tsMs = parseTimestampMs(tsRaw);
      const msRaw = cleanTsvField(row[c.ms_played ?? 2]);
      const msPlayed = Number(msRaw ?? '0');

      if (!itemId) {
        fileFailures.record(fileName, 'archive_missing_item_id', `row ${rowIdx + 2}`);
        continue;
      }
      if (tsMs === null) {
        fileFailures.record(fileName, 'archive_invalid_timestamp', `row ${rowIdx + 2}: ts=${tsRaw ?? 'null'}`);
        continue;
      }
      if (!Number.isFinite(msPlayed)) {
        fileFailures.record(fileName, 'archive_invalid_ms_played', `row ${rowIdx + 2}: ms_played=${msRaw ?? 'null'}`);
        continue;
      }
      const item = catalogById.get(itemId);
      if (!item) {
        fileFailures.record(fileName, 'archive_missing_catalog_item', `row ${rowIdx + 2}: item_id=${itemId}`);
        continue;
      }

      const reasonStart = cleanTsvField(row[c.reason_start ?? 5]);
      const reasonEnd = cleanTsvField(row[c.reason_end ?? 6]);
      const shuffle = parseBoolField(row[c.shuffle ?? 7]);
      const skipped = parseBoolField(row[c.skipped ?? 8]);

      if (item.trackUri && item.trackName && item.artistName) {
        fileMusic.push({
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
        fileArchiveMusic += 1;
      } else if (item.showName && (item.episodeUri || item.episodeName)) {
        filePodcast.push({
          timestampMs: tsMs,
          uri: item.episodeUri ?? `episode:${itemId}`,
          episodeTitle: item.episodeName ?? 'Untitled Episode',
          showName: item.showName,
          msPlayed: Math.max(0, msPlayed),
          reasonStart,
          reasonEnd,
          source: 'archive',
        });
        fileArchivePodcast += 1;
      } else {
        fileFailures.record(
          fileName,
          'archive_unmapped_catalog_item',
          `row ${rowIdx + 2}: item_id=${itemId} uri=${item.trackUri ?? item.episodeUri ?? 'none'}`,
        );
      }
    }

    return {
      filePath,
      music: fileMusic,
      podcast: filePodcast,
      archiveMusicCount: fileArchiveMusic,
      archivePodcastCount: fileArchivePodcast,
      failures: fileFailures,
    };
  });

  for (const part of parsedHistoryFiles) {
    sourcesRead.push(part.filePath);
    for (const item of part.music) music.push(item);
    for (const item of part.podcast) podcast.push(item);
    archiveMusicCount += part.archiveMusicCount;
    archivePodcastCount += part.archivePodcastCount;
    failures.merge({
      skippedRows: part.failures.skippedRows,
      failureReasons: part.failures.reasons,
      failureSamples: part.failures.samples,
    });
  }

  // 3. Load Observer events & playback evidence to resolve metadata for reconstructed plays
  const eventBySessionSeq = new Map<string, IObserverEventMeta>();
  const eventMetaByUri = new Map<string, IObserverEventMeta>();
  const obsEventsPath = path.join(dirPath, 'observer-events.txt');
  if (await pathExists(obsEventsPath)) {
    sourcesRead.push(obsEventsPath);
    const { columns, rows } = parseTsvSection(await readFile(obsEventsPath, 'utf8'), 'observer-events');
    const c = colIndexMap(columns);
    for (const row of rows) {
      const sessionId = cleanTsvField(row[c.session_id ?? 0]);
      const seq = cleanTsvField(row[c.seq ?? 1]);
      const uri = cleanTsvField(row[c.spotify_uri ?? 7]);
      const itemName = cleanTsvField(row[c.item_name ?? 8]);
      const creatorName = cleanTsvField(row[c.creator_name ?? 9]);
      const collectionName = cleanTsvField(row[c.collection_name ?? 10]);
      const durRaw = cleanTsvField(row[c.item_duration_ms ?? 12]);
      const durationMs =
        durRaw !== null && Number.isFinite(Number(durRaw)) && Number(durRaw) > 0
          ? Number(durRaw)
          : undefined;

      const meta: IObserverEventMeta = { uri, itemName, creatorName, collectionName, durationMs };
      if (sessionId && seq) {
        eventBySessionSeq.set(`${sessionId}::${seq}`, meta);
      }
      if (uri && (itemName || creatorName || collectionName || durationMs)) {
        eventMetaByUri.set(uri, mergeObserverMeta(eventMetaByUri.get(uri), meta));
      }
    }
  }

  // Map play_id -> best merged metadata from latest-reconstructed-events
  const metaByPlayId = new Map<string, IObserverEventMeta>();
  const obsEvidencePath = path.join(dirPath, 'observer-playback-evidence.txt');
  if (await pathExists(obsEvidencePath)) {
    sourcesRead.push(obsEvidencePath);
    const { columns, rows } = parseTsvSection(
      await readFile(obsEvidencePath, 'utf8'),
      'latest-reconstructed-events',
    );
    const c = colIndexMap(columns);
    for (const row of rows) {
      const playId = cleanTsvField(row[c.play_id ?? 1]);
      const captureId = cleanTsvField(row[c.capture_id ?? 2]);
      const seq = cleanTsvField(row[c.seq ?? 3]);
      if (!playId || !captureId || !seq) continue;
      const meta = eventBySessionSeq.get(`${captureId}::${seq}`);
      if (meta && (meta.itemName || meta.creatorName || meta.collectionName || meta.durationMs)) {
        metaByPlayId.set(playId, mergeObserverMeta(metaByPlayId.get(playId), meta));
      }
    }
  }

  // 4. Load Observer reconstructed plays
  const obsPlaysPath = path.join(dirPath, 'observer-reconstructed-plays.txt');
  if (await pathExists(obsPlaysPath)) {
    sourcesRead.push(obsPlaysPath);
    const { columns, rows } = parseTsvSection(
      await readFile(obsPlaysPath, 'utf8'),
      'latest-reconstructed-plays',
    );
    const c = colIndexMap(columns);
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
      const row = rows[rowIdx]!;
      const playId = cleanTsvField(row[c.play_id ?? 0]);
      const startedRaw = cleanTsvField(row[c.started_at ?? 9]);
      const endedRaw = cleanTsvField(row[c.ended_at ?? 10]);
      const startedAt = parseTimestampMs(startedRaw);
      const endedAt = parseTimestampMs(endedRaw);
      const tsMs = endedAt ?? startedAt;
      const listenedRaw = cleanTsvField(row[c.listened_ms ?? 11]);
      const listenedMs = Number(listenedRaw ?? '0');
      const contentType = (cleanTsvField(row[c.content_type ?? 13]) ?? '').toLowerCase();
      const uri = cleanTsvField(row[c.spotify_uri ?? 14]);

      if (tsMs === null) {
        failures.record(
          'observer-reconstructed-plays.txt',
          'observer_invalid_timestamp',
          `play_id=${playId ?? rowIdx}: started_at=${startedRaw ?? 'null'} ended_at=${endedRaw ?? 'null'}`,
        );
        continue;
      }
      if (!uri) {
        failures.record(
          'observer-reconstructed-plays.txt',
          'observer_missing_uri',
          `play_id=${playId ?? rowIdx}`,
        );
        continue;
      }
      if (!Number.isFinite(listenedMs)) {
        failures.record(
          'observer-reconstructed-plays.txt',
          'observer_invalid_listened_ms',
          `play_id=${playId ?? rowIdx}: listened_ms=${listenedRaw ?? 'null'}`,
        );
        continue;
      }

      const playMeta = playId ? metaByPlayId.get(playId) : undefined;
      const uriMeta = eventMetaByUri.get(uri);
      const catMeta = catalogByUri.get(uri);

      const directItem = cleanTsvField(row[c.item_name ?? 15]);
      const directCreator = cleanTsvField(row[c.creator_name ?? 16]);
      const directCollection = cleanTsvField(row[c.collection_name ?? 17]);
      const directDurRaw = cleanTsvField(row[c.item_duration_ms ?? 29]);
      const directDur =
        directDurRaw !== null && Number.isFinite(Number(directDurRaw)) && Number(directDurRaw) > 0
          ? Number(directDurRaw)
          : undefined;
      const durationMs = directDur ?? playMeta?.durationMs ?? uriMeta?.durationMs;
      const playOutcome = (cleanTsvField(row[c.play_outcome ?? 28]) ?? '').toLowerCase();
      const listeningSessionId = cleanTsvField(row[c.listening_session_id ?? 33]) ?? undefined;

      // Map Observer play_outcome to reasonEnd/skipped hints
      const reasonEnd =
        playOutcome === 'completed' || playOutcome === 'near_complete'
          ? 'trackdone'
          : playOutcome === 'skipped' || playOutcome === 'quick_skip'
            ? 'fwdbtn'
            : cleanTsvField(row[c.reason_end ?? 20]);
      const skipped = playOutcome.includes('skip') ? true : parseBoolField(row[c.skipped ?? 22]);

      if (contentType === 'music' || uri.startsWith('spotify:track:')) {
        const title = directItem ?? playMeta?.itemName ?? uriMeta?.itemName ?? catMeta?.trackName;
        const artist = directCreator ?? playMeta?.creatorName ?? uriMeta?.creatorName ?? catMeta?.artistName;
        const album =
          directCollection ?? playMeta?.collectionName ?? uriMeta?.collectionName ?? catMeta?.albumName ?? undefined;

        if (!title || !artist) {
          const reason = uri.startsWith('spotify:local:')
            ? 'observer_local_file_missing_artist'
            : !title
              ? 'observer_missing_music_title'
              : 'observer_missing_music_artist';
          failures.record(
            'observer-reconstructed-plays.txt',
            reason,
            `play_id=${playId ?? rowIdx} uri=${uri} title=${title ?? 'null'} artist=${artist ?? 'null'}`,
          );
          continue;
        }
        music.push({
          timestampMs: tsMs,
          uri,
          title,
          artist,
          ...(album ? { album } : {}),
          msPlayed: Math.max(0, listenedMs),
          ...(durationMs ? { durationMs } : {}),
          shuffle: parseBoolField(row[c.shuffle ?? 21]),
          skipped,
          reasonStart: cleanTsvField(row[c.reason_start ?? 19]),
          reasonEnd,
          source: 'observer',
          confidence: 0.9,
          ...(listeningSessionId ? { sessionId: listeningSessionId } : {}),
        });
        observerMusicCount += 1;
      } else if (contentType === 'podcast' || uri.startsWith('spotify:episode:')) {
        const episodeTitle = directItem ?? playMeta?.itemName ?? uriMeta?.itemName ?? catMeta?.episodeName;
        const showName =
          directCollection ??
          directCreator ??
          playMeta?.collectionName ??
          playMeta?.creatorName ??
          uriMeta?.collectionName ??
          uriMeta?.creatorName ??
          catMeta?.showName;
        if (!showName) {
          failures.record(
            'observer-reconstructed-plays.txt',
            'observer_missing_podcast_show',
            `play_id=${playId ?? rowIdx} uri=${uri} title=${episodeTitle ?? 'null'}`,
          );
          continue;
        }
        podcast.push({
          timestampMs: tsMs,
          uri,
          episodeTitle: episodeTitle ?? 'Untitled Episode',
          showName,
          msPlayed: Math.max(0, listenedMs),
          ...(durationMs ? { durationMs } : {}),
          reasonStart: cleanTsvField(row[c.reason_start ?? 19]),
          reasonEnd,
          source: 'observer',
          confidence: 0.9,
          ...(listeningSessionId ? { sessionId: listeningSessionId } : {}),
        });
        observerPodcastCount += 1;
      } else {
        failures.record(
          'observer-reconstructed-plays.txt',
          'observer_unknown_content_type',
          `play_id=${playId ?? rowIdx} content_type=${contentType || 'empty'} uri=${uri}`,
        );
      }
    }
  }

  return {
    music,
    podcast,
    summary: {
      sourcesRead,
      archiveMusicCount,
      observerMusicCount,
      archivePodcastCount,
      observerPodcastCount,
      skippedRows: failures.skippedRows,
      failureReasons: failures.reasons,
      failureSamples: failures.samples,
    },
  };
}

/**
 * Ingests raw Spotify Extended Streaming History JSON files (`endsong_*.json`,
 * `Streaming_History_Audio_*.json`) from a directory or single file.
 */
export async function ingestSpotifyHistoryJson(
  inputPath: string,
  options: IIngestOptions = {},
): Promise<IIngestedDataset> {
  const concurrency = options.concurrency ?? DEFAULT_INGEST_CONCURRENCY;
  const music: IMusicInteraction[] = [];
  const podcast: IPodcastInteraction[] = [];
  const sourcesRead: string[] = [];
  const failures = new FailureTracker();
  let archiveMusicCount = 0;
  let archivePodcastCount = 0;

  const files: string[] = [];
  const fileStat = await stat(inputPath);
  if (fileStat.isFile()) {
    files.push(inputPath);
  } else {
    for (const name of (await readdir(inputPath)).sort()) {
      if (name.toLowerCase().endsWith('.json')) {
        files.push(path.join(inputPath, name));
      }
    }
  }

  const parsedFiles = await mapWithConcurrency(files, concurrency, async (filePath) => {
    const fileLabel = path.basename(filePath);
    const fileMusic: IMusicInteraction[] = [];
    const filePodcast: IPodcastInteraction[] = [];
    const fileFailures = new FailureTracker();
    let fileArchiveMusic = 0;
    let fileArchivePodcast = 0;

    let parsed: unknown;
    try {
      const content = await readFile(filePath, 'utf8');
      parsed = JSON.parse(content);
    } catch {
      fileFailures.record(fileLabel, 'json_parse_error', 'File is not valid JSON');
      return {
        filePath,
        included: false,
        music: fileMusic,
        podcast: filePodcast,
        archiveMusicCount: fileArchiveMusic,
        archivePodcastCount: fileArchivePodcast,
        failures: fileFailures,
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        filePath,
        included: false,
        music: fileMusic,
        podcast: filePodcast,
        archiveMusicCount: fileArchiveMusic,
        archivePodcastCount: fileArchivePodcast,
        failures: fileFailures,
      };
    }

    for (let i = 0; i < parsed.length; i += 1) {
      const raw = parsed[i];
      if (!raw || typeof raw !== 'object') {
        fileFailures.record(fileLabel, 'json_non_object_record', `index=${i}`);
        continue;
      }
      const r = raw as Record<string, unknown>;
      const tsStr = typeof r.ts === 'string' ? r.ts : null;
      const tsMs = parseTimestampMs(tsStr);
      const msPlayed = typeof r.ms_played === 'number' ? r.ms_played : Number(r.ms_played ?? 0);
      if (tsMs === null) {
        fileFailures.record(fileLabel, 'json_invalid_timestamp', `index=${i} ts=${String(tsStr)}`);
        continue;
      }
      if (!Number.isFinite(msPlayed)) {
        fileFailures.record(fileLabel, 'json_invalid_ms_played', `index=${i}`);
        continue;
      }

      const trackUri = typeof r.spotify_track_uri === 'string' ? r.spotify_track_uri : null;
      const trackName = typeof r.master_metadata_track_name === 'string' ? r.master_metadata_track_name : null;
      const artistName = typeof r.master_metadata_album_artist_name === 'string' ? r.master_metadata_album_artist_name : null;
      const albumName = typeof r.master_metadata_album_album_name === 'string' ? r.master_metadata_album_album_name : undefined;

      const episodeUri = typeof r.spotify_episode_uri === 'string' ? r.spotify_episode_uri : null;
      const episodeName = typeof r.episode_name === 'string' ? r.episode_name : null;
      const showName = typeof r.episode_show_name === 'string' ? r.episode_show_name : null;

      const reasonStart = typeof r.reason_start === 'string' ? r.reason_start : null;
      const reasonEnd = typeof r.reason_end === 'string' ? r.reason_end : null;
      const shuffle = typeof r.shuffle === 'boolean' ? r.shuffle : null;
      const skipped = typeof r.skipped === 'boolean' ? r.skipped : null;

      if (trackUri && trackName && artistName) {
        fileMusic.push({
          timestampMs: tsMs,
          uri: trackUri,
          title: trackName,
          artist: artistName,
          ...(albumName ? { album: albumName } : {}),
          msPlayed: Math.max(0, msPlayed),
          shuffle,
          skipped,
          reasonStart,
          reasonEnd,
          source: 'archive',
        });
        fileArchiveMusic += 1;
      } else if (showName && (episodeUri || episodeName)) {
        filePodcast.push({
          timestampMs: tsMs,
          uri: episodeUri ?? `episode:${showName}:${episodeName ?? tsMs}`,
          episodeTitle: episodeName ?? 'Untitled Episode',
          showName,
          msPlayed: Math.max(0, msPlayed),
          reasonStart,
          reasonEnd,
          source: 'archive',
        });
        fileArchivePodcast += 1;
      } else {
        fileFailures.record(
          fileLabel,
          'json_unmapped_record',
          `index=${i} trackUri=${trackUri ?? 'null'} episodeUri=${episodeUri ?? 'null'}`,
        );
      }
    }

    return {
      filePath,
      included: true,
      music: fileMusic,
      podcast: filePodcast,
      archiveMusicCount: fileArchiveMusic,
      archivePodcastCount: fileArchivePodcast,
      failures: fileFailures,
    };
  });

  for (const part of parsedFiles) {
    if (part.included) {
      sourcesRead.push(part.filePath);
    }
    for (const item of part.music) music.push(item);
    for (const item of part.podcast) podcast.push(item);
    archiveMusicCount += part.archiveMusicCount;
    archivePodcastCount += part.archivePodcastCount;
    failures.merge({
      skippedRows: part.failures.skippedRows,
      failureReasons: part.failures.reasons,
      failureSamples: part.failures.samples,
    });
  }

  return {
    music,
    podcast,
    summary: {
      sourcesRead,
      archiveMusicCount,
      observerMusicCount: 0,
      archivePodcastCount,
      observerPodcastCount: 0,
      skippedRows: failures.skippedRows,
      failureReasons: failures.reasons,
      failureSamples: failures.samples,
    },
  };
}

/**
 * Auto-detects snapshot TSV directories and/or raw Spotify history JSON files across
 * one or more input paths and merges them cleanly.
 */
export async function ingestListeningPaths(
  paths: string[],
  options: IIngestOptions = {},
): Promise<IIngestedDataset> {
  const music: IMusicInteraction[] = [];
  const podcast: IPodcastInteraction[] = [];
  const sourcesRead: string[] = [];
  const failures = new FailureTracker();
  let archiveMusicCount = 0;
  let observerMusicCount = 0;
  let archivePodcastCount = 0;
  let observerPodcastCount = 0;

  for (const inputPath of paths) {
    let fileStat;
    try {
      fileStat = await stat(inputPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Listening data path does not exist: ${inputPath}`);
      }
      throw error;
    }
    let partial: IIngestedDataset;

    if (
      fileStat.isDirectory() &&
      ((await pathExists(path.join(inputPath, 'historical-item-catalog.txt'))) ||
        (await pathExists(path.join(inputPath, 'observer-reconstructed-plays.txt'))))
    ) {
      partial = await ingestSnapshotTsvDirectory(inputPath, options);
    } else {
      partial = await ingestSpotifyHistoryJson(inputPath, options);
    }

    for (const item of partial.music) music.push(item);
    for (const item of partial.podcast) podcast.push(item);
    for (const src of partial.summary.sourcesRead) sourcesRead.push(src);
    archiveMusicCount += partial.summary.archiveMusicCount;
    observerMusicCount += partial.summary.observerMusicCount;
    archivePodcastCount += partial.summary.archivePodcastCount;
    observerPodcastCount += partial.summary.observerPodcastCount;
    failures.merge(partial.summary);
  }

  return {
    music,
    podcast,
    summary: {
      sourcesRead,
      archiveMusicCount,
      observerMusicCount,
      archivePodcastCount,
      observerPodcastCount,
      skippedRows: failures.skippedRows,
      failureReasons: failures.reasons,
      failureSamples: failures.samples,
    },
  };
}
