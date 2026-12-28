import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpotifyClient } from '../../src/spotify.js';
import {
  INVALID_COVER_PATH_ERROR,
  isPathWithinDir,
  readCoverJpeg,
  validateCoverJpeg,
} from '../../src/services/playlist-cover.js';
// A real 8x8 JPEG fixture with frame, tables, and scan data.
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyuiiivdPmj//Z';
const jpegBytes = Buffer.from(jpeg, 'base64');
function client(scopes = ['ugc-image-upload', 'playlist-modify-private']) {
  const fetch = vi.fn(async () => new Response(null, { status: 202 }));
  const spotify = new SpotifyClient({ clientId: '', clientSecret: '', refreshToken: '', redirectUri: '' }, {
    fetch: fetch as typeof globalThis.fetch,
    tokenProvider: { getAccessToken: async () => ({ accessToken: 'test-token', expiresInSeconds: 3600, scopes }) },
  });
  return { spotify, fetch };
}
describe('playlist covers', () => {
  it('sends an unquoted base64 JPEG body using the shared authenticated transport', async () => {
    const { spotify, fetch } = client();
    await spotify.uploadPlaylistCover('playlist1', jpeg);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/playlists/playlist1/images');
    expect(init.body).toBe(jpeg);
    expect(init.headers).toMatchObject({ 'Content-Type': 'image/jpeg', Authorization: 'Bearer test-token' });
  });
  it('rejects malformed, non-JPEG, and oversized encoded payloads before making requests', async () => {
    expect(() => validateCoverJpeg('not-base64!')).toThrow(/JPEG/);
    expect(() => validateCoverJpeg(Buffer.from('PNG').toString('base64'))).toThrow(/JPEG/);
    expect(() => validateCoverJpeg(Buffer.from([255,216,255,224,0,2,255,217]).toString('base64'))).toThrow(/JPEG/);
    expect(() => validateCoverJpeg('A'.repeat(262148))).toThrow(/256/);
    const { spotify, fetch } = client();
    await expect(spotify.uploadPlaylistCover('p', 'bad')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('fails without the cover scope while leaving normal Spotify credentials usable', async () => {
    const { spotify, fetch } = client(['playlist-modify-private']);
    await expect(spotify.uploadPlaylistCover('p', jpeg)).rejects.toThrow(/ugc-image-upload/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not retry an upload with an unknown outcome', async () => {
    const { spotify, fetch } = client();
    fetch.mockRejectedValue(new TypeError('network lost'));
    await expect(spotify.uploadPlaylistCover('p', jpeg)).rejects.toThrow(/outcome is unknown/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('readCoverJpeg path confinement', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeFixtureDirs() {
    const root = await mkdtemp(join(tmpdir(), 'curator-cover-test-'));
    tempDirs.push(root);
    const dataDir = join(root, 'data');
    const coversDir = join(dataDir, 'covers');
    const outsideDir = join(root, 'outside');
    await mkdir(coversDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    return { root, dataDir, coversDir, outsideDir };
  }

  it('accepts a valid JPEG inside the allowed covers directory and nested subdirectories', async () => {
    const { coversDir } = await makeFixtureDirs();
    const coverPath = join(coversDir, 'playlist.jpg');
    const nestedDir = join(coversDir, 'nested');
    await mkdir(nestedDir);
    const nestedPath = join(nestedDir, 'art.jpg');
    await writeFile(coverPath, jpegBytes);
    await writeFile(nestedPath, jpegBytes);

    await expect(readCoverJpeg(coverPath, coversDir)).resolves.toBe(jpeg);
    await expect(readCoverJpeg(nestedPath, coversDir)).resolves.toBe(jpeg);
  });

  it('rejects paths outside the allowed directory, relative paths, and .. traversal paths', async () => {
    const { coversDir, outsideDir } = await makeFixtureDirs();
    const outsideFile = join(outsideDir, 'canary.jpg');
    await writeFile(outsideFile, jpegBytes);

    await expect(readCoverJpeg(outsideFile, coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
    await expect(readCoverJpeg('playlist.jpg', coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
    await expect(readCoverJpeg(join(coversDir, '..', '..', 'outside', 'canary.jpg'), coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
    await expect(readCoverJpeg(`${coversDir}/../../outside/canary.jpg`, coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
    await expect(readCoverJpeg(coversDir, coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
  });

  it('rejects symlinks pointing outside the allowed directory', async () => {
    const { coversDir, outsideDir } = await makeFixtureDirs();
    const outsideFile = join(outsideDir, 'secret.jpg');
    await writeFile(outsideFile, jpegBytes);

    const fileLink = join(coversDir, 'link.jpg');
    await symlink(outsideFile, fileLink);
    await expect(readCoverJpeg(fileLink, coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);

    const dirLink = join(coversDir, 'escaped-dir');
    await symlink(outsideDir, dirLink);
    await expect(readCoverJpeg(join(dirLink, 'secret.jpg'), coversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
  });

  it('handles a non-existent allowed covers directory cleanly', async () => {
    const { root, outsideDir } = await makeFixtureDirs();
    const missingCoversDir = join(root, 'never-created', 'covers');
    const outsideFile = join(outsideDir, 'canary.jpg');
    await writeFile(outsideFile, jpegBytes);

    await expect(readCoverJpeg(outsideFile, missingCoversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
    await expect(readCoverJpeg(join(missingCoversDir, 'cover.jpg'), missingCoversDir)).rejects.toThrow(INVALID_COVER_PATH_ERROR);
  });

  it('returns the same generic error for missing, out-of-bounds, and unreadable files', async () => {
    const { coversDir, outsideDir } = await makeFixtureDirs();
    const outsideFile = join(outsideDir, 'canary.jpg');
    const unreadableFile = join(coversDir, 'unreadable.jpg');
    await writeFile(outsideFile, jpegBytes);
    await writeFile(unreadableFile, jpegBytes);

    const getErrorMessage = async (p: string) => {
      try {
        await readCoverJpeg(p, coversDir);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };

    const outsideMsg = await getErrorMessage(outsideFile);
    const missingInsideMsg = await getErrorMessage(join(coversDir, 'missing.jpg'));
    const missingOutsideMsg = await getErrorMessage(join(outsideDir, 'missing.jpg'));

    expect(outsideMsg).toBe(INVALID_COVER_PATH_ERROR);
    expect(missingInsideMsg).toBe(outsideMsg);
    expect(missingOutsideMsg).toBe(outsideMsg);

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await chmod(unreadableFile, 0o000);
      try {
        const unreadableMsg = await getErrorMessage(unreadableFile);
        expect(unreadableMsg).toBe(outsideMsg);
      } finally {
        await chmod(unreadableFile, 0o600);
      }
    }
  });

  it('validates path containment for POSIX and case-insensitive Windows drive paths', () => {
    expect(isPathWithinDir('/data/covers', '/data/covers/art.jpg', 'linux')).toBe(true);
    expect(isPathWithinDir('/data/covers', '/data/covers/..art.jpg', 'linux')).toBe(true);
    expect(isPathWithinDir('/data/covers', '/data/covers', 'linux')).toBe(false);
    expect(isPathWithinDir('/data/covers', '/data/covers2/art.jpg', 'linux')).toBe(false);
    expect(isPathWithinDir('/data/covers', '/data/art.jpg', 'linux')).toBe(false);

    expect(
      isPathWithinDir(
        'C:\\Users\\Alice\\AppData\\Local\\SpotifyCurator\\covers',
        'c:\\users\\alice\\appdata\\local\\spotifycurator\\covers\\art.jpg',
        'win32',
      ),
    ).toBe(true);
    expect(
      isPathWithinDir(
        'C:\\Users\\Alice\\AppData\\Local\\SpotifyCurator\\covers',
        'D:\\Other\\art.jpg',
        'win32',
      ),
    ).toBe(false);
    expect(
      isPathWithinDir(
        'C:\\Users\\Alice\\AppData\\Local\\SpotifyCurator\\covers',
        'C:\\Users\\Alice\\AppData\\Local\\SpotifyCurator\\covers2\\art.jpg',
        'win32',
      ),
    ).toBe(false);
    expect(
      isPathWithinDir(
        'C:\\Users\\Alice\\AppData\\Local\\SpotifyCurator\\covers',
        '\\\\server\\share\\art.jpg',
        'win32',
      ),
    ).toBe(false);
  });
});
