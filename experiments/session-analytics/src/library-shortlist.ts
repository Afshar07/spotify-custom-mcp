import { parsePool, type CandidateTrack } from './candidates.ts';
import { rankCandidates, type RankOptions } from './ranking.ts';
import type { ScoreSet } from './scoring.ts';

const dayMs = 86_400_000;
const trackUri = /^spotify:track:[A-Za-z0-9]+$/;

type SaveAge = 'recent' | 'established' | 'older';
type Lane = 'context' | 'older' | 'discovery' | 'library';
type SavedTrack = CandidateTrack & { addedAtMs: number };
export interface LibrarySnapshot {
  reportedTotal: number;
  pageCount: number;
  duplicates: number;
  unusableRows: number;
  tracks: SavedTrack[];
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an object');
  }
  return value as Record<string, unknown>;
}

// The cursor chain must reach the declared end. A recent page alone cannot
// silently become a full-library snapshot.
export function readLibraryPages(input: unknown): LibrarySnapshot {
  if (!Array.isArray(input) || input.length === 0) throw new Error('Expected all Liked Songs pages');
  const pages = input.map(object);
  const total = pages[0].total;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
    throw new Error('Invalid Liked Songs total');
  }
  const tracks = new Map<string, SavedTrack>();
  let offset = 0;
  let duplicates = 0;
  let unusableRows = 0;
  for (const [i, page] of pages.entries()) {
    if (page.total !== total || page.offset !== offset || !Array.isArray(page.items) ||
        page.retrieved !== page.items.length || (page.items.length === 0 && total > 0)) {
      throw new Error('Incomplete or inconsistent Liked Songs snapshot');
    }
    offset += page.items.length;
    const final = i === pages.length - 1;
    if (offset > total || (final ? offset !== total || page.nextOffset != null :
      offset >= total || page.nextOffset !== offset)) {
      throw new Error('Incomplete or inconsistent Liked Songs cursor chain');
    }
    for (const raw of page.items) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        unusableRows++;
        continue;
      }
      const parsed = parsePool({ tracks: [raw] });
      const t = parsed.tracks[0];
      if (!t || !trackUri.test(t.uri)) {
        unusableRows++;
        continue;
      }
      const date = object(raw).addedAt;
      const addedAtMs = typeof date === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(date) ?
        Date.parse(date) : NaN;
      if (!Number.isFinite(addedAtMs)) throw new Error('Liked Songs track is missing a timestamp');
      const existing = tracks.get(t.uri);
      if (existing) duplicates++;
      if (!existing || addedAtMs < existing.addedAtMs) tracks.set(t.uri, { ...t, addedAtMs });
    }
  }
  return { reportedTotal: total, pageCount: pages.length, duplicates, unusableRows, tracks: [...tracks.values()] };
}

function saveAge(addedAtMs: number, asOfMs: number): SaveAge {
  const ageDays = (asOfMs - addedAtMs) / dayMs;
  return ageDays >= 365 ? 'older' : ageDays >= 90 ? 'established' : 'recent';
}
const counts = (): Record<SaveAge, number> => ({ recent: 0, established: 0, older: 0 });
const normalize = (artist: string) => artist.trim().toLowerCase();

export interface ShortlistOptions {
  asOfMs: number;
  limit?: number;
  preferredArtists?: string[];
  session?: RankOptions['session'];
  catalog?: { generatedAtMs: number; tracks: CandidateTrack[] };
}

/** Select from the entire as-of library. This does not change affinity weights. */
export function buildLibraryShortlist(library: LibrarySnapshot, scores: ScoreSet, options: ShortlistOptions) {
  const { asOfMs, session, catalog, limit = 10 } = options;
  if (!Number.isFinite(asOfMs) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Expected a finite cutoff and an integer limit between 1 and 100');
  }
  if (catalog && (!Number.isFinite(catalog.generatedAtMs) || catalog.generatedAtMs > asOfMs)) {
    throw new Error('Catalog snapshot must be dated at or before the cutoff');
  }
  const eligible = library.tracks.filter(t => t.addedAtMs <= asOfMs);
  const byUri = new Map(eligible.map(t => [t.uri, t]));
  const known = new Set(scores.tracks.flatMap(t => t.uri ? [t.uri] : []));
  const discovery = new Map<string, CandidateTrack>();
  for (const t of catalog?.tracks ?? []) {
    if (trackUri.test(t.uri) && !byUri.has(t.uri) && !known.has(t.uri) && !discovery.has(t.uri)) {
      discovery.set(t.uri, t);
    }
  }
  const preferred = new Set((options.preferredArtists ?? []).map(normalize).filter(Boolean));
  if (preferred.size === 0) {
    for (const s of session?.segments ?? []) if (s.artist) preferred.add(normalize(s.artist));
  }
  const all = [...eligible, ...discovery.values()];
  const ranked = rankCandidates({ tracks: all, problems: [] }, scores, {
    nowMs: asOfMs, limit: all.length, session,
  });
  const matches = (t: CandidateTrack) => t.artists.some(a => preferred.has(normalize(a)));
  const liked = ranked.filter(t => byUri.has(t.uri));
  const fresh = ranked.filter(t => discovery.has(t.uri));
  const inContext = liked.filter(matches);
  const favorContext = <T extends CandidateTrack>(items: T[]) =>
    [...items.filter(matches), ...items.filter(t => !matches(t))];
  const selected: Array<(typeof ranked)[number] & { lane: Lane; saveAge?: SaveAge }> = [];
  const selectedUris = new Set<string>();
  const ageFor = (uri: string) => {
    const saved = byUri.get(uri);
    return saved ? saveAge(saved.addedAtMs, asOfMs) : undefined;
  };
  function add(items: typeof ranked, lane: Lane, slots: number) {
    for (const t of items) {
      if (slots <= 0 || selected.length === limit) break;
      if (selectedUris.has(t.uri)) continue;
      const age = ageFor(t.uri);
      selected.push({ ...t, lane, ...(age ? { saveAge: age } : {}) });
      selectedUris.add(t.uri);
      slots--;
    }
  }
  const reserve = Math.floor(limit / 5);
  add(inContext, 'context', Math.ceil(limit / 2));
  add(favorContext(liked.filter(t => ageFor(t.uri) === 'older')), 'older', reserve);
  add(favorContext(fresh), 'discovery', reserve);
  add(favorContext(liked), 'library', limit);
  add(favorContext(fresh), 'discovery', limit);

  const eligibleLikeAges = counts(), selectedLikeAges = counts();
  for (const t of liked) eligibleLikeAges[ageFor(t.uri)!]++;
  for (const t of selected) if (t.saveAge) selectedLikeAges[t.saveAge]++;
  return {
    asOfMs, selected,
    coverage: {
      reportedTotal: library.reportedTotal, pageCount: library.pageCount,
      uniqueLikedTracks: library.tracks.length, duplicateRows: library.duplicates, unusableRows: library.unusableRows,
      notYetLikedAtCutoff: library.tracks.length - eligible.length,
      eligibleLikeAges, selectedLikeAges, contextMatches: inContext.length,
      discoveryEligible: fresh.length,
    },
  };
}
