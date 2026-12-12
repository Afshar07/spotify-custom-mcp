import { loadPool } from './candidates.ts';
import { readCaptures, toTimeline } from './capture.ts';
import type { TimelineStats } from './capture.ts';
import { analyse } from './features.ts';
import { health } from './health.ts';
import { rankCandidates } from './ranking.ts';
import { score } from './scoring.ts';
import { sessionize } from './sessionize.ts';
import { summarize } from './summarize.ts';

const directory = process.argv[2];
if (!directory || directory.startsWith('--')) {
  console.error(
    'usage: tsx src/cli.ts <sessions-dir> [--gap-minutes N] [--skip-seconds N] [--segments] [--features] [--scores] [--pool FILE] [--limit N] [--health]',
  );
  process.exit(2);
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const gapMinutes = Number(flag('--gap-minutes') ?? 15);
const skipSeconds = Number(flag('--skip-seconds') ?? 30);
if (!Number.isFinite(gapMinutes) || !Number.isFinite(skipSeconds)) {
  console.error('--gap-minutes and --skip-seconds must be numbers');
  process.exit(2);
}

const includeSessions = process.argv.includes('--segments');
const includeFeatures = process.argv.includes('--features');
const includeScores = process.argv.includes('--scores');
const includeHealth = process.argv.includes('--health');
const poolPath = flag('--pool');
const limit = Number(flag('--limit') ?? 10);
const { captures, problems } = readCaptures(directory);
const stats: TimelineStats = { droppedSticky: 0, droppedDuplicates: 0 };
const timeline = toTimeline(captures, { stats });
const sessions = sessionize(timeline, {
  maxSilenceMs: gapMinutes * 60_000,
  skipThresholdMs: skipSeconds * 1_000,
});
const summary = summarize(sessions);

const needsScores = includeScores || poolPath !== undefined;
const scores = needsScores ? score(sessions) : undefined;

let ranking: ReturnType<typeof rankCandidates> | undefined;
let poolInfo: { tracks: number; problems: string[] } | undefined;
if (poolPath !== undefined && scores !== undefined) {
  try {
    const pool = loadPool(poolPath);
    ranking = rankCandidates(pool, scores, {
      nowMs: Date.now(),
      limit,
      ...(sessions.length > 0 ? { session: sessions[sessions.length - 1] } : {}),
    });
    poolInfo = { tracks: pool.tracks.length, problems: pool.problems };
  } catch (error) {
    console.error(`pool: ${(error as Error).message}`);
    process.exit(1);
  }
}

console.log(
  JSON.stringify(
    {
      sessionization: { maxGapMinutes: gapMinutes, skipSeconds, version: 2 },
      captures: captures.length,
      events: timeline.length,
      problems,
      summary,
      ...(includeHealth ? { health: health(captures, timeline, sessions, stats, problems) } : {}),
      ...(includeFeatures ? { features: analyse(sessions) } : {}),
      ...(includeScores && scores ? { scores } : {}),
      ...(poolInfo ? { pool: poolInfo } : {}),
      ...(ranking ? { ranking } : {}),
      ...(includeSessions ? { sessions } : {}),
    },
    null,
    2,
  ),
);
