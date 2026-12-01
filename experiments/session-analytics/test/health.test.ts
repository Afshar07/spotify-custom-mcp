import { describe, expect, it } from 'vitest';

import { toTimeline } from '../src/capture.ts';
import { formatDuration, health } from '../src/health.ts';
import { sessionize } from '../src/sessionize.ts';
import { T0, captureOf, end, ev } from './fixtures.ts';

const DAY = 86_400_000;

function play(seq: number, at: number, uri: string, position: number) {
  return ev(seq, at, {
    uri,
    name: uri,
    artist: 'A',
    positionMs: position,
    playing: true,
    durationMs: 200_000,
  });
}

describe('health', () => {
  it('reports coverage, truncation and gaps', () => {
    const day1 = captureOf(
      T0,
      [play(1, T0 + 1_000, 'u1', 0), play(2, T0 + 61_000, 'u1', 60_000)],
      'a.ndjson',
    );
    const withEnd = { ...day1, end: end(T0 + 62_000, 2) };
    const day2 = captureOf(T0 + DAY, [play(1, T0 + DAY + 1_000, 'u2', 0)], 'b.ndjson');
    const empty = captureOf(T0 + DAY + 5_000, [], 'c.ndjson');

    const captures = [withEnd, day2, empty];
    const stats = { droppedSticky: 0, droppedDuplicates: 0 };
    const timeline = toTimeline(captures, { stats });
    const sessions = sessionize(timeline);
    const report = health(captures, timeline, sessions, stats, []);

    expect(report.files).toBe(3);
    expect(report.truncated).toBe(2);
    expect(report.empty).toBe(1);
    expect(report.events).toBe(3);
    expect(report.spanDays).toBe(2);
    expect(report.byDay.map((day) => day.day)).toHaveLength(2);
    expect(report.byDay[0].events).toBe(2);
    expect(report.byDay[0].sessions).toBe(1);
    expect(report.byDay[1].events).toBe(1);
    expect(report.longestGapMs).toBeGreaterThan(DAY - 120_000);
  });

  it('counts dropped sticky and duplicate records', () => {
    const sticky = captureOf(T0, [ev(1, T0 - 120_000), play(2, T0 + 1_000, 'u1', 0)], 'a.ndjson');
    const twin = captureOf(T0, [play(2, T0 + 1_000, 'u1', 0)], 'b.ndjson');
    const stats = { droppedSticky: 0, droppedDuplicates: 0 };

    const timeline = toTimeline([sticky, twin], { stats });

    expect(stats.droppedSticky).toBe(1);
    expect(stats.droppedDuplicates).toBe(1);
    expect(timeline).toHaveLength(1);
  });
});

describe('formatDuration', () => {
  it('formats short and long spans', () => {
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(12 * 60_000)).toBe('12m');
    expect(formatDuration((4 * 60 + 12) * 60_000)).toBe('4h 12m');
    expect(formatDuration(3 * DAY)).toBe('3d');
  });
});
