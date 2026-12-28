import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { HistoryStore, type IHistoryTrack } from '../src/history/store.js';

interface IBenchmarkResult {
  operation: string;
  iterations: number;
  p50Ms: number;
  p95Ms: number;
  peakHeapUsedMb: number;
}

const EVENT_COUNT = 100_000;
const STATUS_ITERATIONS = 25;
const QUERY_ITERATIONS = 15;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

async function measure(operation: string, iterations: number, fn: () => Promise<unknown>): Promise<IBenchmarkResult> {
  const durations: number[] = [];
  let peakHeapUsed = process.memoryUsage().heapUsed;

  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    const elapsed = performance.now() - start;
    durations.push(elapsed);
    const currentHeap = process.memoryUsage().heapUsed;
    if (currentHeap > peakHeapUsed) peakHeapUsed = currentHeap;
  }

  durations.sort((a, b) => a - b);
  return {
    operation,
    iterations,
    p50Ms: round(percentile(durations, 50)),
    p95Ms: round(percentile(durations, 95)),
    peakHeapUsedMb: round(peakHeapUsed / (1024 * 1024)),
  };
}

function generateEvents(count: number): Array<Record<string, unknown>> {
  const baseTime = Date.parse('2020-01-01T00:00:00.000Z');
  const events: Array<Record<string, unknown>> = new Array(count);
  for (let i = 0; i < count; i++) {
    const artistIdx = i % 250;
    const trackIdx = i % 2000;
    events[i] = {
      ts: new Date(baseTime + i * 60_000).toISOString(),
      ms_played: 30_000 + (i % 240) * 1000,
      master_metadata_track_name: `Track ${trackIdx}`,
      master_metadata_album_artist_name: `Artist ${artistIdx}`,
      spotify_track_uri: `spotify:track:trk${String(trackIdx).padStart(19, '0')}`,
      skipped: i % 7 === 0,
    };
  }
  return events;
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'curator-history-bench-'));
  try {
    const exportDir = join(root, 'export');
    const dataDir = join(root, 'data');
    await mkdir(exportDir, { recursive: true });

    const events = generateEvents(EVENT_COUNT);
    await writeFile(join(exportDir, 'Streaming_History_Audio_0.json'), JSON.stringify(events), 'utf8');

    const importStore = new HistoryStore(dataDir);
    const importStart = performance.now();
    const imported = await importStore.importFolder(exportDir);
    const importMs = round(performance.now() - importStart);

    const candidateTracks: IHistoryTrack[] = Array.from({ length: 10 }, (_, idx) => ({
      uri: `spotify:track:trk${String(idx * 17).padStart(19, '0')}`,
      name: `Track ${idx * 17}`,
      artists: [`Artist ${(idx * 17) % 250}`],
    }));

    // Use fresh HistoryStore instances per operation to isolate cold + warm behavior.
    const statusStore = new HistoryStore(dataDir);
    const statusResult = await measure('status()', STATUS_ITERATIONS, () => statusStore.status());

    const profileStore = new HistoryStore(dataDir);
    const profileResult = await measure('profile()', QUERY_ITERATIONS, () =>
      profileStore.profile({ artist: 'Artist 42', limit: 30 }),
    );

    const checkStore = new HistoryStore(dataDir);
    const checkResult = await measure('checkTracks()', QUERY_ITERATIONS, () =>
      checkStore.checkTracks(candidateTracks),
    );

    const summary = {
      eventCount: imported.eventCount,
      importMs,
      results: [statusResult, profileResult, checkResult],
    };

    console.log(`HistoryStore Benchmark (${imported.eventCount.toLocaleString()} events, import: ${importMs} ms)`);
    console.table(summary.results);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
