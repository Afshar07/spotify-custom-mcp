import { z } from 'zod';

export interface DriveEpisode {
  id: string;
  spotifyEpisodeId: string;
  show: string;
  title: string;
  minutes: number;
  description: string;
  url: string;
  topics: string[];
  affinity?: number;
  spotifyProgress?: DriveProgress;
  artworkUrl?: string;
  showArtworkUrl?: string;
  spotifyShowId?: string;
  releaseDate?: string;
}

export interface DriveProgress {
  positionSeconds: number;
  totalSeconds: number;
  checkedAt: number;
}

export interface DriveCatalog {
  // Revision changes once per refreshed selection window.
  revision: string;
  episodes: DriveEpisode[];
  finished: string[];
}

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
  reason: string; durationLabel: string; startSeconds: number | null; spotifyEpisodeId?: string; spotifyProgress?: DriveProgress; artworkUrl?: string; showArtworkUrl?: string; spotifyShowId?: string; releaseDate?: string }
export interface DriveState {
  topic: string; id?: string; revision: number; excluded: string[];
  active?: { id: string; seconds: number | null; episode?: DriveEpisode };
  current?: DriveEpisode;
  catalogRevision?: string;
  shown?: string[];
  receipts: { key: string; input: string; result: Pick | null }[];
}
export const initialDrive = (): DriveState => ({ topic: '', revision: 0, excluded: [], receipts: [] });

/** Only the current revision is allowed to name a target; no arbitrary Spotify URI input. */
export function driveSpotifyUri(state: DriveState, expectedPick: string): string | undefined {
  if (!state.id || expectedPick !== state.id + '-' + state.revision) return;
  const episode = state.current;
  return episode && 'spotify:episode:' + episode.spotifyEpisodeId;
}

export function selectDrive(state: DriveState, args: Input, catalog: DriveCatalog): Pick | null {
  const { action, requestId } = args;
  const fingerprint = JSON.stringify(args);
  const prior = state.receipts.find(r => r.key === requestId);
  if (prior) {
    if (prior.input !== fingerprint) throw Error('Request ID already used.');
    return prior.result?.spotifyEpisodeId && catalog.finished.includes(prior.result.spotifyEpisodeId) ? null : prior.result;
  }
  const token = () => state.id + '-' + state.revision;
  const mutation = action !== 'drive' && action !== 'continue';
  if (mutation && (!requestId || !args.expectedPick)) throw Error('Supply requestId and expectedPick from the current pick.');
  if (args.expectedPick && args.expectedPick !== token()) throw Error('Pick changed. Refresh before acting.');
  const topic = args.topic?.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const changed = topic !== undefined && topic !== state.topic;
  if (changed && mutation) throw Error('Choose For this drive to change topic.');
  if (changed) state.topic = topic;
  const eligible = (episode?: DriveEpisode) => !!episode && !catalog.finished.includes(episode.id)
    && !state.excluded.includes(episode.id);
  if (state.active && catalog.finished.includes(state.active.id)) delete state.active;
  const previous = state.current ?? catalog.episodes.find(item => item.id === state.id);
  const stale = state.catalogRevision !== catalog.revision;
  if (action === 'progress' && previous && eligible(previous)) {
    if ((args.positionSeconds ?? 0) >= previous.minutes * 60) throw Error('Use finish for a completed episode.');
    state.active = { id: previous.id, seconds: args.positionSeconds ?? null, episode: previous };
  }
  if (action === 'dislike' && previous && !state.excluded.includes(previous.id)) state.excluded.push(previous.id);
  if ((action === 'dislike' || action === 'finish') && state.active?.id === previous?.id) delete state.active;
  const words = state.topic.match(/[\p{L}\p{N}]+/gu) ?? [];
  const available = catalog.episodes.filter(eligible);
  const ranked = available.map(item => {
    const searchable = [...item.topics, item.title, item.show, item.description].join(' ').normalize('NFKC').toLowerCase();
    const terms = new Set(searchable.match(/[\p{L}\p{N}]+/gu) ?? []);
    const matches = words.filter(word => terms.has(word));
    return { item, matches };
  }).sort((a, b) => b.matches.length - a.matches.length || (b.item.affinity ?? 0) - (a.item.affinity ?? 0));
  const unseen = ranked.filter(({ item }) => item.id !== previous?.id && !(state.shown ?? []).includes(item.id));
  const continuing = action === 'continue' || (action === 'drive' && !topic && !!state.active);
  let item: DriveEpisode | undefined;
  if (continuing) {
    const active = available.find(episode => episode.id === state.active?.id)
      ?? available.find(episode => episode.id === state.id && (episode.spotifyProgress?.positionSeconds ?? 0) > 0)
      ?? (action === 'continue' ? ranked.find(({ item }) => (item.spotifyProgress?.positionSeconds ?? 0) > 0)?.item : undefined);
    // A previous-day record is not proof that Spotify still considers it unfinished.
    item = eligible(active) ? active : undefined;
  } else if (action === 'progress') {
    item = eligible(previous) && available.some(ep => ep.id === previous?.id) ? previous : undefined;
  } else if (action === 'different') {
    item = unseen.find(entry => entry.item.show !== previous?.show)?.item ?? unseen[0]?.item;
  } else if (action === 'drive' && !changed && !stale) {
    item = available.find(episode => episode.id === state.id) ?? unseen[0]?.item;
  } else {
    item = unseen[0]?.item;
  }
  if (item?.id !== state.id || changed || mutation) state.revision++;
  state.id = item?.id;
  state.current = item;
  state.catalogRevision = catalog.revision;
  if (item && !(state.shown ?? []).includes(item.id)) state.shown = [...(state.shown ?? []).slice(-95), item.id];
  const fits = ranked.find(entry => entry.item.id === item?.id)?.matches.length;
  const durationLabel = args.budgetMinutes && item
    ? (item.minutes > args.budgetMinutes ? 'Good across several drives' : 'Fits this drive') : item?.minutes + ' min';
  const spotifyProgress = item?.spotifyProgress;
  const resumingSpotify = !!spotifyProgress && spotifyProgress.positionSeconds > 0;
  const position = resumingSpotify ? spotifyProgress.positionSeconds : continuing && state.active?.id === item?.id
    ? state.active?.seconds ?? null : 0;
  const result = item ? {
    pickId: token(), show: item.show, title: item.title, minutes: item.minutes, url: item.url, description: publisherContext(item.description),
    reason: resumingSpotify ? 'You started this episode on Spotify.' : continuing ? 'You marked this episode as started.' : fits ? 'Matches your topic: ' + state.topic : item.affinity ? 'From a show you’ve listened to recently.' : 'An episode you haven’t finished on Spotify.',
    spotifyEpisodeId: item.spotifyEpisodeId, durationLabel, startSeconds: position,
    ...(spotifyProgress && { spotifyProgress }),
    ...(item.artworkUrl && { artworkUrl: item.artworkUrl }),
    ...(item.showArtworkUrl && { showArtworkUrl: item.showArtworkUrl }),
    ...(item.spotifyShowId && { spotifyShowId: item.spotifyShowId }),
    ...(item.releaseDate && { releaseDate: item.releaseDate }),
  } : null;
  if (requestId) state.receipts = [...state.receipts.slice(-31), { key: requestId, input: fingerprint, result }];
  return result;
}
