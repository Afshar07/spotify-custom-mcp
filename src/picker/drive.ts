import { z } from 'zod';

// Reviewed publisher catalog. Stable IDs are also the durable progress keys.
const catalog = [
  { id: 'sqlite', spotifyEpisodeId: '0UZ6mJUgl2qZkKWvfpatdY', show: 'Changelog Interviews', title: 'Why SQLite succeeded as a database', minutes: 79,
    description: 'SQLite creator Richard Hipp explains how the database began, how the project funds development, and why so many applications use it.',
    url: 'https://changelog.com/podcast/201', topics: ['engineering', 'database', 'sqlite', 'software'] },
  { id: 'parang', spotifyEpisodeId: '5ZDCb7ebKi1uEc762Ai2l5', show: 'طبقه ۱۶', title: 'تورج پرنگ · Touraj Parang', minutes: 101,
    description: 'A Persian interview with Touraj Parang about startup acquisitions and his experience as a founder and technology executive.',
    url: 'https://podcasts.apple.com/us/podcast/id1522543116?i=1000803057279', topics: ['persian', 'business', 'interview', 'startup', 'فارسی', 'کسب'] },
  { id: 'go', spotifyEpisodeId: '3bUgYexIFQhm0Rfh9IcLzu', show: 'Go Time', title: "It’s Go Time!", minutes: 33,
    description: 'The hosts introduce the Go programming show and discuss Go news that caught their attention.',
    url: 'https://changelog.com/gotime/1', topics: ['engineering', 'programming', 'go', 'software'] },
  { id: 'peak-llm', spotifyEpisodeId: '4iCnNdtU6eCWMbnQFzhSLT', show: 'Changelog News', title: 'Please let this be Peak LLM', minutes: 11,
    description: 'A developer news roundup covers a language model embedded in a font, SQL Studio, and alternatives to mocking in tests.',
    url: 'https://changelog.com/news/100', topics: ['engineering', 'database', 'testing', 'ai', 'news'] },
];

// Catalog updates must supply plain editorial copy. Discard malformed or encoded
// markup rather than displaying it or guessing what a publisher meant.
export function publisherContext(text: string | undefined): string {
  const cleaned = text?.trim().replace(/\s+/g, ' ');
  if (!cleaned || /[<>]|&(?:#\w+|[a-z]+);/i.test(cleaned)) return 'Publisher summary unavailable.';
  return Array.from(cleaned).length <= 320 ? cleaned : Array.from(cleaned).slice(0, 319).join('').trimEnd() + '…';
}

export const driveInput = z.object({
  action: z.enum(['drive', 'continue', 'different', 'another', 'dislike', 'progress', 'finish']).default('drive'),
  topic: z.string().max(120).optional(), budgetMinutes: z.number().int().min(1).max(1440).optional(),
  positionSeconds: z.number().int().nonnegative().max(86400).optional(),
  expectedPick: z.string().max(80).optional(), requestId: z.string().min(1).max(80).optional(),
}).strict();
type Input = z.infer<typeof driveInput>;
interface Pick { pickId: string; show: string; title: string; minutes: number; description: string; url: string;
  reason: string; durationLabel: string; startSeconds: number | null; spotifyEpisodeId?: string }
export interface DriveState {
  topic: string; id?: string; revision: number; excluded: string[];
  active?: { id: string; seconds: number | null };
  receipts: { key: string; input: string; result: Pick | null }[];
}
export const initialDrive = (): DriveState => ({ topic: '', revision: 0, excluded: [], receipts: [] });

/** Only the current revision is allowed to name a target; no arbitrary Spotify URI input. */
export function driveSpotifyUri(state: DriveState, expectedPick: string): string | undefined {
  if (!state.id || expectedPick !== state.id + '-' + state.revision) return;
  const episode = catalog.find(item => item.id === state.id);
  return episode && 'spotify:episode:' + episode.spotifyEpisodeId;
}

export function selectDrive(state: DriveState, args: Input): Pick | null {
  const { action, requestId } = args;
  const fingerprint = JSON.stringify(args);
  const prior = state.receipts.find(r => r.key === requestId);
  if (prior) {
    if (prior.input !== fingerprint) throw Error('Request ID already used.');
    return prior.result;
  }
  const token = () => state.id + '-' + state.revision;
  const mutation = action !== 'drive' && action !== 'continue';
  if (mutation && (!requestId || !args.expectedPick)) throw Error('Supply requestId and expectedPick from the current pick.');
  if (args.expectedPick && args.expectedPick !== token()) throw Error('Pick changed. Refresh before acting.');
  const topic = args.topic?.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const changed = topic !== undefined && topic !== state.topic;
  if (changed && mutation) throw Error('Choose For this drive to change topic.');
  if (changed) state.topic = topic;
  const previous = catalog.find(item => item.id === state.id);
  if (action === 'progress' && previous) {
    if ((args.positionSeconds ?? 0) >= previous.minutes * 60) throw Error('Use finish for a completed episode.');
    state.active = { id: previous.id, seconds: args.positionSeconds ?? null };
  }
  if (action === 'dislike' && previous && !state.excluded.includes(previous.id)) state.excluded.push(previous.id);
  if ((action === 'dislike' || action === 'finish') && state.active?.id === previous?.id) delete state.active;
  const words = state.topic.split(' ').filter(Boolean);
  const available = catalog.filter(item => !state.excluded.includes(item.id));
  const ranked = available.map(item => {
    const searchable = [...item.topics, item.title.toLowerCase(), item.show.toLowerCase()];
    const matches = words.filter(word => searchable.some(text => text.includes(word)));
    return { item, matches };
  }).sort((a, b) => b.matches.length - a.matches.length);
  const matching = ranked.filter(entry => entry.matches.length > 0);
  const shortlist = matching.length ? matching : ranked;
  // A generic drive request resolves to Continue only for explicitly started media.
  const continuing = action === 'continue' || (action === 'drive' && !topic && !!state.active);
  let item: typeof previous;
  if (continuing) {
    item = available.find(episode => episode.id === state.active?.id);
  } else if (action === 'progress') {
    item = previous;
  } else if (action === 'different') {
    item = ranked.find(entry => entry.item.show !== previous?.show)?.item;
  } else if (action === 'another' || action === 'finish') {
    const rotation = shortlist.length === 1 && shortlist[0]?.item.id === previous?.id ? ranked : shortlist;
    const index = rotation.findIndex(entry => entry.item.id === previous?.id);
    if (rotation.length) item = rotation[(index + 1) % rotation.length].item;
  } else {
    item = (!changed && available.find(episode => episode.id === state.id)) || shortlist[0]?.item;
  }
  if (item || action === 'dislike') {
    if (item?.id !== state.id || changed || mutation) state.revision++;
    state.id = item?.id;
  }
  const fits = ranked.find(entry => entry.item.id === item?.id)?.matches.length;
  const durationLabel = args.budgetMinutes && item
    ? (item.minutes > args.budgetMinutes ? 'Good across several drives' : 'Fits this drive') : item?.minutes + ' min';
  const result = item ? {
    pickId: token(), show: item.show, title: item.title, minutes: item.minutes, url: item.url, description: publisherContext(item.description),
    reason: continuing ? 'You marked this episode as started.' : fits ? 'Matches your topic: ' + state.topic : 'From the curated publisher catalog.',
    spotifyEpisodeId: item.spotifyEpisodeId, durationLabel, startSeconds: continuing ? state.active?.seconds ?? null : 0,
  } : null;
  if (requestId) state.receipts = [...state.receipts.slice(-31), { key: requestId, input: fingerprint, result }];
  return result;
}
