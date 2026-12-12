import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCaptures } from '../src/capture.ts';
import { loadPool } from '../src/candidates.ts';
import { readHistory } from '../src/replay-history.ts';
import { replay } from '../src/replay.ts';

const dir = fileURLToPath(new URL('./fixtures/replay/', import.meta.url));
const cli = fileURLToPath(new URL('../src/replay-cli.ts', import.meta.url));
const inputs = () => readCaptures(dir + 'captures').captures;
const pool = loadPool(dir + 'pool.json');
const history = readHistory(dir + 'history');

describe('offline replay', () => {
  it('counts completed targets including absent and excluded misses', () => {
    const report = replay(inputs(), pool, history);
    expect(report).toMatchObject({ eligibleCheckpoints: 4, accepted: 3, unknown: 1,
      acceptedInPool: 2, acceptedAfterExclusions: 1, wins: 1, ties: 2,
      A: { meanRank: 10/3, hitRate10: 1/3 }, B: { meanRank: 3, hitRate10: 1/3 } });
    expect(report.checkpoints.map(r => [r.inPool,r.A,r.B])).toEqual([
      [true,2,1],[true,null,null],[false,null,null],[true,1,1],
    ]);
    expect(history).toHaveLength(2);
  });
  it('isolates future events, delivery and future history from earlier rankings', () => {
    const captures = inputs();
    const before = replay(captures, pool, history).checkpoints[0];
    const events = captures[0].events;
    events.at(-1)!.track!.artist = 'changed future';
    captures.push({ ...captures[0], file: 'later', header: { ...captures[0].header, started_at_ms: 0 },
      events: [{ ...events[1], track: events[2].track, posted_at_ms: 0, received_at_ms: 95000 }] });
    const after = replay(captures, pool, [...history, { ...history[0], atMs: 92000, signal: -1 }]).checkpoints[0];
    expect(after.nowMs).toBe(before.nowMs);
    expect([after.rankingA, after.rankingB]).toEqual([before.rankingA,before.rankingB]);
  });
  it('requires completion evidence before target onset and treats a censored play as unknown', () => {
    const captures = inputs();
    captures[0].events[1].received_at_ms = 101000;
    captures[0].events.pop();
    const report = replay(captures, pool);
    expect(report.checkpoints[0].nowMs).toBe(191000);
    // Popping the last event censors the B segment: it was never observed
    // playing, so it is unknown rather than a skip.
    expect(report.skipped).toBe(0);
    expect(report.unknown).toBe(1);
    expect(report.checkpoints.every(r => JSON.stringify(r.rankingA) === JSON.stringify(r.rankingB))).toBe(true);
  });
  it('reports losses and discards conflicting URI labels', () => {
    const negative = [{ ...history[0], signal: -1 }];
    const reversePool = { ...pool, tracks: pool.tracks.map(t =>
      t.name === 'B' ? { ...t, name: 'ZZZ' } : t) };
    const report = replay(inputs(), reversePool, negative);
    expect(report.losses).toBe(1);
    expect(report.firstLossAtMs).toBe(91000);
    expect(report.conflictingTargetMetadata).toBe(1);
  });
  it('repeats the documented CLI byte for byte', () => {
    const run = () => execFileSync(process.execPath, ['--import','tsx',cli,dir+'captures',dir+'pool.json',dir+'history'], { encoding: 'utf8' });
    const output = run();
    expect(run()).toBe(output);
    expect(JSON.parse(output)).toEqual(replay(inputs(),pool,history));
  });
});
