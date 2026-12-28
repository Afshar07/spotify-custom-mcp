#!/usr/bin/env node
// Before-and-after event-loop delay benchmark for V3 history ingestion and EngineProfileStore.
// Uses `node:perf_hooks` `monitorEventLoopDelay` to record p50, p95, and max event-loop lag
// during multi-file ingestion, profile save, and cold profile load operations.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { ingestListeningPaths } from '../src/recommendation/v3/ingest.js';
import { buildEngineProfileV3 } from '../src/recommendation/v3/profile-io.js';
import { EngineProfileStore } from '../src/recommendation/v3/profile-store.js';

interface IBenchmarkMetrics {
  iterations: number;
  wallTotalMs: number;
  wallAvgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
  timerTicksDuringWork: number;
}

function nsToMs(ns: number): number {
  return Math.round((ns / 1e6) * 1000) / 1000;
}

async function measureEventLoopDelay(
  iterations: number,
  fn: () => Promise<void> | void,
): Promise<IBenchmarkMetrics> {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let timerTicksDuringWork = 0;

  // Let any prior microtasks/timers settle before starting measurement.
  await new Promise((resolve) => setTimeout(resolve, 10));

  histogram.enable();
  const ticker = setInterval(() => {
    timerTicksDuringWork += 1;
  }, 1);

  const start = performance.now();
  try {
    for (let i = 0; i < iterations; i += 1) {
      await fn();
      // Yield briefly between iterations so the monitor captures post-op delay cleanly.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  } finally {
    const wallTotalMs = performance.now() - start;
    clearInterval(ticker);
    histogram.disable();
    return {
      iterations,
      wallTotalMs: Math.round(wallTotalMs * 100) / 100,
      wallAvgMs: Math.round((wallTotalMs / iterations) * 100) / 100,
      p50Ms: nsToMs(histogram.percentile(50)),
      p95Ms: nsToMs(histogram.percentile(95)),
      maxMs: nsToMs(histogram.max),
      meanMs: nsToMs(histogram.mean),
      timerTicksDuringWork,
    };
  }
}

async function createMultiFileFixtures(rootDir: string): Promise<{ tsvDir: string; jsonDir: string }> {
  const tsvDir = path.join(rootDir, 'tsv-snapshot');
  const jsonDir = path.join(rootDir, 'json-history');
  await mkdir(tsvDir, { recursive: true });
  await mkdir(jsonDir, { recursive: true });

  const trackCount = 600;
  const catalogLines: string[] = [
    'item_id\tmaster_metadata_track_name\tmaster_metadata_album_artist_name\tmaster_metadata_album_album_name\tspotify_track_uri\tepisode_name\tepisode_show_name\tspotify_episode_uri',
  ];
  for (let i = 0; i < trackCount; i += 1) {
    const artistIdx = i % 60;
    const albumIdx = i % 120;
    catalogLines.push(
      `item_${i}\tTrack ${i}\tArtist ${artistIdx}\tAlbum ${albumIdx}\tspotify:track:trk${String(i).padStart(6, '0')}\t\\N\t\\N\t\\N`,
    );
  }
  await writeFile(path.join(tsvDir, 'historical-item-catalog.txt'), catalogLines.join('\n'), 'utf8');

  const years = 12;
  const rowsPerYear = 2_000;
  for (let y = 0; y < years; y += 1) {
    const year = 2015 + y;
    const lines: string[] = [
      'item_id\tts\tms_played\tplatform\tconn_country\treason_start\treason_end\tshuffle\tskipped',
    ];
    for (let r = 0; r < rowsPerYear; r += 1) {
      const itemIdx = (y * 97 + r) % trackCount;
      const month = String((r % 12) + 1).padStart(2, '0');
      const day = String((r % 28) + 1).padStart(2, '0');
      const hour = String((r + y) % 24).padStart(2, '0');
      const minute = String(r % 60).padStart(2, '0');
      lines.push(
        `item_${itemIdx}\t${year}-${month}-${day}T${hour}:${minute}:00Z\t${180_000 + (r % 90_000)}\tandroid\tUS\ttrackdone\ttrackdone\tfalse\tfalse`,
      );
    }
    await writeFile(path.join(tsvDir, `history-${year}.txt`), lines.join('\n'), 'utf8');
  }

  const jsonFiles = 12;
  const recordsPerFile = 2_000;
  for (let f = 0; f < jsonFiles; f += 1) {
    const records: Array<Record<string, unknown>> = [];
    const year = 2015 + f;
    for (let r = 0; r < recordsPerFile; r += 1) {
      const itemIdx = (f * 53 + r) % trackCount;
      const artistIdx = itemIdx % 60;
      const month = String((r % 12) + 1).padStart(2, '0');
      const day = String((r % 28) + 1).padStart(2, '0');
      const hour = String((r + f) % 24).padStart(2, '0');
      const minute = String(r % 60).padStart(2, '0');
      records.push({
        ts: `${year}-${month}-${day}T${hour}:${minute}:30Z`,
        ms_played: 190_000 + (r % 60_000),
        master_metadata_track_name: `Track ${itemIdx}`,
        master_metadata_album_artist_name: `Artist ${artistIdx}`,
        master_metadata_album_album_name: `Album ${itemIdx % 120}`,
        spotify_track_uri: `spotify:track:trk${String(itemIdx).padStart(6, '0')}`,
        reason_start: 'trackdone',
        reason_end: 'trackdone',
        shuffle: false,
        skipped: false,
      });
    }
    await writeFile(
      path.join(jsonDir, `Streaming_History_Audio_${String(f).padStart(2, '0')}.json`),
      JSON.stringify(records),
      'utf8',
    );
  }

  return { tsvDir, jsonDir };
}

async function main(): Promise<void> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'spotify-v3-bench-'));
  try {
    const { tsvDir, jsonDir } = await createMultiFileFixtures(tempRoot);
    const profilePath = path.join(tempRoot, 'engine-profile-v3.json');

    // Warm up once to build a realistic profile for save/load benchmarks.
    const initialDataset = await ingestListeningPaths([tsvDir, jsonDir]);
    const profile = buildEngineProfileV3(initialDataset.music, initialDataset.podcast, { timeZone: 'UTC' });
    const store = new EngineProfileStore(profilePath);
    await store.save(profile, { enforceWorkerLimit: true });

    const ingestMetrics = await measureEventLoopDelay(3, async () => {
      await ingestListeningPaths([tsvDir, jsonDir]);
    });

    const saveMetrics = await measureEventLoopDelay(5, async () => {
      await store.save(profile, { enforceWorkerLimit: true });
    });

    const coldLoadMetrics = await measureEventLoopDelay(10, async () => {
      const freshStore = new EngineProfileStore(profilePath);
      await freshStore.load();
    });

    console.log(
      JSON.stringify(
        {
          datasetCounts: {
            sourcesRead: initialDataset.summary.sourcesRead.length,
            archiveMusicCount: initialDataset.summary.archiveMusicCount,
          },
          benchmarks: {
            ingestMultiFile: ingestMetrics,
            profileSave: saveMetrics,
            profileColdLoad: coldLoadMetrics,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

await main();
