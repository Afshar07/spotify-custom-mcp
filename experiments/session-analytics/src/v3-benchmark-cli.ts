#!/usr/bin/env node
// Fair temporal benchmark comparing REAL V1 (ranking.ts + scoring.ts),
// REAL V2 (ranking-v2.ts + history-preferences.ts + scoring.ts, static & adaptOnShift),
// Popularity baseline, and V3 Adaptive Engine on identical candidate pools & context.
//
// Uses temporally separated windows:
//   1. Validation window (Archive): Train <= 2026-06-30, Evaluate Archive 2026-07-01 .. 2026-09-12
//   2. Final Test window (Observer): Train <= 2026-09-12, Evaluate Observer 2026-12-01 .. 2026-12-31
//   3. Optional combined post-June window with separate Archive & Observer metric slices.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  runCompactParityAudit,
  runTemporalEvaluation,
  type IExternalMusicRanker,
} from '../../../src/recommendation/v3/evaluate.ts';
import { ingestListeningPaths } from '../../../src/recommendation/v3/ingest.ts';
import { buildCanonicalTrackKey, splitArtistCredits } from '../../../src/recommendation/v3/normalize.ts';
import { buildEngineProfileV3 } from '../../../src/recommendation/v3/profile-io.ts';
import type { IMusicCandidate, IMusicInteraction, IMusicSessionEvent } from '../../../src/recommendation/v3/types.ts';
import type { CandidatePool, CandidateTrack } from './candidates.ts';
import {
  buildHistoryProfile,
  parseHistoryPlay,
  type IHistoryPlay,
} from './history-preferences.ts';
import { rankCandidates } from './ranking.ts';
import { rankCandidatesV2 } from './ranking-v2.ts';
import { score } from './scoring.ts';
import type { ListeningSession, PlaySegment } from './sessionize.ts';

const FIFTEEN_MIN_MS = 15 * 60_000;
const THIRTY_SEC_MS = 30_000;

/**
 * Converts normalized music interactions into REAL V1/V2 `ListeningSession[]` segments
 * preserving V1/V2's exact 15-minute silence split and completion/skip definitions.
 */
export function interactionsToRealSessions(interactions: IMusicInteraction[]): ListeningSession[] {
  const sorted = [...interactions].sort((a, b) => a.timestampMs - b.timestampMs);
  const sessions: ListeningSession[] = [];
  let current: ListeningSession | null = null;

  for (const ev of sorted) {
    const startMs = Math.max(0, ev.timestampMs - Math.max(0, ev.msPlayed));
    const endMs = ev.timestampMs;

    const reasonEnd = (ev.reasonEnd ?? '').toLowerCase();
    const isCompleted =
      (reasonEnd === 'trackdone' && ev.msPlayed >= THIRTY_SEC_MS) ||
      (ev.durationMs !== undefined && ev.durationMs > 0 && ev.msPlayed >= ev.durationMs * 0.9);
    const isSkipped =
      !isCompleted &&
      (reasonEnd === 'fwdbtn' || ev.skipped === true) &&
      ev.msPlayed > 0 &&
      ev.msPlayed < THIRTY_SEC_MS;

    const outcome: PlaySegment['outcome'] = isCompleted
      ? 'completed'
      : isSkipped
        ? 'skipped'
        : 'unknown';
    const endedBy: PlaySegment['endedBy'] =
      reasonEnd === 'fwdbtn' || reasonEnd === 'trackdone' || reasonEnd === 'backbtn' || ev.skipped === true
        ? 'next_track'
        : 'session_end';

    const segment: PlaySegment = {
      uri: ev.uri,
      name: ev.title,
      artist: ev.artist,
      ...(ev.album ? { album: ev.album } : {}),
      startMs,
      endMs,
      listenedMs: Math.max(0, ev.msPlayed),
      ...(ev.durationMs ? { durationMs: ev.durationMs } : {}),
      outcome,
      endedBy,
    };

    if (!current || startMs - current.endMs > FIFTEEN_MIN_MS) {
      current = {
        startMs,
        endMs,
        segments: [segment],
        sourceFiles: [ev.source],
      };
      sessions.push(current);
    } else {
      current.segments.push(segment);
      current.endMs = Math.max(current.endMs, endMs);
    }
  }

  return sessions;
}

/**
 * Converts live session prefix events into a real `ListeningSession` for V1/V2.
 */
