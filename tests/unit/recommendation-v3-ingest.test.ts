import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ingestListeningPaths,
  parseTimestampMs,
  parseTsvLine,
  parseTsvSection,
} from '../../src/recommendation/v3/ingest.js';

let tempDir: string | null = null;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('V3 ingestion timestamp parsing & RFC-4180 TSV handling', () => {
  it('parses PostgreSQL and ISO-8601 timestamps with short/long timezone offsets and rejects invalid ones', () => {
    expect(parseTimestampMs('2026-12-01 16:03:51.226+00')).toBe(Date.parse('2026-12-01T16:03:51.226Z'));
    expect(parseTimestampMs('2026-12-01 16:03:51.226789+00')).toBe(Date.parse('2026-12-01T16:03:51.226Z'));
    expect(parseTimestampMs('2026-12-01 11:03:51-05')).toBe(Date.parse('2026-12-01T16:03:51.000Z'));
    expect(parseTimestampMs('2026-12-01 19:33:51+0330')).toBe(Date.parse('2026-12-01T16:03:51.000Z'));
    expect(parseTimestampMs('2026-12-01T19:33:51.5+03:30')).toBe(Date.parse('2026-12-01T16:03:51.500Z'));
    expect(parseTimestampMs('2026-12-01T16:03:51Z')).toBe(Date.parse('2026-12-01T16:03:51.000Z'));

    // Reject malformed offsets, out-of-range offsets, and garbage strings
    expect(parseTimestampMs('2026-12-01 16:03:51+25:00')).toBeNull();
    expect(parseTimestampMs('2026-12-01 16:03:51+00:99')).toBeNull();
    expect(parseTimestampMs('2026-12-01 16:03:51+0')).toBeNull();
    expect(parseTimestampMs('')).toBeNull();
    expect(parseTimestampMs('\\N')).toBeNull();
    expect(parseTimestampMs('not-a-timestamp')).toBeNull();
  });

  it('parses RFC-4180 quoted TSV fields with escaped quotes, embedded tabs, multiline values, and \\N nulls', () => {
    expect(parseTsvLine('a\t"hello ""world"""\t"col\twith\ttab"\t\\N')).toEqual([
      'a',
      'hello "world"',
      'col\twith\ttab',
      '\\N',
    ]);

    const tsv = [
      'id\ttitle\tcreator',
      '1\t"Track ""Live""\tRemix"\tArtist A',
      '2\t"Line 1\nLine 2"\t\\N',
    ].join('\r\n');

    const parsed = parseTsvSection(tsv, null);
    expect(parsed.columns).toEqual(['id', 'title', 'creator']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual(['1', 'Track "Live"\tRemix', 'Artist A']);
    expect(parsed.rows[1]).toEqual(['2', 'Line 1\nLine 2', '\\N']);
  });

  it('recovers PostgreSQL-timestamped Observer music and podcast plays and classifies skipped local-file rows precisely', () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-ingest-'));
    const snapDir = path.join(tempDir, 'snapshot');
    mkdirSync(snapDir, { recursive: true });

    const eventsTsv = [
      '### observer-events',
      'session_id\tseq\tobserved_at\tevent_type\tspotify_uri\titem_name\tcreator_name\tcollection_name\titem_duration_ms',
      '10\t1\t2026-12-01 16:03:51.226+00\ttrack_changed\tspotify:track:obsTrack1\t"Neon ""Pulse"""\tSynth Alpha\tNight Album\t215000',
      '10\t2\t2026-12-01 17:32:24.990+00\tepisode_changed\tspotify:episode:obsEp1\t"Scaling\tSystems"\tSystems Craft\tSystems Craft\t2700000',
    ].join('\n');

    const playsTsv = [
      '### latest-reconstructed-plays',
      'play_id\tsession_id\tstarted_at\tended_at\tlistened_ms\tcontent_type\tspotify_uri\titem_name\tcreator_name\tplay_outcome\treason_end\tskipped',
      '101\t10\t2026-12-01 16:03:51.226+00\t2026-12-01 16:07:20.000+00\t208000\tmusic\tspotify:track:obsTrack1\t"Neon ""Pulse"""\tSynth Alpha\tcompleted\ttrackdone\tfalse',
      '102\t10\t2026-12-01 17:32:24.990+00\t2026-12-01 17:52:24.990+00\t1200000\tpodcast\tspotify:episode:obsEp1\t"Scaling\tSystems"\tSystems Craft\t\\N\t\\N\t\\N',
      '103\t10\t2026-12-02 10:00:00.000+00\t2026-12-02 10:04:00.000+00\t240000\tmusic\tspotify:local:::Local%20Song:240\tLocal Song\t\\N\t\\N\t\\N\t\\N',
      '104\t10\t2026-12-02 10:00:00+25:00\t\\N\t180000\tmusic\tspotify:track:badTsTrack\tBad Time\tArtist Z\t\\N\t\\N\t\\N',
    ].join('\n');

    writeFileSync(path.join(snapDir, 'observer-events.txt'), eventsTsv, 'utf8');
    writeFileSync(path.join(snapDir, 'observer-reconstructed-plays.txt'), playsTsv, 'utf8');

    const result = ingestListeningPaths([snapDir]);

    expect(result.summary.observerMusicCount).toBe(1);
    expect(result.summary.observerPodcastCount).toBe(1);
    expect(result.summary.skippedRows).toBe(2);
    expect(result.summary.failureReasons).toEqual({
      observer_local_file_missing_artist: 1,
      observer_invalid_timestamp: 1,
    });
    expect(result.summary.failureSamples).toHaveLength(2);
    expect(result.music[0]!.title).toBe('Neon "Pulse"');
    expect(result.music[0]!.album).toBe('Night Album');
    expect(result.music[0]!.durationMs).toBe(215_000);
    expect(result.music[0]!.timestampMs).toBe(Date.parse('2026-12-01T16:07:20.000Z'));
    expect(result.podcast[0]!.episodeTitle).toBe('Scaling\tSystems');
    expect(result.podcast[0]!.durationMs).toBe(2_700_000);
    expect(result.podcast[0]!.timestampMs).toBe(Date.parse('2026-12-01T17:52:24.990Z'));
  });
});
