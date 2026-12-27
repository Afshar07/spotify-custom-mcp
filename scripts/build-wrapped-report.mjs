// Local-only report generator: never bundle real data into Android assets.
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLocalOrSampleWrappedStory } from '../wrapped/src/local-loader.ts';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = process.argv[2];
if (!output || !process.env.WRAPPED_DATA_DIR) throw new Error('Set WRAPPED_DATA_DIR and provide a private output path.');
const { story } = loadLocalOrSampleWrappedStory(root);
if (story.integrity.datasetMode !== 'real_local_disk') throw new Error('No real snapshot. Refusing to publish sample data.');
// Optional notes are supplied in a local private JSON file, not hardcoded into source.
if (process.env.WRAPPED_PERSONAL_NOTES_FILE) {
  const notes = JSON.parse(await readFile(process.env.WRAPPED_PERSONAL_NOTES_FILE, 'utf8'));
  if (!Array.isArray(notes) || notes.length > 8 || notes.some(n =>
    !n || typeof n.title !== 'string' || n.title.length > 100 ||
    typeof n.text !== 'string' || n.text.length > 1000 ||
    (n.evidence !== undefined && (typeof n.evidence !== 'string' || n.evidence.length > 500))
  )) throw new Error('Invalid private listening notes.');
  story.personalNotes = notes.map(({title,text,evidence}) => ({title,text,...(evidence ? {evidence} : {})}));
}
const payload = JSON.stringify(story);
if (Buffer.byteLength(payload) > 500 * 1024) throw new Error('Wrapped report exceeds private response limit.');
await writeFile(output, payload, { mode: 0o600 });
console.log(JSON.stringify({ bytes: Buffer.byteLength(payload), music: story.integrity.totalMusicPlays, podcasts: story.integrity.totalPodcastPlays, coverageGaps: story.integrity.coverageGaps.length, language: story.podcasts.languageSplit, shows: story.podcasts.topShows.slice(0, 2).map(x=>({show:x.showName,language:x.language})) }));
