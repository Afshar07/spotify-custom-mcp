export const BASE_READ_TOOLS = [
  'search_tracks', 'list_my_playlists', 'get_playlist_items', 'get_recently_played',
  'get_playlist_summary', 'get_artist_albums', 'get_album_tracks', 'analyze_playlist',
  'compare_playlists', 'search_podcasts', 'search_episodes', 'get_podcast_details', 'get_podcast_episodes',
] as const;

export const LIBRARY_READ_TOOLS = [
  'get_liked_tracks', 'get_top_items', 'get_saved_episodes', 'get_saved_podcasts',
] as const;

export const LIBRARY_WRITE_TOOLS = ['add_liked_tracks', 'save_episode'] as const;
export const PLAYLIST_ADD = 'add_playlist_items';
export const PLAYLIST_EDIT_TOOLS = [
  'add_unique_playlist_items', 'remove_playlist_items', 'reorder_playlist_items',
  'replace_playlist_items', 'update_playlist_details', 'suggest_playlist_flow', 'set_playlist_cover',
] as const;
export const PLAYLIST_CREATE_TOOLS = ['create_playlist', 'generate_playlist'] as const;

export type TToolPolicy = 'read' | 'library-read' | 'library-write' | 'playlist-add' | 'playlist-edit' | 'playlist-create';

const policies = new Map<string, TToolPolicy>([
  ...BASE_READ_TOOLS.map(name => [name, 'read'] as const),
  ...LIBRARY_READ_TOOLS.map(name => [name, 'library-read'] as const),
  ...LIBRARY_WRITE_TOOLS.map(name => [name, 'library-write'] as const),
  [PLAYLIST_ADD, 'playlist-add'],
  ...PLAYLIST_EDIT_TOOLS.map(name => [name, 'playlist-edit'] as const),
  ...PLAYLIST_CREATE_TOOLS.map(name => [name, 'playlist-create'] as const),
]);

export function hostedToolPolicy(name: string): TToolPolicy | undefined {
  return policies.get(name);
}
