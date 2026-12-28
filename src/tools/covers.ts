import { z } from 'zod';
import { INVALID_COVER_PATH_ERROR, MAX_COVER_PAYLOAD, validateCoverJpeg } from '../services/playlist-cover-data.js';
import { spotifyIdSchema } from '../utils/uri.js';
import { errorResult, jsonResult, type IToolContext } from './shared.js';

const FS_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']);

function isFilesystemError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && typeof error.code === 'string'
    && FS_ERROR_CODES.has(error.code),
  );
}

export function registerCoverTools(
  { registerTool, spotify }: IToolContext,
  readImage?: (path: string) => Promise<string>,
): void {
  registerTool('set_playlist_cover', {
    description: `Upload generated cover art to a playlist you own. ${readImage
      ? 'Provide exactly one local JPEG imagePath inside the Spotify Curator covers directory or jpegBase64.'
      : 'Provide the generated JPEG as jpegBase64.'} Encoded payload max 256 KB. dryRun defaults true and validates without uploading. For new playlists generate creative art matching their context by default, never including the user name. Missing ugc-image-upload permission requires Spotify browser consent, not new API keys.`,
    inputSchema: {
      playlistId: spotifyIdSchema,
      ...(readImage ? { imagePath: z.string().min(1).max(4096).optional() } : {}),
      jpegBase64: z.string().min(1).max(MAX_COVER_PAYLOAD).optional(),
      dryRun: z.boolean().default(true),
    },
  }, async ({ playlistId, imagePath, jpegBase64, dryRun }) => {
    try {
      let image: string | false | undefined;
      if (readImage && imagePath && !jpegBase64) {
        try {
          image = await readImage(imagePath);
        } catch (error) {
          throw isFilesystemError(error) ? new Error(INVALID_COVER_PATH_ERROR) : error;
        }
      } else {
        image = !imagePath && jpegBase64;
      }
      if (!image) throw new Error(readImage ? 'Provide exactly one of imagePath or jpegBase64.' : 'Provide jpegBase64.');
      validateCoverJpeg(image);
      const [playlist, me] = await Promise.all([spotify.getPlaylist(playlistId), spotify.getCurrentUser()]);
      if (playlist.owner?.id !== me.id) throw new Error('Only the playlist owner can set its cover.');
      if (!dryRun) await spotify.uploadPlaylistCover(playlistId, image);
      return jsonResult({ playlistId, dryRun, status: dryRun ? 'validated' : 'accepted', encodedBytes: image.length });
    } catch (error) { return errorResult(error); }
  });
}
