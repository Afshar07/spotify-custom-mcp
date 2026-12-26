// Node-side unified data ingestor for the V3 recommendation engine.
// Supports:
//   1. Snapshot TSV directories (`historical-item-catalog.txt`, `history-*.txt`,
//      `observer-events.txt`, `observer-reconstructed-plays.txt`, `observer-playback-evidence.txt`)
//   2. Raw Spotify Extended Streaming History JSON directories (`Streaming_History_Audio_*.json`, `endsong_*.json`)
//   3. Raw Android Session Observer NDJSON capture directories (`*.ndjson`)

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { IMusicInteraction, IPodcastInteraction } from './types.js';

export interface IIngestionSummary {
  sourcesRead: string[];
  archiveMusicCount: number;
  observerMusicCount: number;
  archivePodcastCount: number;
  observerPodcastCount: number;
  skippedRows: number;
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

function parseTimestampMs(raw: string | null): number | null {
  if (!raw) return null;
  // Handle Postgres-style "2026-12-01 16:03:51.226+00" as well as ISO-8601
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parses a named `### section-name` TSV table inside a multi-section snapshot file,
 * or a plain TSV file if `sectionName` is null.
 */
function parseTsvSection(
  content: string,
  sectionName: string | null,
): { columns: string[]; rows: string[][] } {
  const lines = content.split(/\r?\n/);
  let startIdx = 0;

  if (sectionName !== null) {
    const marker = `### ${sectionName}`;
    startIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.trim() === marker) {
        startIdx = i + 1;
        break;
      }
    }
    if (startIdx === -1) return { columns: [], rows: [] };
  }

  // Find header line (skip blank lines)
  while (startIdx < lines.length && lines[startIdx]!.trim() === '') {
    startIdx += 1;
  }
  if (startIdx >= lines.length) return { columns: [], rows: [] };

  const columns = lines[startIdx]!.split('\t');
  const rows: string[][] = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line) continue;
    if (sectionName !== null && line.startsWith('### ')) break;
    rows.push(line.split('\t'));
  }
  return { columns, rows };
}

