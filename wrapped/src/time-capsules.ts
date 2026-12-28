import type { IRawMusicPlay, IRawPodcastPlay, IListeningTimeCapsule } from './types.js';
import { getTehranDayKey } from './wrapped-engine.js';

// Audio time is attributed to a record's timestamp, as in the rest of the report.
// Never invent days in missing archive coverage.
const minutes = (ms: number) => Math.round(ms / 6000) / 10;
interface Day {
  date: string;
  musicMs: number;
  podcastMs: number;
  artists: Set<string>;
  tracks: Map<string, { title: string; artist: string; plays: number; ms: number }>;
  firstSustained: number;
}

export interface ITimeCapsuleDayKeys {
  musicDayKeys?: readonly string[];
  podcastDayKeys?: readonly string[];
}

export function buildTimeCapsules(
  music: readonly IRawMusicPlay[],
  podcasts: readonly IRawPodcastPlay[],
  precomputedDayKeys?: ITimeCapsuleDayKeys,
): IListeningTimeCapsule[] {
  const days = new Map<string, Day>();
  const get = (time: number, precomputed?: string): Day => {
    const date = precomputed || getTehranDayKey(time);
    let d = days.get(date);
    if (!d) {
      d = { date, musicMs: 0, podcastMs: 0, artists: new Set(), tracks: new Map(), firstSustained: Infinity };
      days.set(date, d);
    }
    return d;
  };
  const musicDayKeys = precomputedDayKeys?.musicDayKeys;
  for (let i = 0; i < music.length; i += 1) {
    const p = music[i]!;
    if (!Number.isFinite(p.timestampMs) || p.msPlayed <= 0) continue;
    const d = get(p.timestampMs, musicDayKeys?.[i]);
    d.musicMs += p.msPlayed;
    const sustained = p.reasonEnd === 'trackdone' || p.msPlayed >= 45_000 ||
      (!!p.durationMs && p.msPlayed >= 25_000 && p.msPlayed / p.durationMs >= 0.45);
    if (sustained) { d.artists.add(p.artist); d.firstSustained = Math.min(d.firstSustained, p.timestampMs); }
    const key = p.uri || p.title + '\u0000' + p.artist;
    const t = d.tracks.get(key) ?? { title: p.title, artist: p.artist, plays: 0, ms: 0 };
    t.plays += 1; t.ms += p.msPlayed; d.tracks.set(key, t);
  }
  const podcastDayKeys = precomputedDayKeys?.podcastDayKeys;
  for (let i = 0; i < podcasts.length; i += 1) {
    const p = podcasts[i]!;
    if (!Number.isFinite(p.timestampMs) || p.msPlayed <= 0) continue;
    get(p.timestampMs, podcastDayKeys?.[i]).podcastMs += p.msPlayed;
  }
  const all = [...days.values()];
  const used = new Set<string>();
  const output: IListeningTimeCapsule[] = [];
  const pick = (title: string, detail: (d: Day) => string, candidates: Day[]) => {
    const d = candidates.find(x => !used.has(x.date));
    if (!d) return;
    used.add(d.date);
    output.push({
      title, date: d.date, detail: detail(d),
      musicMinutes: minutes(d.musicMs), podcastMinutes: minutes(d.podcastMs),
      tracks: [...d.tracks.values()].sort((a,b) => b.ms-a.ms || b.plays-a.plays || a.title.localeCompare(b.title))
        .slice(0, 5).map(t => ({title:t.title, artist:t.artist, plays:t.plays, minutes:minutes(t.ms)})),
    });
  };
  pick('The opening track', () => 'The earliest day with a sustained music listen in the records we have. Not necessarily your first day on Spotify.',
    all.filter(d=>Number.isFinite(d.firstSustained)).sort((a,b)=>a.firstSustained-b.firstSustained));
  pick('The marathon', () => 'One of your biggest recorded music days by listening time. Even background listening counts.',
    all.filter(d=>d.musicMs>0).sort((a,b)=>b.musicMs-a.musicMs||a.date.localeCompare(b.date)));
  pick('All ears', () => 'One of your biggest recorded podcast days. This is time listened, not proof of episode completion.',
    all.filter(d=>d.podcastMs>0).sort((a,b)=>b.podcastMs-a.podcastMs||a.date.localeCompare(b.date)));
  pick('A little bit of everything', d=>`${d.artists.size} different artists with sustained plays on this one recorded day.`,
    all.filter(d=>d.artists.size>=2).sort((a,b)=>b.artists.size-a.artists.size||b.musicMs-a.musicMs||a.date.localeCompare(b.date)));
  return output;
}
