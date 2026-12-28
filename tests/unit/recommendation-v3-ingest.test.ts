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

  it('recovers PostgreSQL-timestamped Observer music and podcast plays and classifies skipped local-file rows precisely', async () => {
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

    const result = await ingestListeningPaths([snapDir]);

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

  it('merges multi-file TSV and JSON histories in deterministic sorted filename order regardless of concurrency', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-ingest-order-'));
    const snapDir = path.join(tempDir, 'snapshot');
    const jsonDir = path.join(tempDir, 'json');
    mkdirSync(snapDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });

    writeFileSync(
      path.join(snapDir, 'historical-item-catalog.txt'),
      [
        'item_id\tmaster_metadata_track_name\tmaster_metadata_album_artist_name\tmaster_metadata_album_album_name\tspotify_track_uri\tepisode_name\tepisode_show_name\tspotify_episode_uri',
        '1\tTrack One\tArtist A\tAlbum 1\tspotify:track:t1\t\\N\t\\N\t\\N',
        '2\tTrack Two\tArtist B\tAlbum 2\tspotify:track:t2\t\\N\t\\N\t\\N',
      ].join('\n'),
      'utf8',
    );

    for (const year of [2020, 2021, 2022, 2023, 2024, 2025]) {
      const itemId = year % 2 === 0 ? '1' : '2';
      writeFileSync(
        path.join(snapDir, `history-${year}.txt`),
        [
          'item_id\tts\tms_played\tplatform\tconn_country\treason_start\treason_end\tshuffle\tskipped',
          `${itemId}\t${year}-05-01T12:00:00Z\t200000\tandroid\tUS\ttrackdone\ttrackdone\tfalse\tfalse`,
          `missing_${year}\t${year}-05-02T12:00:00Z\t150000\tandroid\tUS\ttrackdone\ttrackdone\tfalse\tfalse`,
        ].join('\n'),
        'utf8',
      );
    }

    for (let i = 0; i < 6; i += 1) {
      const filePath = path.join(jsonDir, `Streaming_History_Audio_${i}.json`);
      if (i === 2) {
        writeFileSync(filePath, '{not-valid-json', 'utf8');
      } else {
        writeFileSync(
          filePath,
          JSON.stringify([
            {
              ts: `2026-01-0${i + 1}T10:00:00Z`,
              ms_played: 180_000,
              master_metadata_track_name: `Json Track ${i}`,
              master_metadata_album_artist_name: `Json Artist ${i}`,
              spotify_track_uri: `spotify:track:j${i}`,
            },
            {
              ts: 'bad-ts',
              ms_played: 1000,
              master_metadata_track_name: 'Bad',
              master_metadata_album_artist_name: 'Bad',
              spotify_track_uri: 'spotify:track:bad',
            },
          ]),
          'utf8',
        );
      }
    }

    const sequential = await ingestListeningPaths([snapDir, jsonDir], { concurrency: 1 });
    const concurrent = await ingestListeningPaths([snapDir, jsonDir], { concurrency: 6 });

    expect(JSON.stringify(concurrent)).toBe(JSON.stringify(sequential));
    expect(concurrent.summary.sourcesRead.map((p) => path.basename(p))).toEqual([
      'historical-item-catalog.txt',
      'history-2020.txt',
      'history-2021.txt',
      'history-2022.txt',
      'history-2023.txt',
      'history-2024.txt',
      'history-2025.txt',
      'Streaming_History_Audio_0.json',
      'Streaming_History_Audio_1.json',
      'Streaming_History_Audio_3.json',
      'Streaming_History_Audio_4.json',
      'Streaming_History_Audio_5.json',
    ]);
    expect(concurrent.summary.failureSamples.map((s) => s.source)).toEqual([
      'history-2020.txt',
      'history-2021.txt',
      'history-2022.txt',
      'history-2023.txt',
      'history-2024.txt',
      'history-2025.txt',
      'Streaming_History_Audio_0.json',
      'Streaming_History_Audio_1.json',
      'Streaming_History_Audio_2.json',
      'Streaming_History_Audio_3.json',
      'Streaming_History_Audio_4.json',
      'Streaming_History_Audio_5.json',
    ]);
  });
});