function colIndexMap(columns: string[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (let i = 0; i < columns.length; i += 1) {
    map[columns[i]!.trim()] = i;
  }
  return map;
}

/**
 * Ingests a TSV snapshot directory (`historical-item-catalog.txt`, `history-*.txt`,
 * `observer-events.txt`, `observer-reconstructed-plays.txt`, `observer-playback-evidence.txt`).
 */
export function ingestSnapshotTsvDirectory(dirPath: string): IIngestedDataset {
  const music: IMusicInteraction[] = [];
  const podcast: IPodcastInteraction[] = [];
  const sourcesRead: string[] = [];
  let archiveMusicCount = 0;
  let observerMusicCount = 0;
  let archivePodcastCount = 0;
  let observerPodcastCount = 0;
  let skippedRows = 0;

  // 1. Load historical item catalog
  const catalogById = new Map<string, ICatalogItem>();
  const catalogByUri = new Map<string, ICatalogItem>();
  const catalogPath = path.join(dirPath, 'historical-item-catalog.txt');
  if (existsSync(catalogPath)) {
    sourcesRead.push(catalogPath);
    const { columns, rows } = parseTsvSection(readFileSync(catalogPath, 'utf8'), null);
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

  // 2. Load history-YYYY.txt files
  const entries = readdirSync(dirPath).sort();
  const historyFiles = entries.filter((f) => /^history-\d{4}\.txt$/i.test(f));
  for (const fileName of historyFiles) {
    const filePath = path.join(dirPath, fileName);
    sourcesRead.push(filePath);
    const { columns, rows } = parseTsvSection(readFileSync(filePath, 'utf8'), null);
    const c = colIndexMap(columns);
    for (const row of rows) {
      const itemId = cleanTsvField(row[c.item_id ?? 0]);
      const tsMs = parseTimestampMs(cleanTsvField(row[c.ts ?? 1]));
      const msPlayed = Number(cleanTsvField(row[c.ms_played ?? 2]) ?? '0');
      if (!itemId || tsMs === null || !Number.isFinite(msPlayed)) {
        skippedRows += 1;
        continue;
      }
      const item = catalogById.get(itemId);
      if (!item) {
        skippedRows += 1;
        continue;
      }
      const reasonStart = cleanTsvField(row[c.reason_start ?? 5]);
      const reasonEnd = cleanTsvField(row[c.reason_end ?? 6]);
      const shuffle = parseBoolField(row[c.shuffle ?? 7]);
      const skipped = parseBoolField(row[c.skipped ?? 8]);

      if (item.trackUri && item.trackName && item.artistName) {
        music.push({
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
        archiveMusicCount += 1;
      } else if (item.showName && (item.episodeUri || item.episodeName)) {
        podcast.push({
          timestampMs: tsMs,
          uri: item.episodeUri ?? `episode:${itemId}`,
          episodeTitle: item.episodeName ?? 'Untitled Episode',
          showName: item.showName,
          msPlayed: Math.max(0, msPlayed),
          reasonStart,
          reasonEnd,
          source: 'archive',
        });
        archivePodcastCount += 1;
      } else {
        skippedRows += 1;
      }
    }
  }

  // 3. Load Observer events & playback evidence to resolve metadata for reconstructed plays
  const eventBySessionSeq = new Map<string, IObserverEventMeta>();
  const eventMetaByUri = new Map<string, IObserverEventMeta>();
  const obsEventsPath = path.join(dirPath, 'observer-events.txt');
  if (existsSync(obsEventsPath)) {
    sourcesRead.push(obsEventsPath);
    const { columns, rows } = parseTsvSection(readFileSync(obsEventsPath, 'utf8'), 'observer-events');
    const c = colIndexMap(columns);
    for (const row of rows) {
      const sessionId = cleanTsvField(row[c.session_id ?? 0]);
      const seq = cleanTsvField(row[c.seq ?? 1]);
      const uri = cleanTsvField(row[c.spotify_uri ?? 7]);
      const itemName = cleanTsvField(row[c.item_name ?? 8]);
      const creatorName = cleanTsvField(row[c.creator_name ?? 9]);
      const collectionName = cleanTsvField(row[c.collection_name ?? 10]);
      const durRaw = cleanTsvField(row[c.item_duration_ms ?? 12]);
      const durationMs = durRaw !== null && Number.isFinite(Number(durRaw)) && Number(durRaw) > 0
        ? Number(durRaw)
        : undefined;

      const meta: IObserverEventMeta = { uri, itemName, creatorName, collectionName, durationMs };
      if (sessionId && seq) {
        eventBySessionSeq.set(`${sessionId}::${seq}`, meta);
      }
      if (uri && itemName && creatorName) {
        const existing = eventMetaByUri.get(uri);
        if (!existing || (!existing.durationMs && durationMs)) {
          eventMetaByUri.set(uri, meta);
        }
      }
    }
  }

  // Map play_id -> best metadata from latest-reconstructed-events
  const metaByPlayId = new Map<string, IObserverEventMeta>();
  const obsEvidencePath = path.join(dirPath, 'observer-playback-evidence.txt');
  if (existsSync(obsEvidencePath)) {
    sourcesRead.push(obsEvidencePath);
    const { columns, rows } = parseTsvSection(
      readFileSync(obsEvidencePath, 'utf8'),
      'latest-reconstructed-events',
    );
    const c = colIndexMap(columns);
    for (const row of rows) {
      const playId = cleanTsvField(row[c.play_id ?? 1]);
      const captureId = cleanTsvField(row[c.capture_id ?? 2]);
      const seq = cleanTsvField(row[c.seq ?? 3]);
      if (!playId || !captureId || !seq) continue;
      const meta = eventBySessionSeq.get(`${captureId}::${seq}`);
      if (meta && (meta.itemName || meta.creatorName)) {
        const existing = metaByPlayId.get(playId);
        if (!existing || (!existing.creatorName && meta.creatorName) || (!existing.durationMs && meta.durationMs)) {
          metaByPlayId.set(playId, meta);
        }
      }
    }
  }

  // 4. Load Observer reconstructed plays
  const obsPlaysPath = path.join(dirPath, 'observer-reconstructed-plays.txt');
  if (existsSync(obsPlaysPath)) {
    sourcesRead.push(obsPlaysPath);
    const { columns, rows } = parseTsvSection(
      readFileSync(obsPlaysPath, 'utf8'),
      'latest-reconstructed-plays',
    );
    const c = colIndexMap(columns);
    for (const row of rows) {
      const playId = cleanTsvField(row[c.play_id ?? 0]);
      const startedAt = parseTimestampMs(cleanTsvField(row[c.started_at ?? 9]));
      const endedAt = parseTimestampMs(cleanTsvField(row[c.ended_at ?? 10]));
      const tsMs = endedAt ?? startedAt;
      const listenedMs = Number(cleanTsvField(row[c.listened_ms ?? 11]) ?? '0');
      const contentType = (cleanTsvField(row[c.content_type ?? 13]) ?? '').toLowerCase();
      const uri = cleanTsvField(row[c.spotify_uri ?? 14]);
      if (tsMs === null || !uri || !Number.isFinite(listenedMs)) {
        skippedRows += 1;
        continue;
      }

      const playMeta = playId ? metaByPlayId.get(playId) : undefined;
      const uriMeta = eventMetaByUri.get(uri);
      const catMeta = catalogByUri.get(uri);

      const directItem = cleanTsvField(row[c.item_name ?? 15]);
      const directCreator = cleanTsvField(row[c.creator_name ?? 16]);
      const directCollection = cleanTsvField(row[c.collection_name ?? 17]);
      const directDurRaw = cleanTsvField(row[c.item_duration_ms ?? 29]);
      const directDur = directDurRaw !== null && Number(directDurRaw) > 0 ? Number(directDurRaw) : undefined;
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
        const album = directCollection ?? playMeta?.collectionName ?? uriMeta?.collectionName ?? catMeta?.albumName ?? undefined;
        if (!title || !artist) {
          skippedRows += 1;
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
          skippedRows += 1;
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
        skippedRows += 1;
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
      skippedRows,
    },
  };
}

/**
 * Ingests raw Spotify Extended Streaming History JSON files (`endsong_*.json`,
 * `Streaming_History_Audio_*.json`) from a directory or single file.
 */
export function ingestSpotifyHistoryJson(inputPath: string): IIngestedDataset {
  const music: IMusicInteraction[] = [];
  const podcast: IPodcastInteraction[] = [];
  const sourcesRead: string[] = [];
  let archiveMusicCount = 0;
  let archivePodcastCount = 0;
  let skippedRows = 0;

  const files: string[] = [];
  const stat = statSync(inputPath);
  if (stat.isFile()) {
    files.push(inputPath);
  } else {
    for (const name of readdirSync(inputPath).sort()) {
      if (name.toLowerCase().endsWith('.json')) {
        files.push(path.join(inputPath, name));
      }
    }
  }

  for (const filePath of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    sourcesRead.push(filePath);

    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') {
        skippedRows += 1;
        continue;
      }
      const r = raw as Record<string, unknown>;
      const tsStr = typeof r.ts === 'string' ? r.ts : null;
      const tsMs = parseTimestampMs(tsStr);
      const msPlayed = typeof r.ms_played === 'number' ? r.ms_played : Number(r.ms_played ?? 0);
      if (tsMs === null || !Number.isFinite(msPlayed)) {
        skippedRows += 1;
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
        music.push({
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
        archiveMusicCount += 1;
      } else if (showName && (episodeUri || episodeName)) {
        podcast.push({
          timestampMs: tsMs,
          uri: episodeUri ?? `episode:${showName}:${episodeName ?? tsMs}`,
          episodeTitle: episodeName ?? 'Untitled Episode',
          showName,
          msPlayed: Math.max(0, msPlayed),
          reasonStart,
          reasonEnd,
          source: 'archive',
        });
        archivePodcastCount += 1;
      } else {
        skippedRows += 1;
      }
    }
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
      skippedRows,
    },
  };
}

/**
 * Auto-detects snapshot TSV directories and/or raw Spotify history JSON files across
 * one or more input paths and merges them cleanly.
 */
export function ingestListeningPaths(paths: string[]): IIngestedDataset {
  const music: IMusicInteraction[] = [];
  const podcast: IPodcastInteraction[] = [];
  const sourcesRead: string[] = [];
  let archiveMusicCount = 0;
  let observerMusicCount = 0;
  let archivePodcastCount = 0;
  let observerPodcastCount = 0;
  let skippedRows = 0;

  for (const inputPath of paths) {
    if (!existsSync(inputPath)) {
      throw new Error(`Listening data path does not exist: ${inputPath}`);
    }
    const stat = statSync(inputPath);
    let partial: IIngestedDataset;

    if (stat.isDirectory() && (
      existsSync(path.join(inputPath, 'historical-item-catalog.txt')) ||
      existsSync(path.join(inputPath, 'observer-reconstructed-plays.txt'))
    )) {
      partial = ingestSnapshotTsvDirectory(inputPath);
    } else {
      partial = ingestSpotifyHistoryJson(inputPath);
    }

    for (const item of partial.music) music.push(item);
    for (const item of partial.podcast) podcast.push(item);
    for (const src of partial.summary.sourcesRead) sourcesRead.push(src);
    archiveMusicCount += partial.summary.archiveMusicCount;
    observerMusicCount += partial.summary.observerMusicCount;
    archivePodcastCount += partial.summary.archivePodcastCount;
    observerPodcastCount += partial.summary.observerPodcastCount;
    skippedRows += partial.summary.skippedRows;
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
      skippedRows,
    },
  };
}
