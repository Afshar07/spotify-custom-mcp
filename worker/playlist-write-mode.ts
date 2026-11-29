import { spotifyIdSchema } from '../src/utils/uri.js';

export interface IPlaylistWriteVars {
  PLAYLIST_WRITE_MODE?: string;
  PLAYLIST_WRITE_PILOT_ID?: string;
}

export function playlistWriteMode(env: IPlaylistWriteVars): 'off' | 'pilot' | 'owned' {
  if (env.PLAYLIST_WRITE_MODE === 'owned') return 'owned';
  if (env.PLAYLIST_WRITE_MODE === 'pilot' && spotifyIdSchema.safeParse(env.PLAYLIST_WRITE_PILOT_ID).success) {
    return 'pilot';
  }
  return 'off';
}
