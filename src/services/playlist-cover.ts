import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, posix, win32 } from 'node:path';
import { getCoverArtDir } from '../auth/app-paths.js';
import { INVALID_COVER_PATH_ERROR, MAX_COVER_PAYLOAD, validateCoverJpeg } from './playlist-cover-data.js';

export { INVALID_COVER_PATH_ERROR, MAX_COVER_PAYLOAD, pendingCover, validateCoverJpeg } from './playlist-cover-data.js';

export function isPathWithinDir(
  allowedRootReal: string,
  targetReal: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = platform === 'win32' ? win32 : posix;
  const rootCmp = platform === 'win32' ? allowedRootReal.toLowerCase() : allowedRootReal;
  const targetCmp = platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const rel = pathMod.relative(rootCmp, targetCmp);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}

export async function readCoverJpeg(imagePath: string, allowedDir: string = getCoverArtDir()): Promise<string> {
  if (!imagePath || imagePath.includes('\0') || !isAbsolute(imagePath)) {
    throw new Error(INVALID_COVER_PATH_ERROR);
  }

  let allowedRootReal: string;
  let targetReal: string;
  try {
    allowedRootReal = await realpath(allowedDir);
    const linkInfo = await lstat(imagePath);
    if (linkInfo.isSymbolicLink()) {
      throw new Error(INVALID_COVER_PATH_ERROR);
    }
    targetReal = await realpath(imagePath);
  } catch {
    throw new Error(INVALID_COVER_PATH_ERROR);
  }

  if (!isPathWithinDir(allowedRootReal, targetReal)) {
    throw new Error(INVALID_COVER_PATH_ERROR);
  }

  let info;
  try {
    info = await stat(targetReal);
  } catch {
    throw new Error(INVALID_COVER_PATH_ERROR);
  }
  if (!info.isFile()) {
    throw new Error(INVALID_COVER_PATH_ERROR);
  }
  if (info.size > MAX_COVER_PAYLOAD * 3 / 4) {
    throw new Error('Cover JPEG is too large. Resize or compress it before upload.');
  }

  let raw: Buffer;
  try {
    raw = await readFile(targetReal);
  } catch {
    throw new Error(INVALID_COVER_PATH_ERROR);
  }

  const encoded = raw.toString('base64');
  validateCoverJpeg(encoded);
  return encoded;
}
