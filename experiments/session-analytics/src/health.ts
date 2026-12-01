import type { TimelineStats } from './capture.ts';
import type { Capture, TimelineEvent } from './model.ts';
import type { ListeningSession } from './sessionize.ts';

export interface DayHealth {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string;
  events: number;
  sessions: number;
  listenedMs: number;
  /** Longest gap between consecutive events that day. */
  longestGapMs: number;
}

export interface HealthReport {
  files: number;
  /** Files with no `session_end`: exported while running, or the process died. */
  truncated: number;
  empty: number;
  events: number;
  droppedSticky: number;
  droppedDuplicates: number;
  spanDays: number;
  longestGapMs: number;
  byDay: DayHealth[];
  problems: string[];
}

const DAY_MS = 86_400_000;

/**
 * Describes whether a set of captures is trustworthy enough to tune against.
 *
 * It answers coverage questions, not taste questions: how many days actually
 * have data, how big the holes are, and how many files were cut short. A week
 * with a two-day gap is not a week.
 */
export function health(
  captures: Capture[],
  timeline: TimelineEvent[],
  sessions: ListeningSession[],
  stats: TimelineStats,
  problems: string[],
): HealthReport {
  const days = new Map<string, DayHealth>();

  const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const ensure = (day: string): DayHealth => {
    const existing = days.get(day);
    if (existing) return existing;
    const created: DayHealth = { day, events: 0, sessions: 0, listenedMs: 0, longestGapMs: 0 };
    days.set(day, created);
    return created;
  };

  let previousAt: number | undefined;
  let longestGapMs = 0;

  for (const event of timeline) {
    const day = ensure(dayOf(event.atMs));
    day.events += 1;
    if (previousAt !== undefined) {
      const gap = event.atMs - previousAt;
      if (gap > longestGapMs) longestGapMs = gap;
      if (gap > day.longestGapMs) day.longestGapMs = gap;
    }
    previousAt = event.atMs;
  }

  for (const session of sessions) {
    const day = ensure(dayOf(session.startMs));
    day.sessions += 1;
    day.listenedMs += session.segments.reduce((sum, segment) => sum + segment.listenedMs, 0);
  }

  const byDay = [...days.values()].sort((a, b) => a.day.localeCompare(b.day));

  return {
    files: captures.length,
    truncated: captures.filter((capture) => capture.end === undefined).length,
    empty: captures.filter((capture) => capture.events.length === 0).length,
    events: timeline.length,
    droppedSticky: stats.droppedSticky,
    droppedDuplicates: stats.droppedDuplicates,
    spanDays: byDay.length,
    longestGapMs,
    byDay,
    problems,
  };
}

/** `4h 12m` style, for reports. */
export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  const dayCount = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `${dayCount}d` : `${dayCount}d ${restHours}h`;
}

export { DAY_MS };
