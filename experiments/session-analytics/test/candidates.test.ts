import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadPool, parsePool } from '../src/candidates.ts';
import { tempDir } from './fixtures.ts';

describe('parsePool', () => {
  it('reads a valid pool', () => {
    const pool = parsePool({
      generatedAtMs: 1_792_000_000_000,
      source: 'test',
      tracks: [
        { uri: 'spotify:track:1', name: 'One', artists: ['A'], album: 'Album', durationMs: 200_000 },
        { uri: 'spotify:track:2', name: 'Two', artists: ['B', 'C'] },
      ],
    });

    expect(pool.problems).toEqual([]);
    expect(pool.tracks).toHaveLength(2);
    expect(pool.tracks[1].artists).toEqual(['B', 'C']);
    expect(pool.source).toBe('test');
  });

  it('drops invalid entries and reports each one', () => {
    const pool = parsePool({
      tracks: [
        { uri: 'spotify:album:1', name: 'Not A Track', artists: ['A'] },
        { uri: 'spotify:track:2', name: '   ', artists: ['A'] },
        { uri: 'spotify:track:3', name: 'No Artists', artists: [] },
        { uri: 'spotify:track:4', name: 'Good', artists: ['A'] },
      ],
    });

    expect(pool.tracks.map((track) => track.name)).toEqual(['Good']);
    expect(pool.problems).toHaveLength(3);
    expect(pool.problems[0]).toContain('non-track uri');
  });

  it('rejects a payload without a tracks array', () => {
    expect(() => parsePool({ tracks: 'nope' })).toThrow(/tracks array/);
    expect(() => parsePool([])).toThrow(/JSON object/);
  });
});

describe('loadPool', () => {
  it('reads a pool from disk', () => {
    const path = join(tempDir(), 'pool.json');
    writeFileSync(
      path,
      JSON.stringify({ tracks: [{ uri: 'spotify:track:1', name: 'One', artists: ['A'] }] }),
      'utf8',
    );

    const pool = loadPool(path);
    expect(pool.tracks).toHaveLength(1);
  });
});