function contextPlaysToSession(contextPlays: IMusicSessionEvent[]): ListeningSession | undefined {
  if (contextPlays.length === 0) return undefined;
  const sorted = [...contextPlays].sort((a, b) => a.playedAtMs - b.playedAtMs);
  const segments: PlaySegment[] = sorted.map((p) => {
    const sig = p.signal ?? 0.85;
    const isSkip = sig < 0;
    const listenedMs = isSkip ? 10_000 : 180_000;
    return {
      ...(p.uri ? { uri: p.uri } : {}),
      name: p.title,
      artist: p.artist,
      startMs: p.playedAtMs - listenedMs,
      endMs: p.playedAtMs,
      listenedMs,
      outcome: isSkip ? 'skipped' : 'completed',
      endedBy: 'next_track',
    };
  });
  return {
    startMs: segments[0]!.startMs,
    endMs: segments[segments.length - 1]!.endMs,
    segments,
    sourceFiles: ['live-prefix'],
  };
}

/**
 * Converts `IMusicInteraction[]` using REAL `parseHistoryPlay` from `history-preferences.ts`
 * so V2's `buildHistoryProfile` uses its exact original evidence construction!
 */
export function interactionsToRealV2HistoryPlays(interactions: IMusicInteraction[]): IHistoryPlay[] {
  const plays: IHistoryPlay[] = [];
  for (const ev of interactions) {
    const parsed = parseHistoryPlay({
      ts: new Date(ev.timestampMs).toISOString(),
      ms_played: ev.msPlayed,
      spotify_track_uri: ev.uri,
      master_metadata_track_name: ev.title,
      master_metadata_album_artist_name: ev.artist,
      master_metadata_album_album_name: ev.album ?? null,
      reason_start: ev.reasonStart ?? null,
      reason_end: ev.reasonEnd ?? null,
    });
    if (parsed) plays.push(parsed);
  }
  return plays;
}

function toCandidatePool(candidates: IMusicCandidate[]): CandidatePool {
  const tracks: CandidateTrack[] = candidates.map((c) => ({
    uri: c.uri,
    name: c.title,
    artists: c.artists && c.artists.length > 0 ? c.artists : [c.artist],
    ...(c.album ? { album: c.album } : {}),
    ...(c.durationMs ? { durationMs: c.durationMs } : {}),
  }));
  return { tracks, problems: [] };
}

/**
 * Constructs REAL V1 and V2 rankers strictly from the training split `trainMusic` <= `splitMs`.
 */
