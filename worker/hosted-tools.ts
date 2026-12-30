export const PLAYBACK_TOOLS = [
  'get_playback_state', 'get_currently_playing', 'get_playback_queue', 'get_available_devices',
] as const;

export const BASE_READ_TOOLS = [
  'search_tracks', 'list_my_playlists', 'get_playlist_items', 'get_recently_played',
  'get_playlist_summary', 'get_artist_albums', 'get_album_tracks', 'get_track_details', 'analyze_playlist',
  'compare_playlists', 'search_podcasts', 'search_episodes', 'get_podcast_details', 'get_podcast_episodes',
  ...PLAYBACK_TOOLS,
] as const;

export function isPlaybackTool(name: string): boolean {
  return (PLAYBACK_TOOLS as readonly string[]).includes(name);
}

export const LIBRARY_READ_TOOLS = [
  'get_liked_tracks', 'get_top_items', 'get_saved_episodes', 'get_saved_podcasts', 'get_listened_episodes',
] as const;

export const LIBRARY_WRITE_TOOLS = ['add_liked_tracks', 'save_episode'] as const;
export const PLAYBACK_CONTROL_TOOLS = ['control_playback'] as const;
export const PLAYLIST_ADD = 'add_playlist_items';
export const PLAYLIST_EDIT_TOOLS = [
  'add_unique_playlist_items', 'remove_playlist_items', 'reorder_playlist_items',
  'replace_playlist_items', 'update_playlist_details', 'suggest_playlist_flow', 'set_playlist_cover',
] as const;
export const PLAYLIST_CREATE_TOOLS = ['create_playlist', 'generate_playlist'] as const;
export const RECOMMENDATION_V3_TOOLS = [
  'recommend_music',
  'recommend_podcasts',
  'inspect_taste_profile',
] as const;

export type TToolPolicy =
  | 'read'
  | 'library-read'
  | 'library-write'
  | 'playback-control'
  | 'playlist-add'
  | 'playlist-edit'
  | 'playlist-create'
  | 'recommendation'
  | 'recommendation-v3';

const policies = new Map<string, TToolPolicy>([
  ['get_personal_recommendations', 'recommendation'],
  ['submit_recommendation_feedback', 'recommendation'],
  ['pick_drive_podcast', 'library-read'],
  ...RECOMMENDATION_V3_TOOLS.map(name => [name, 'recommendation-v3'] as const),
  ...BASE_READ_TOOLS.map(name => [name, 'read'] as const),
  ...LIBRARY_READ_TOOLS.map(name => [name, 'library-read'] as const),
  ...LIBRARY_WRITE_TOOLS.map(name => [name, 'library-write'] as const),
  ...PLAYBACK_CONTROL_TOOLS.map(name => [name, 'playback-control'] as const),
  [PLAYLIST_ADD, 'playlist-add'],
  ...PLAYLIST_EDIT_TOOLS.map(name => [name, 'playlist-edit'] as const),
  ...PLAYLIST_CREATE_TOOLS.map(name => [name, 'playlist-create'] as const),
]);

export function hostedToolPolicy(name: string): TToolPolicy | undefined {
  return policies.get(name);
}

const playbackControlRequests = new Map<string, string>([
  ['/v1/me/player', 'PUT'],
  ['/v1/me/player/play', 'PUT'],
  ['/v1/me/player/pause', 'PUT'],
  ['/v1/me/player/seek', 'PUT'],
  ['/v1/me/player/volume', 'PUT'],
  ['/v1/me/player/repeat', 'PUT'],
  ['/v1/me/player/shuffle', 'PUT'],
  ['/v1/me/player/next', 'POST'],
  ['/v1/me/player/previous', 'POST'],
  ['/v1/me/player/queue', 'POST'],
]);

/** Hosted playback control may call only these player endpoints with the matching method. */
export function isPlaybackControlRequest(method: string, pathname: string): boolean {
  return playbackControlRequests.get(pathname) === method;
}
