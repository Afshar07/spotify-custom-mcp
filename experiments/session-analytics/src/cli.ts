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
    'usage: tsx src/cli.ts <sessions-dir> [--gap-minutes N] [--skip-seconds N] [--segments] [--features] [--scores] [--pool FILE] [--limit N] [--as-of-ms N] [--health]',
  );
  process.exit(2);
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.trim() === '' || value.startsWith('--')) {
    console.error(`${name} requires a value`);
    process.exit(2);
  }
  return value;
}

const gapMinutes = Number(flag('--gap-minutes') ?? 15);
const skipSeconds = Number(flag('--skip-seconds') ?? 30);
if (
  !Number.isFinite(gapMinutes) || gapMinutes < 0 ||
  !Number.isFinite(skipSeconds) || skipSeconds < 0 ||
  !Number.isFinite(gapMinutes * 60_000) || !Number.isFinite(skipSeconds * 1_000)
) {
  console.error('--gap-minutes and --skip-seconds must be finite nonnegative numbers');
  process.exit(2);
}

const includeSessions = process.argv.includes('--segments');
const includeFeatures = process.argv.includes('--features');
const includeScores = process.argv.includes('--scores');
const includeHealth = process.argv.includes('--health');
const poolPath = flag('--pool');
const limitValue = flag('--limit') ?? '10';
const limit = Number(limitValue);
if (!/^[0-9]+$/.test(limitValue) || !Number.isSafeInteger(limit) || limit <= 0) {
  console.error('--limit must be a positive integer');
  process.exit(2);
}
const asOfValue = flag('--as-of-ms');
const explicitAsOfMs = asOfValue === undefined ? undefined : Number(asOfValue);
if (explicitAsOfMs !== undefined && !Number.isFinite(explicitAsOfMs)) {
  console.error('--as-of-ms must be a finite number');
  process.exit(2);
}
const { captures, problems } = readCaptures(directory);
const stats: TimelineStats = { droppedSticky: 0, droppedDuplicates: 0 };
const timeline = toTimeline(captures, { stats });
const sessions = sessionize(timeline, {
  maxSilenceMs: gapMinutes * 60_000,
  skipThresholdMs: skipSeconds * 1_000,
});
const summary = summarize(sessions);

const needsScores = includeScores || poolPath !== undefined;
const asOfMs = explicitAsOfMs ?? sessions.reduce(
  (latest, session) => Math.max(latest, session.endMs),
  sessions[0]?.endMs ?? 0,
);
const scores = needsScores
  ? score(sessions, { nowMs: asOfMs, skipThresholdMs: skipSeconds * 1_000 })
  : undefined;

let ranking: ReturnType<typeof rankCandidates> | undefined;
let poolInfo: { tracks: number; problems: string[] } | undefined;
if (poolPath !== undefined && scores !== undefined) {
  try {
    const pool = loadPool(poolPath);
    ranking = rankCandidates(pool, scores, {
      nowMs: asOfMs,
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
      sessionization: { maxGapMinutes: gapMinutes, skipSeconds, version: 3 },
      captures: captures.length,
      events: timeline.length,
      problems,
      summary,
      ...(needsScores ? { asOfMs } : {}),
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
