import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface HistorySignal {
  atMs: number;
  uri: string;
  artist: string;
  signal: number;
}

// Match HistoryStore's extracted audio files and selected music fields. Its
// importFolder writes a persistent personal index, which replay must avoid.
export function readHistory(directory: string): HistorySignal[] {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(file => file.isFile() && /^(?:Streaming_History_Audio.*|endsong(?:_\d+)?)\.json$/i.test(file.name))
    .map(file => file.name).sort();
  if (!files.length) throw new Error('No extracted Spotify audio history files found');
  const seen = new Set<string>();
  const events: HistorySignal[] = [];
  for (const file of files) {
    const rows: unknown = JSON.parse(readFileSync(join(directory, file), 'utf8'));
    if (!Array.isArray(rows)) throw new Error('Expected a history array');
    for (const row of rows) {
      if (!row || typeof row.ts !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(row.ts)) continue;
      const atMs = Date.parse(row.ts);
      const uri = row.spotify_track_uri;
      const artist = row.master_metadata_album_artist_name;
      if (!Number.isFinite(atMs) || typeof uri !== 'string' || !/^spotify:track:[a-zA-Z0-9]+$/.test(uri)
        || typeof artist !== 'string' || !artist.trim() || typeof row.master_metadata_track_name !== 'string'
        || !row.master_metadata_track_name.trim() || !Number.isFinite(row.ms_played) || row.ms_played < 0) continue;
      const signal = row.skipped === true ? -1 : row.skipped === false && row.ms_played >= 30_000 ? 1 : 0;
      if (!signal) continue;
      const key = JSON.stringify([atMs, uri, artist, row.ms_played, signal]);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ atMs, uri, artist, signal });
    }
  }
  return events.sort((a, b) => a.atMs - b.atMs);
}

export interface Prior { sum: number; count: number }

export function addSignal(map: Map<string, Prior>, key: string, signal: number) {
  const prior = map.get(key) ?? { sum: 0, count: 0 };
  prior.sum += signal;
  prior.count++;
  map.set(key, prior);
}
