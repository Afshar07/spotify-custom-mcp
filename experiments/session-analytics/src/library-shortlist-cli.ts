import { readFileSync } from 'node:fs';
import { readCaptures, toTimeline } from './capture.ts';
import { loadPool } from './candidates.ts';
import { buildLibraryShortlist, readLibraryPages } from './library-shortlist.ts';
import { score } from './scoring.ts';
import { sessionize } from './sessionize.ts';

const [likesFile, configFile, ...extra] = process.argv.slice(2);
if (!likesFile || !configFile || extra.length) {
  throw new Error('Usage: library-shortlist-cli.ts LIKED_PAGES.json CONFIG.json');
}
const config = JSON.parse(readFileSync(configFile, 'utf8')) as {
  asOf: string; limit?: number; preferredArtists?: string[];
  captureDirectory?: string; catalogFile?: string;
};
const asOfMs = typeof config.asOf === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(config.asOf) ?
  Date.parse(config.asOf) : NaN;
if (!Number.isFinite(asOfMs)) throw new Error('Set asOf to an ISO timestamp with a timezone');
if (config.preferredArtists !== undefined && (!Array.isArray(config.preferredArtists) ||
  config.preferredArtists.some(a => typeof a !== 'string'))) throw new Error('Invalid preferredArtists');

const library = readLibraryPages(JSON.parse(readFileSync(likesFile, 'utf8')));
const data = config.captureDirectory ? readCaptures(config.captureDirectory) : { captures: [], problems: [] };
const catalog = config.catalogFile ? loadPool(config.catalogFile) : undefined;
if (data.problems.length || catalog?.problems.length) throw new Error('Invalid local capture or catalog input');
if (catalog && catalog.generatedAtMs === undefined) throw new Error('Catalog snapshot needs generatedAtMs');
const prefix = data.captures.map(c => ({ ...c, events: c.events.filter(e =>
  Math.max(c.header.started_at_ms, e.received_at_ms, e.posted_at_ms ?? 0) <= asOfMs),
}));
const sessions = sessionize(toTimeline(prefix));
const last = sessions.at(-1);
const result = buildLibraryShortlist(library, score(sessions, { nowMs: asOfMs }), {
  asOfMs, limit: config.limit, preferredArtists: config.preferredArtists,
  session: last && asOfMs - last.endMs <= 15 * 60_000 ? last : undefined,
  catalog: catalog && { generatedAtMs: catalog.generatedAtMs!, tracks: catalog.tracks },
});
console.log(JSON.stringify(result, null, 2));
