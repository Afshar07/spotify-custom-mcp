#!/usr/bin/env node
// CLI workbench for the V3 Adaptive Listening Engine (Music + Podcasts).
// Commands:
//   build      --input <dir> [--out <profile.json>] [--tz <IANA>]
//   eval       --input <dir> [--split <ISO>] [--tz <IANA>] [--out <report.json>]
//   recommend  --profile <profile.json> --domain <music|podcast> [--mode <mode>] [--limit <n>] [--query <text>] [--budget <min>] [--hour <0-23>] [--seed <artist>]

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runTemporalEvaluation } from './evaluate.js';
import { ingestListeningPaths } from './ingest.js';
import { rankMusicCandidates } from './music-ranker.js';
import { rankPodcastCandidates } from './podcast-ranker.js';
import { buildEngineProfileV3, summarizeTasteProfile } from './profile-io.js';
import { EngineProfileStore } from './profile-store.js';
import type {
  IMusicCandidate,
  IPodcastCandidate,
  TMusicRecommendationMode,
  TPodcastRecommendationMode,
} from './types.js';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function getMultiArg(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      out.push(args[i + 1]!);
    }
  }
  return out;
}

async function runBuild(args: string[]): Promise<void> {
  const inputs = getMultiArg(args, '--input');
  if (inputs.length === 0) {
    throw new Error(
      'Usage: build --input <dir> [--input <dir2>] [--out <profile.json>] [--tz <IANA>] [--allow-oversized-local]',
    );
  }
  const timeZone = getArg(args, '--tz') ?? 'Asia/Tehran';
  const outPath = getArg(args, '--out');
  const allowOversizedLocal = args.includes('--allow-oversized-local');

  const t0 = Date.now();
  const dataset = await ingestListeningPaths(inputs);
  const profile = buildEngineProfileV3(dataset.music, dataset.podcast, { timeZone });
  const store = new EngineProfileStore(outPath);
  const saved = await store.save(profile, { enforceWorkerLimit: !allowOversizedLocal });
  const elapsedMs = Date.now() - t0;

  const summary = summarizeTasteProfile(profile, 6);
  console.log(
    JSON.stringify(
      {
        status: 'ok',
        elapsedMs,
        profilePath: saved.path,
        profileSizeKB: Math.round(saved.bytes / 1024),
        profileSize: saved.size,
        ingestion: {
          sourcesRead: dataset.summary.sourcesRead.length,
          archiveMusic: dataset.summary.archiveMusicCount,
          observerMusic: dataset.summary.observerMusicCount,
          archivePodcast: dataset.summary.archivePodcastCount,
          observerPodcast: dataset.summary.observerPodcastCount,
          skippedRows: dataset.summary.skippedRows,
        },
        summary,
      },
      null,
      2,
    ),
  );
}

async function runEval(args: string[]): Promise<void> {
  const inputs = getMultiArg(args, '--input');
  if (inputs.length === 0) {
    throw new Error('Usage: eval --input <dir> [--split <ISO>] [--tz <IANA>] [--out <report.json>]');
  }
  const timeZone = getArg(args, '--tz') ?? 'Asia/Tehran';
  const splitIso = getArg(args, '--split');
  const splitTimestampMs = splitIso ? Date.parse(splitIso) : undefined;
  if (splitIso && !Number.isFinite(splitTimestampMs)) {
    throw new Error(`Invalid --split ISO date: ${splitIso}`);
  }
  const outPath = getArg(args, '--out');

  const dataset = await ingestListeningPaths(inputs);
  const report = runTemporalEvaluation(dataset.music, dataset.podcast, {
    splitTimestampMs,
    timeZone,
  });

  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
}

