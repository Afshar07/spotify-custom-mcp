import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readCapture, readCaptures, toTimeline } from '../src/capture.ts';
import { T0, captureOf, end, ev, tempDir, writeCapture } from './fixtures.ts';

describe('readCapture', () => {
  it('splits header, events and the end record', () => {
    const directory = tempDir();
    const path = writeCapture(directory, 'S.ndjson', T0, [ev(1, T0 + 1_000)], {
      end: end(T0 + 2_000, 1),
    });

    const capture = readCapture(path, 'S.ndjson');
    expect(typeof capture).not.toBe('string');
    if (typeof capture === 'string') return;

    expect(capture.header.session_id).toBe('S');
    expect(capture.events).toHaveLength(1);
    expect(capture.end?.event_count).toBe(1);
  });

  it('reports a malformed line instead of throwing', () => {
    const directory = tempDir();
    const path = join(directory, 'bad.ndjson');
    writeFileSync(path, '{"kind":"session_header"}\nnot json\n', 'utf8');

    const result = readCapture(path, 'bad.ndjson');
    expect(typeof result).toBe('string');
    expect(String(result)).toContain('line 2');
  });

  it('reports a file without a header', () => {
    const directory = tempDir();
    const path = join(directory, 'headless.ndjson');
    writeFileSync(path, `${JSON.stringify(ev(1, T0))}\n`, 'utf8');

    const result = readCapture(path, 'headless.ndjson');
    expect(String(result)).toContain('no session_header');
  });

  it('collects every capture in the directory and ignores other files', () => {
    const directory = tempDir();
    writeCapture(directory, 'a.ndjson', T0, [ev(1, T0 + 1_000)]);
    writeCapture(directory, 'b.ndjson', T0, [ev(1, T0 + 1_000)]);
    writeFileSync(join(directory, 'notes.txt'), 'ignore me', 'utf8');

    const { captures, problems } = readCaptures(directory);
    expect(problems).toEqual([]);
    expect(captures.map((capture) => capture.file)).toEqual(['a.ndjson', 'b.ndjson']);
  });
});

describe('toTimeline', () => {
  it('drops sticky replays posted before the session start', () => {
    const timeline = toTimeline([
      captureOf(T0, [ev(1, T0 - 120_000), ev(2, T0 + 1_000), ev(3, T0 + 2_000)]),
    ]);

    expect(timeline.map((event) => event.seq)).toEqual([2, 3]);
  });

  it('keeps an event posted just before the header, inside the tolerance', () => {
    const timeline = toTimeline([captureOf(T0, [ev(1, T0 - 1_000)])]);

    expect(timeline).toHaveLength(1);
  });

  it('deduplicates the same broadcast recorded in two files', () => {
    const event = ev(1, T0 + 1_000, { uri: 'u1', name: 'One', positionMs: 0, playing: true });
    const timeline = toTimeline([
      captureOf(T0, [event], 'a.ndjson'),
      captureOf(T0, [event], 'b.ndjson'),
    ]);

    expect(timeline).toHaveLength(1);
  });

  it('orders by posted time, not arrival', () => {
    const timeline = toTimeline([
      captureOf(T0, [
        ev(1, T0 + 3_000, { positionMs: 2_000, playing: true }),
        ev(2, T0 + 1_000, { positionMs: 0, playing: true }),
        ev(3, T0 + 2_000, { positionMs: 1_000, playing: true }),
      ]),
    ]);

    expect(timeline.map((event) => event.seq)).toEqual([2, 3, 1]);
  });

  it('falls back to receipt time when posted time is missing', () => {
    const withoutPosted = ev(1, T0 + 1_000);
    delete withoutPosted.posted_at_ms;

    const timeline = toTimeline([captureOf(T0, [withoutPosted])]);

    expect(timeline).toHaveLength(1);
    expect(timeline[0].usedReceivedAt).toBe(true);
    expect(timeline[0].atMs).toBe(withoutPosted.received_at_ms);
  });
});
