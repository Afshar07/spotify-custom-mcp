import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { MAX_COVER_PAYLOAD, validateCoverJpeg } from './playlist-cover-data.js';

export { MAX_COVER_PAYLOAD, pendingCover, validateCoverJpeg } from './playlist-cover-data.js';

export async function readCoverJpeg(imagePath: string): Promise<string> {
  if (!isAbsolute(imagePath)) throw new Error('Provide an absolute path to the generated JPEG cover.');
  const info = await stat(imagePath);
  if (!info.isFile() || info.size > MAX_COVER_PAYLOAD * 3 / 4) throw new Error('Cover JPEG is too large. Resize or compress it before upload.');
  const encoded = (await readFile(imagePath)).toString('base64');
  validateCoverJpeg(encoded);
  return encoded;
}
