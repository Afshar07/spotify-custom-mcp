import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sessionize } from '../src/sessionize.ts';
import type { ListeningSession } from '../src/sessionize.ts';

vi.mock('../src/capture.ts', () => ({
  readCaptures: vi.fn(() => ({ captures: [], problems: [] })),
  toTimeline: vi.fn(() => []),
}));
vi.mock('../src/candidates.ts', () => ({
  loadPool: vi.fn(() => ({
    tracks: [{ uri: 'spotify:track:1', name: 'Song', artists: ['X'] }],
    problems: [],
  })),
}));
vi.mock('../src/sessionize.ts', () => ({ sessionize: vi.fn(() => []) }));

const DAY = 86_400_000;
const originalArgv = process.argv;

async function run(...args: string[]) {
  vi.resetModules();
  process.argv = ['node', 'cli.ts', 'captures', ...args];
  await import('../src/cli.ts');
  return JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  vi.mocked(sessionize).mockReturnValue([]);
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe('analytics CLI', () => {
  it.each(['0', '-1', '1.5', 'NaN', 'Infinity', '1e2', '2junk', ''])(
    'rejects malformed or nonpositive --limit %j', async (value) => {
      await expect(run('--limit', value)).rejects.toThrow('exit');
      expect(process.exit).toHaveBeenCalledWith(2);
    },
  );

  it.each(['--limit', '--gap-minutes', '--skip-seconds', '--pool', '--as-of-ms'])(
    'rejects missing value for %s rather than using its default', async (flag) => {
      await expect(run(flag)).rejects.toThrow('exit');
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(flag));
    },
  );

  it('does not consume another flag as a value', async () => {
    await expect(run('--pool', '--scores')).rejects.toThrow('exit');
    expect(process.exit).toHaveBeenCalledWith(2);
  });

  it.each(['--gap-minutes', '--skip-seconds'])('rejects negative %s', async (flag) => {
    await expect(run(flag, '-1')).rejects.toThrow('exit');
    expect(process.exit).toHaveBeenCalledWith(2);
  });

  it('uses defaults only for absent flags and a fixed empty-session clock', async () => {
    const result = await run('--scores', '--pool', 'pool.json');
    expect(result.sessionization).toMatchObject({ maxGapMinutes: 15, skipSeconds: 30 });
    expect(result.asOfMs).toBe(0);
    expect(result.ranking).toHaveLength(1);
  });

  it('accepts a positive integer limit and zero thresholds', async () => {
    const result = await run('--pool', 'pool.json', '--limit', '1', '--gap-minutes', '0', '--skip-seconds', '0');
    expect(result.ranking).toHaveLength(1);
    expect(result.sessionization).toMatchObject({ maxGapMinutes: 0, skipSeconds: 0 });
    expect(result.asOfMs).toBe(0);
  });

  it('reports an explicit zero reference for score-only output', async () => {
    const result = await run('--scores', '--as-of-ms', '0');
    expect(result.asOfMs).toBe(0);
    expect(result.scores).toEqual({ tracks: [], artists: [] });
  });

  it.each(['NaN', 'Infinity', 'bad', ''])('rejects malformed --as-of-ms %j', async (value) => {
    await expect(run('--as-of-ms', value)).rejects.toThrow('exit');
  });

  it.each([undefined, String(30 * DAY)])(
    'shares the latest observation or explicit clock %s between scoring and ranking', async (asOf) => {
      const sessions: ListeningSession[] = [
        {
          startMs: 0, endMs: 0, sourceFiles: [],
          segments: [{
            uri: 'spotify:track:1', name: 'Song', artist: 'X',
            startMs: 0, endMs: 0, listenedMs: 200_000,
            outcome: 'completed', endedBy: 'next_track',
          }],
        },
        {
          startMs: 7 * DAY, endMs: 7 * DAY, sourceFiles: [],
          segments: [{
            uri: 'spotify:track:2', name: 'Unscored', artist: 'Y',
            startMs: 7 * DAY, endMs: 7 * DAY, listenedMs: 0,
            outcome: 'unknown', endedBy: 'session_end',
          }],
        },
      ];
      vi.mocked(sessionize).mockReturnValue(sessions);
      const result = await run('--scores', '--pool', 'pool.json', ...(asOf ? ['--as-of-ms', asOf] : []));
      const now = asOf === undefined ? 7 * DAY : Number(asOf);
      expect(result.asOfMs).toBe(now);
      expect(result.scores.tracks[0].evidence[0].decay).toBeCloseTo(0.5 ** (now / DAY / 30), 3);
      expect(result.ranking[0].components.recency).toBeCloseTo(-0.3 * 0.5 ** (now / DAY / 7), 3);
    },
  );

  it('passes the configured tail threshold into scoring', async () => {
    vi.mocked(sessionize).mockReturnValue([{
      startMs: 0, endMs: 40_000, sourceFiles: [],
      segments: [{
        uri: 'spotify:track:1', name: 'Song', artist: 'X',
        startMs: 0, endMs: 40_000, listenedMs: 40_000,
        outcome: 'unknown', endedBy: 'session_end',
      }],
    }]);
    const result = await run('--scores', '--skip-seconds', '50');
    expect(result.scores.tracks).toEqual([]);
  });
});
