import { describe, expect, it } from 'vitest';
import { buildLibraryShortlist, readLibraryPages } from '../src/library-shortlist.ts';
import type { ListeningSession } from '../src/sessionize.ts';

const cutoff = Date.parse('2026-12-01T00:00:00Z');
const emptyScores = { tracks: [], artists: [] };
const row = (id: string, addedAt = '2026-11-01T00:00:00Z', artist = 'Favorite') =>
  ({ uri: 'spotify:track:' + id, name: 'Song ' + id, artists: [artist], addedAt });
const old = '2021-08-03T00:00:00Z';
const pages = [
  { total: 15, offset: 0, retrieved: 10, nextOffset: 10,
    items: Array.from({ length: 10 }, (_, i) => row('R' + i)) },
  { total: 15, offset: 10, retrieved: 5,
    items: [row('O0', old), row('O1', old), row('O2', old, 'Other'),
      row('E0', '2026-06-01T00:00:00Z'), row('F0', '2027-01-01T00:00:00Z')] },
];

describe('full-library shortlist', () => {
  it('refuses partial pages, gaps and changing totals', () => {
    expect(() => readLibraryPages(pages.slice(0, 1))).toThrow(/incomplete/i);
    expect(() => readLibraryPages([pages[0], { ...pages[1], offset: 11 }])).toThrow(/inconsistent/i);
    expect(() => readLibraryPages([pages[0], { ...pages[1], total: 16 }])).toThrow(/inconsistent/i);
  });

  it('draws from older pages, budgets discovery and filters future likes', () => {
    const library = readLibraryPages(pages);
    const opts = { asOfMs: cutoff, limit: 10, preferredArtists: [' favorite '],
      catalog: { generatedAtMs: cutoff, tracks: [row('D0'), row('D1'), row('R0')] } };
    const result = buildLibraryShortlist(library, emptyScores, opts);
    expect(result.selected).toHaveLength(10);
    expect(result.coverage).toMatchObject({
      reportedTotal: 15, pageCount: 2, notYetLikedAtCutoff: 1,
      eligibleLikeAges: { recent: 10, established: 1, older: 3 },
      discoveryEligible: 2,
    });
    expect(result.coverage.selectedLikeAges.older).toBeGreaterThanOrEqual(2);
    expect(result.selected.filter(t => t.lane === 'discovery').length).toBe(2);
    expect(result.selected.some(t => t.uri.endsWith(':F0'))).toBe(false);
    expect(new Set(result.selected.map(t => t.uri)).size).toBe(10);
    expect(buildLibraryShortlist(library, emptyScores, opts)).toEqual(result);
  });

  it('excludes current-session plays and backfills when a lane lacks candidates', () => {
    const library = readLibraryPages(pages);
    const session: ListeningSession = {
      startMs: cutoff - 120_000,
      endMs: cutoff - 60_000,
      sourceFiles: ['fixture'],
      segments: [{
        uri: 'spotify:track:R0',
        name: 'Song R0',
        artist: 'Favorite',
        startMs: cutoff - 120_000,
        endMs: cutoff - 60_000,
        listenedMs: 60_000,
        outcome: 'completed',
        endedBy: 'session_end',
      }],
    };
    const result = buildLibraryShortlist(library, emptyScores, { asOfMs: cutoff, session });
    expect(result.selected).toHaveLength(10);
    expect(result.selected.map(t => t.uri)).not.toContain('spotify:track:R0');
    expect(result.selected.some(t => t.lane === 'discovery')).toBe(false);
  });

  it('does not use a future catalog snapshot', () => {
    expect(() => buildLibraryShortlist(readLibraryPages(pages), emptyScores, {
      asOfMs: cutoff, catalog: { generatedAtMs: cutoff + 1, tracks: [row('D0')] },
    })).toThrow(/at or before/i);
  });

  it('counts unusable metadata without hiding incomplete pagination', () => {
    const snapshot = readLibraryPages([{ total: 2, offset: 0, retrieved: 2, nextOffset: null,
      items: [row('A'), { ...row('Unavailable'), name: '', artists: [] }] }]);
    expect(snapshot).toMatchObject({ reportedTotal: 2, unusableRows: 1 });
    expect(snapshot.tracks).toHaveLength(1);
  });

  it('deduplicates tracks and rejects invalid timestamps rather than dropping a page', () => {
    const duplicate = row('D1', old);
    expect(readLibraryPages([{ total: 2, offset: 0, retrieved: 2, nextOffset: null,
      items: [row('D1'), duplicate] }])).toMatchObject({ duplicates: 1, tracks: [
      { uri: 'spotify:track:D1', addedAtMs: Date.parse(old) },
    ] });
    expect(() => readLibraryPages([{ total: 1, offset: 0, retrieved: 1, nextOffset: null,
      items: [row('D1', '2026-02-01')] }])).toThrow(/timestamp/i);
  });
});