async function runRecommend(args: string[]): Promise<void> {
  const profilePath = getArg(args, '--profile');
  const domain = (getArg(args, '--domain') ?? 'music').toLowerCase();
  const limit = Number(getArg(args, '--limit') ?? '12');
  const query = getArg(args, '--query');
  const budgetStr = getArg(args, '--budget');
  const budgetMinutes = budgetStr ? Number(budgetStr) : undefined;
  const seedArtists = getMultiArg(args, '--seed');
  const hourStr = getArg(args, '--hour');

  const store = new EngineProfileStore(profilePath);
  const profile = await store.load();
  if (!profile) {
    throw new Error(`No V3 profile found at ${store.getPath()}. Run 'build' first.`);
  }

  let nowMs = profile.asOfMs + 3_600_000;
  if (hourStr !== undefined && Number.isFinite(Number(hourStr))) {
    const d = new Date(nowMs);
    // Approximate UTC shift for requested hour preview
    d.setUTCHours((Number(hourStr) + 24 - 3) % 24, 0, 0, 0);
    nowMs = d.getTime();
  }

  if (domain === 'podcast') {
    const mode = (getArg(args, '--mode') ?? 'auto') as TPodcastRecommendationMode;
    // Build candidate pool from profile episodes (including in-progress + representative show episodes)
    const candidates: IPodcastCandidate[] = Object.values(profile.podcast.episodes).map((ep) => ({
      uri: ep.uri,
      title: ep.title,
      showName: ep.showName,
      durationMs: ep.durationMs ?? Math.round((profile.podcast.shows[ep.showKey]?.typicalDurationMinutes ?? 35) * 60_000),
      releaseDate: new Date(ep.lastPlayedMs).toISOString().slice(0, 10),
      resumePositionMs: null,
      fullyPlayed: null,
    }));

    // Also synthesize one fresh unheard episode per known show so fresh/commute/discovery modes can preview show ranking
    for (const show of Object.values(profile.podcast.shows)) {
      if (show.totalHours < 0.15) continue;
      candidates.push({
        uri: `spotify:episode:fresh_${show.key}`,
        title: `New episode (${show.topTerms.slice(0, 3).map((t) => t.term).join(', ') || show.name})`,
        showName: show.name,
        durationMs: Math.round(show.typicalDurationMinutes * 60_000),
        releaseDate: new Date(nowMs - 3 * 86_400_000).toISOString().slice(0, 10),
        fullyPlayed: false,
        resumePositionMs: 0,
      });
    }

    const res = rankPodcastCandidates(profile, {
      candidates,
      mode,
      limit,
      nowMs,
      budgetMinutes,
      topicQuery: query,
    });
    console.log(
      JSON.stringify(
        {
          mode: res.mode,
          localHour: res.localHour,
          budgetMinutes: res.budgetMinutes,
          recommendations: res.recommendations.map((r) => ({
            rank: r.rank,
            show: r.candidate.showName,
            title: r.candidate.title,
            status: r.episodeStatus,
            completionPercent: r.completionPercent,
            remainingMinutes: r.remainingMinutes,
            bucket: r.bucket,
            score: r.score,
            primaryReason: r.primaryReason,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  // Music recommendation preview over the profile's catalog
  const mode = (getArg(args, '--mode') ?? 'adaptive') as TMusicRecommendationMode;
  const candidates: IMusicCandidate[] = Object.values(profile.music.tracks).map((t) => ({
    uri: t.uri,
    title: t.title,
    artist: t.artist,
    album: t.album,
    durationMs: t.durationMs,
  }));

  const res = rankMusicCandidates(profile, {
    candidates,
    mode,
    limit,
    nowMs,
    vibeQuery: query,
    seedArtists,
  });

  console.log(
    JSON.stringify(
      {
        mode: res.mode,
        localHour: res.localHour,
        shift: res.shift,
        recommendations: res.recommendations.map((r) => ({
          rank: r.rank,
          title: r.candidate.title,
          artist: r.candidate.artist,
          cluster: r.clusterLabel,
          banditArm: r.banditArm,
          score: r.score,
          primaryReason: r.primaryReason,
        })),
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  if (command === 'build') {
    await runBuild(rest);
  } else if (command === 'eval') {
    await runEval(rest);
  } else if (command === 'recommend') {
    await runRecommend(rest);
  } else {
    console.error('Usage: tsx src/recommendation/v3/cli.ts <build|eval|recommend> [options]');
    process.exitCode = 1;
  }
}

await main();
