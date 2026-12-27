#!/usr/bin/env node
// CLI runner for the isolated V4 Adaptive Listening Engine experiments.
// Usage:
//   Real snapshot:     npx tsx experiments/session-analytics/src/v4/v4-experiment-cli.ts --input experiments/session-analytics/data/snapshot-2026-12-26 --out /tmp/v4-report.json
//   Synthetic dry-run: npx tsx experiments/session-analytics/src/v4/v4-experiment-cli.ts --synthetic

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ingestListeningPaths } from '../../../../src/recommendation/v3/ingest.js';
import type {
  IMusicInteraction,
  IPodcastInteraction,
} from '../../../../src/recommendation/v3/types.js';
import { runV4RollingOriginEvaluation } from './evaluation-harness.js';

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a realistic multi-year synthetic listening dataset with mood clusters,
 * sequential artist/track transitions, circadian patterns, intentional vs shuffle skips,
 * interruption events, rediscovery waves, and bilingual podcast shows/episodes.
 * Used strictly for automated testing and pipeline dry-run verification — NEVER for
 * production promotion decisions.
 */
export function generateRealisticSyntheticDataset(seed = 2026): {
  music: IMusicInteraction[];
  podcast: IPodcastInteraction[];
} {
  const rng = createRng(seed);

  const clusters = [
    {
      name: 'persian_hiphop',
      peakHour: 21,
      artists: ['Yas', 'Bahram', 'Sorena', 'Shayea', 'Hichkas', 'Ho3ein'],
    },
    {
      name: 'alt_rock_grunge',
      peakHour: 15,
      artists: ['Nirvana', 'Radiohead', 'Soundgarden', 'Pearl Jam', 'Alice In Chains', 'Deftones'],
    },
    {
      name: 'electronic_focus',
      peakHour: 10,
      artists: ['Bicep', 'Four Tet', 'Bonobo', 'Tycho', 'Rival Consoles', 'Floating Points'],
    },
    {
      name: 'ambient_night',
      peakHour: 1,
      artists: ['Nils Frahm', 'Olafur Arnalds', 'Max Richter', 'Brian Eno', 'Hammock'],
    },
  ];

  interface ITrackDef {
    uri: string;
    title: string;
    artist: string;
    clusterIdx: number;
    artistIdx: number;
    trackIdx: number;
    durationMs: number;
    inherentQuality: number;
  }

  const tracksByCluster: ITrackDef[][] = clusters.map(() => []);
  let trackCounter = 0;
  for (let c = 0; c < clusters.length; c += 1) {
    const cl = clusters[c]!;
    for (let a = 0; a < cl.artists.length; a += 1) {
      const artist = cl.artists[a]!;
      for (let t = 0; t < 12; t += 1) {
        trackCounter += 1;
        const id = String(trackCounter).padStart(22, '0');
        tracksByCluster[c]!.push({
          uri: `spotify:track:${id}`,
          title: `${artist} Track ${t + 1}`,
          artist,
          clusterIdx: c,
          artistIdx: a,
          trackIdx: t,
          durationMs: 185_000 + Math.floor(rng() * 90_000),
          inherentQuality: t < 4 ? 0.85 : t < 8 ? 0.55 : 0.25,
        });
      }
    }
  }

  const music: IMusicInteraction[] = [];
  const startMs = Date.parse('2025-01-01T08:00:00Z');
  const totalSessions = 340;

  for (let s = 0; s < totalSessions; s += 1) {
    const isObserver = s >= 310;
    const dayOffset = isObserver ? 698 + (s - 310) * 0.9 : s * 2.05;
    // Shift taste wave toward alt_rock_grunge in later sessions
    const r = rng();
    const clusterIdx =
      s > 250 && r < 0.45
        ? 1
        : r < 0.32
          ? 0
          : r < 0.58
            ? 1
            : r < 0.82
              ? 2
              : 3;
    const cl = clusters[clusterIdx]!;
    const pool = tracksByCluster[clusterIdx]!;
    const hour = (cl.peakHour + Math.floor((rng() - 0.5) * 4) + 24) % 24;
    let ts = startMs + Math.floor(dayOffset) * 86_400_000 + hour * 3_600_000;

    // Sequential walk inside the chosen cluster (strong next-track & next-artist transitions!)
    let curArtistIdx = Math.floor(rng() * cl.artists.length);
    let curTrackIdx = Math.floor(rng() * 6);
    const sessionLen = 6 + Math.floor(rng() * 6);

    for (let step = 0; step < sessionLen; step += 1) {
      // Transition: 55% stay same artist next track, 35% move to adjacent artist, 10% jump
      const tr = rng();
      if (step > 0) {
        if (tr < 0.55) {
          curTrackIdx = (curTrackIdx + 1) % 12;
        } else if (tr < 0.9) {
          curArtistIdx = (curArtistIdx + 1) % cl.artists.length;
          curTrackIdx = Math.floor(rng() * 5);
        } else {
          curTrackIdx = Math.floor(rng() * 12);
        }
      }

      const track = pool[curArtistIdx * 12 + curTrackIdx]!;
      const roll = rng();
      const isShuffle = rng() < 0.35;
      const isInterrupt = step === sessionLen - 1 && rng() < 0.25;

      let msPlayed = track.durationMs;
      let reasonStart = step === 0 ? 'clickrow' : isShuffle ? 'trackdone' : 'trackdone';
      let reasonEnd = 'trackdone';
      let skipped = false;

      if (isInterrupt) {
        msPlayed = 11_000;
        reasonEnd = 'logout';
        skipped = false;
      } else if (roll > track.inherentQuality + 0.12) {
        msPlayed = 8_000 + Math.floor(rng() * 14_000);
        reasonEnd = 'fwdbtn';
        skipped = true;
      } else if (roll < 0.2 && !isShuffle) {
        reasonStart = 'clickrow';
      }

      music.push({
        timestampMs: ts,
        uri: track.uri,
        title: track.title,
        artist: track.artist,
        durationMs: track.durationMs,
        msPlayed,
        reasonStart,
        reasonEnd,
        shuffle: isShuffle,
        skipped,
        source: isObserver ? 'observer' : 'archive',
      });
      ts += Math.max(30_000, msPlayed + 10_000);
    }
  }

  // Realistic bilingual podcast shows & multi-session episodes
  const shows = [
    { name: 'Bplus Podcast', topics: ['books', 'psychology', 'history'], dur: 2_700_000, weight: 0.42 },
    { name: 'Channel B', topics: ['true', 'story', 'journalism'], dur: 3_300_000, weight: 0.26 },
    { name: 'Lex Fridman Podcast', topics: ['ai', 'science', 'engineering'], dur: 4_800_000, weight: 0.2 },
    { name: 'Hardcore History', topics: ['history', 'empire', 'war'], dur: 5_400_000, weight: 0.12 },
  ];

  const podcast: IPodcastInteraction[] = [];
  let epCounter = 0;
  for (let i = 0; i < 95; i += 1) {
    const isObserver = i >= 82;
    const r = rng();
    const showIdx = r < 0.42 ? 0 : r < 0.68 ? 1 : r < 0.88 ? 2 : 3;
    const sh = shows[showIdx]!;
    epCounter += 1;
    const epUri = `spotify:episode:${String(epCounter).padStart(22, '0')}`;
    const epTitle = `${sh.name} Ep ${epCounter}: ${sh.topics[epCounter % sh.topics.length]}`;
    const dayOffset = isObserver ? 700 + (i - 82) * 2.1 : i * 7.8;
    const ts = startMs + Math.floor(dayOffset) * 86_400_000 + 18 * 3_600_000;

    // 45% multi-session resumed episode
    if (rng() < 0.45) {
      podcast.push({
        timestampMs: ts,
        uri: epUri,
        episodeTitle: epTitle,
        showName: sh.name,
        durationMs: sh.dur,
        msPlayed: Math.floor(sh.dur * 0.42),
        source: isObserver ? 'observer' : 'archive',
      });
      podcast.push({
        timestampMs: ts + 86_400_000,
        uri: epUri,
        episodeTitle: epTitle,
        showName: sh.name,
        durationMs: sh.dur,
        msPlayed: Math.floor(sh.dur * 0.56),
        source: isObserver ? 'observer' : 'archive',
      });
    } else {
      podcast.push({
        timestampMs: ts,
        uri: epUri,
        episodeTitle: epTitle,
        showName: sh.name,
        durationMs: sh.dur,
        msPlayed: Math.floor(sh.dur * 0.92),
        source: isObserver ? 'observer' : 'archive',
      });
    }
  }

  return { music, podcast };
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const useSynthetic = args.includes('--synthetic');
  const inputDir =
    getArg(args, '--input') ?? 'experiments/session-analytics/data/snapshot-2026-12-26';
  const timeZone = getArg(args, '--tz') ?? 'Asia/Tehran';
  const outPath = getArg(args, '--out');

  let music: IMusicInteraction[];
  let podcast: IPodcastInteraction[];
  let datasetKind: 'real_snapshot' | 'synthetic_dry_run';

  if (useSynthetic) {
    const syn = generateRealisticSyntheticDataset(2026);
    music = syn.music;
    podcast = syn.podcast;
    datasetKind = 'synthetic_dry_run';
  } else {
    if (!existsSync(inputDir)) {
      console.error(
        `Real snapshot directory not found at "${inputDir}". Re-attach your local snapshot or pass --synthetic for a dry-run.`,
      );
      process.exit(1);
    }
    const ingested = ingestListeningPaths([inputDir]);
    music = ingested.music;
    podcast = ingested.podcast;
    datasetKind = 'real_snapshot';
  }

  const report = runV4RollingOriginEvaluation(music, podcast, {
    datasetKind,
    timeZone,
    numFolds: useSynthetic ? 3 : 4,
    maxEvalSessionsPerFold: useSynthetic ? 40 : 120,
    maxTrainGbdtGroups: useSynthetic ? 140 : 320,
  });

  const json = JSON.stringify(report, null, 2);
  if (outPath) {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, json, 'utf8');
  }
  console.log(json);
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('v4-experiment-cli.ts');
if (isEntryPoint) {
  main();
}
