import { readCaptures, toTimeline } from './capture.ts';
import { analyse } from './features.ts';
import { score } from './scoring.ts';
import { sessionize } from './sessionize.ts';
import { summarize } from './summarize.ts';

const directory = process.argv[2];
if (!directory || directory.startsWith('--')) {
  console.error(
    'usage: tsx src/cli.ts <sessions-dir> [--gap-minutes N] [--skip-seconds N] [--segments] [--features] [--scores]',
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
const { captures, problems } = readCaptures(directory);
const timeline = toTimeline(captures);
const sessions = sessionize(timeline, {
  maxSilenceMs: gapMinutes * 60_000,
  skipThresholdMs: skipSeconds * 1_000,
});
const summary = summarize(sessions);

console.log(
  JSON.stringify(
    {
      sessionization: { maxGapMinutes: gapMinutes, skipSeconds, version: 1 },
      captures: captures.length,
      events: timeline.length,
      problems,
      summary,
      ...(includeFeatures ? { features: analyse(sessions) } : {}),
      ...(includeScores ? { scores: score(sessions) } : {}),
      ...(includeSessions ? { sessions } : {}),
    },
    null,
    2,
  ),
);
