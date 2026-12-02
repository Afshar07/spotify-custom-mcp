import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readCapture, readCaptures, toTimeline } from '../src/capture.ts';
import { T0, captureOf, end, ev, header, tempDir, writeCapture } from './fixtures.ts';

function readRows(rows: unknown[]): ReturnType<typeof readCapture> {
  const path = join(tempDir(), 'input.ndjson');
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return readCapture(path, 'input.ndjson');
}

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

  it.each([null, true, 42, 'text', []].map((row) => ({ row })))('rejects non-object JSON rows: $row', ({ row }) => {
    expect(readRows([header(T0), row])).toMatch(/^input\.ndjson: line 2 /);
  });

  it.each([
    [{ schema: 'other' }, 'schema'],
    [{ schema_version: 2 }, 'schema_version'],
    [{ schema_version: '1' }, 'schema_version'],
    [{ session_id: '' }, 'session_id'],
    [{ started_at_ms: null }, 'started_at_ms'],
    [{ started_at_ms: 1.5 }, 'started_at_ms'],
    [{ started_at: 'not a date' }, 'started_at'],
    [{ started_at: new Date(T0 + 1).toISOString() }, 'started_at'],
  ])('rejects invalid header fields: %j', (patch, field) => {
    expect(readRows([{ ...header(T0), ...patch }])).toContain(`line 1 invalid ${field}`);
  });

  it.each([
    [{ session_id: 'other' }, 'session_id'],
    [{ seq: 0 }, 'seq'],
    [{ seq: 2 }, 'seq'],
    [{ seq: 1.5 }, 'seq'],
    [{ type: null }, 'type'],
    [{ received_at_ms: '123' }, 'received_at_ms'],
    [{ received_at_ms: T0 - 1 }, 'received_at_ms'],
    [{ posted_at_ms: null }, 'posted_at_ms'],
    [{ posted_at_ms: 1e100 }, 'posted_at_ms'],
    [{ received_at: 'bad' }, 'received_at'],
    [{ schema: 'other' }, 'schema'],
    [{ schema_version: 2 }, 'schema_version'],
    [{ track: null }, 'track'],
    [{ track: { name: 7 } }, 'track.name'],
    [{ track: { duration_ms: '100' } }, 'track.duration_ms'],
    [{ playback: [] }, 'playback'],
    [{ playback: { is_playing: 'false' } }, 'playback.is_playing'],
    [{ playback: { position_ms: null } }, 'playback.position_ms'],
    [{ raw: { id: 7 } }, 'raw'],
    [{ delivery_latency_ms: null }, 'delivery_latency_ms'],
  ])('rejects invalid event fields: %j', (patch, field) => {
    expect(readRows([header(T0), { ...ev(1, T0 + 1_000), ...patch }]))
      .toContain(`line 2 invalid ${field}`);
  });

  it.each([
    [{ session_id: 'other' }, 'session_id'],
    [{ event_count: 0 }, 'event_count'],
    [{ event_count: -1 }, 'event_count'],
    [{ event_count: 1.5 }, 'event_count'],
    [{ ended_at_ms: null }, 'ended_at_ms'],
    [{ ended_at_ms: T0 - 1 }, 'ended_at_ms'],
    [{ ended_at_ms: T0 + 500 }, 'ended_at_ms'],
    [{ ended_at: 'bad' }, 'ended_at'],
    [{ reason: null }, 'reason'],
    [{ schema_version: 2 }, 'schema_version'],
  ])('rejects inconsistent footers: %j', (patch, field) => {
    expect(readRows([
      header(T0), ev(1, T0 + 1_000), { ...end(T0 + 2_000, 1), ...patch },
    ])).toContain(`line 3 invalid ${field}`);
  });

  it.each([
    [header(T0), header(T0)],
    [header(T0), ev(1, T0 + 1_000), ev(1, T0 + 2_000)],
    [header(T0), ev(1, T0 + 1_000), ev(3, T0 + 2_000)],
    [header(T0), end(T0 + 2_000, 0), end(T0 + 3_000, 0)],
    [header(T0), end(T0 + 2_000, 0), ev(1, T0 + 3_000)],
    [{ kind: 'future_record' }, header(T0)],
    [header(T0), {}],
  ])('rejects broken framing: %j', (...rows) => {
    expect(readRows(rows)).toMatch(/^input\.ndjson: line \d+ /);
  });

  it('accepts legacy optional fields, unknown types/kinds and an open capture', () => {
    const event = ev(1, T0 - 60_000, {
      receivedOffsetMs: 61_000,
      type: 'future_type',
      raw: { id: 'legacy-id', playing: 'false' },
    });
    delete event.posted_at_ms;
    const result = readRows([
      header(T0), { kind: 'future_record', extra: null }, event,
    ]);
    expect(typeof result).not.toBe('string');
    if (typeof result === 'string') return;
    expect(result.end).toBeUndefined();
    expect(result.events).toEqual([event]);
    expect(toTimeline([result])[0].raw['id']).toBe('legacy-id');
  });

  it('does not require posted timestamps to be ordered or within capture bounds', () => {
    const result = readRows([
      header(T0),
      ev(1, T0 + 10_000, { receivedOffsetMs: -9_000 }),
      ev(2, T0 - 60_000, { receivedOffsetMs: 62_000 }),
      end(T0 + 3_000, 2),
    ]);
    expect(typeof result).not.toBe('string');
  });

  it('accepts v1 labels, false/zero snapshots and negative delivery latency', () => {
    const result = readRows([
      { ...header(T0), started_at: new Date(T0).toISOString() },
      {
        ...ev(1, T0 + 2_000, {
          receivedOffsetMs: -1_000,
          uri: 'spotify:track:test',
          name: 'Test',
          durationMs: 180_000,
          playing: false,
          positionMs: 0,
        }),
        schema: 'spotify.playback-event',
        schema_version: 1,
        received_at: new Date(T0 + 1_000).toISOString(),
        delivery_latency_ms: -1_000,
      },
      { kind: 'future_record' },
      { ...end(T0 + 3_000, 1), ended_at: new Date(T0 + 3_000).toISOString() },
      { kind: 'future_record' },
    ]);
    expect(typeof result).not.toBe('string');
    if (typeof result === 'string') return;
    expect(result.events[0].playback).toEqual({ is_playing: false, position_ms: 0 });
    expect(result.end?.event_count).toBe(1);
  });

  it('accepts a header-only open capture and a closed capture with zero events', () => {
    const open = readRows([header(T0)]);
    const closed = readRows([header(T0), end(T0, 0)]);
    expect(typeof open).not.toBe('string');
    expect(typeof closed).not.toBe('string');
  });

  it('preserves physical line numbers across blank lines', () => {
    const path = join(tempDir(), 'blank.ndjson');
    writeFileSync(path, `\n${JSON.stringify(header(T0))}\n\nnull\n`);
    expect(readCapture(path, 'blank.ndjson')).toMatch(/^blank\.ndjson: line 4 /);
  });

  it('isolates invalid files while returning the valid remainder of a batch', () => {
    const directory = tempDir();
    writeFileSync(join(directory, 'a.ndjson'), 'null\n');
    writeCapture(directory, 'b.ndjson', T0, [ev(1, T0 + 1_000)], {
      end: end(T0 + 2_000, 0),
    });
    writeCapture(directory, 'c.ndjson', T0, [ev(1, T0 + 1_000)]);
    const result = readCaptures(directory);
    expect(result.captures.map((capture) => capture.file)).toEqual(['c.ndjson']);
    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toMatch(/^a\.ndjson: line 1 /);
    expect(result.problems[1]).toContain('b.ndjson: line 3 invalid event_count');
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

  it('keeps same-millisecond broadcasts with conflicting album IDs', () => {
    const track = { uri: 'u1', name: 'One', positionMs: 0, playing: true };
    const timeline = toTimeline([
      captureOf(T0, [
        ev(1, T0 + 1_000, { ...track, raw: { albumId: 'album1' } }),
        ev(2, T0 + 1_000, { ...track, raw: { albumId: 'album2' } }),
      ]),
    ]);

    expect(timeline.map((event) => event.raw['albumId'])).toEqual(['album1', 'album2']);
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