export function buildRealV1AndV2Rankers(
  trainMusic: IMusicInteraction[],
  splitMs: number,
  timeZone: string,
): IExternalMusicRanker[] {
  // 1. Real V1: `scoring.ts` (30d half-life) over training sessions + `ranking.ts`
  const allTrainSessions = interactionsToRealSessions(trainMusic);
  const v1Scores = score(allTrainSessions, { nowMs: splitMs, halfLifeDays: 30 });

  // 2. Real V2: `history-preferences.ts` (exact `parseHistoryPlay` + `buildHistoryProfile`)
  //    + `scoring.ts` over recent 90 days of train sessions + `ranking-v2.ts`
  const v2HistoryPlays = interactionsToRealV2HistoryPlays(trainMusic);
  const v2HistoryProfile = buildHistoryProfile(v2HistoryPlays, splitMs, timeZone);
  const recentCutoffMs = splitMs - 90 * 86_400_000;
  const recentTrainSessions = allTrainSessions.filter((s) => s.endMs >= recentCutoffMs);
  const v2RecentScores = score(recentTrainSessions, { nowMs: splitMs, halfLifeDays: 30 });

  const v1Ranker: IExternalMusicRanker = {
    name: 'Real V1 (ranking.ts + scoring.ts)',
    rank: ({ candidates, contextPlays, nowMs }) => {
      const pool = toCandidatePool(candidates);
      const session = contextPlaysToSession(contextPlays);
      const ranked = rankCandidates(pool, v1Scores, {
        session,
        nowMs,
        limit: candidates.length,
      });
      return ranked.map((r) => ({
        uri: r.uri,
        canonicalKey: buildCanonicalTrackKey(r.name, r.artists[0] ?? ''),
        artistKey: splitArtistCredits(r.artists[0] ?? '', r.artists)[0] ?? '',
        score: r.rank,
      }));
    },
  };

  const v2Ranker: IExternalMusicRanker = {
    name: 'Real V2 (ranking-v2.ts + history-preferences.ts)',
    rank: ({ candidates, contextPlays, nowMs }) => {
      const pool = toCandidatePool(candidates);
      const session = contextPlaysToSession(contextPlays);
      const ranked = rankCandidatesV2(pool, v2RecentScores, v2HistoryProfile, {
        nowMs,
        session,
        limit: candidates.length,
        adaptOnShift: false,
      });
      return ranked.map((r) => ({
        uri: r.uri,
        canonicalKey: buildCanonicalTrackKey(r.name, r.artists[0] ?? ''),
        artistKey: splitArtistCredits(r.artists[0] ?? '', r.artists)[0] ?? '',
        score: r.rank,
      }));
    },
  };

  const v2AdaptiveRanker: IExternalMusicRanker = {
    name: 'Real V2 Adaptive (ranking-v2.ts adaptOnShift=true)',
    rank: ({ candidates, contextPlays, nowMs }) => {
      const pool = toCandidatePool(candidates);
      const session = contextPlaysToSession(contextPlays);
      const ranked = rankCandidatesV2(pool, v2RecentScores, v2HistoryProfile, {
        nowMs,
        session,
        limit: candidates.length,
        adaptOnShift: true,
      });
      return ranked.map((r) => ({
        uri: r.uri,
        canonicalKey: buildCanonicalTrackKey(r.name, r.artists[0] ?? ''),
        artistKey: splitArtistCredits(r.artists[0] ?? '', r.artists)[0] ?? '',
        score: r.rank,
      }));
    },
  };

  return [v1Ranker, v2Ranker, v2AdaptiveRanker];
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const inputDir = getArg(args, '--input') ?? 'experiments/session-analytics/data/snapshot-2026-12-26';
  const timeZone = getArg(args, '--tz') ?? 'Asia/Tehran';
  const outPath = getArg(args, '--out');

  const dataset = await ingestListeningPaths([inputDir]);

  // Temporally separated windows:
  // 1. Validation Window (Archive only): Train <= 2026-06-30, Eval 2026-07-01 .. 2026-09-12
  const validationSplitMs = Date.parse('2026-06-30T23:59:59.999Z');
  const validationEndMs = Date.parse('2026-09-30T23:59:59.999Z');

  // 2. Final Test Window (Observer only, untouched for tuning):
  //    Train <= 2026-09-30 (full Archive), Eval 2026-12-01 .. 2026-12-31 (Observer)
  const finalTestSplitMs = Date.parse('2026-09-30T23:59:59.999Z');
  const finalTestStartMs = Date.parse('2026-11-30T23:59:59.999Z');

  const validationReport = runTemporalEvaluation(dataset.music, dataset.podcast, {
    windowName: 'validation_archive_jul_sep_2026',
    splitTimestampMs: validationSplitMs,
    evalWindowStartMs: validationSplitMs,
    evalWindowEndMs: validationEndMs,
    timeZone,
    buildExternalMusicRankers: (trainMusic, splitMs) =>
      buildRealV1AndV2Rankers(trainMusic, splitMs, timeZone),
  });

  const finalTestReport = runTemporalEvaluation(dataset.music, dataset.podcast, {
    windowName: 'final_test_observer_dec_2026',
    splitTimestampMs: finalTestSplitMs,
    evalWindowStartMs: finalTestStartMs,
    timeZone,
    buildExternalMusicRankers: (trainMusic, splitMs) =>
      buildRealV1AndV2Rankers(trainMusic, splitMs, timeZone),
  });

  // Build full-dataset profile to audit exact compact production size, headroom, and verbose-vs-compact drift
  const fullVerboseProfile = buildEngineProfileV3(dataset.music, dataset.podcast, { timeZone });
  const compactParityAudit = runCompactParityAudit(fullVerboseProfile, {
    queryCount: 20,
    musicPoolSize: 60,
    podcastPoolSize: 30,
    topK: 10,
    seed: 20261226,
  });

  const output = {
    generatedAtIso: new Date().toISOString(),
    timeZone,
    evaluationIntegrityNote:
      'Offline target-injected sampled-candidate ranking evaluates relative ranker ordering on historical snapshots, NOT live recommendation accuracy. Because both Archive validation (Jul-Sep 2026) and December 2026 Observer windows have been inspected across successive audits, new future listening sessions after December 2026 must be reserved for truly prospective evaluation.',
    ingestion: dataset.summary,
    fullDatasetCompactProfileSize: compactParityAudit.compactProfileSize,
    compactParityAudit,
    windows: {
      validationArchive: validationReport,
      finalTestObserver: finalTestReport,
    },
  };

  if (outPath) {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8');
  }
  console.log(JSON.stringify(output, null, 2));
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('v3-benchmark-cli.ts');
if (isEntryPoint) {
  await main();
}
