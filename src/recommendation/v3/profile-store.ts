// Node disk persistence layer for the V3 recommendation engine profile.
// Reads/writes `engine-profile-v3.json` in `getDataDir()` or `SPOTIFY_ENGINE_PROFILE_PATH`.

import type { Stats } from 'node:fs';
import { access, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from '../../auth/app-paths.js';
import { packEngineProfileV3 } from './compact-codec.js';
import {
  inspectEngineProfileSize,
  parseEngineProfileV3,
  type IProfileSizeReport,
} from './profile-io.js';
import type { IEngineProfileV3 } from './types.js';

export const DEFAULT_ENGINE_PROFILE_FILENAME = 'engine-profile-v3.json';

function fileKey(fileStat: Stats): string {
  return [fileStat.dev, fileStat.ino, fileStat.size, fileStat.mtimeMs, fileStat.ctimeMs].join(':');
}

export class EngineProfileStore {
  private readonly filePath: string;
  private cachedProfile: IEngineProfileV3 | null = null;
  private cachedFileKey: string | null = null;

  public constructor(customPath?: string) {
    const envPath = process.env.SPOTIFY_ENGINE_PROFILE_PATH?.trim();
    if (customPath) {
      this.filePath = customPath;
    } else if (envPath) {
      this.filePath = envPath;
    } else {
      this.filePath = path.join(getDataDir(), DEFAULT_ENGINE_PROFILE_FILENAME);
    }
  }

  public getPath(): string {
    return this.filePath;
  }

  public async exists(): Promise<boolean> {
    try {
      await access(this.filePath);
      return true;
    } catch {
      return false;
    }
  }

  public async load(): Promise<IEngineProfileV3 | null> {
    try {
      const key = fileKey(await stat(this.filePath));
      if (this.cachedProfile && key === this.cachedFileKey) {
        return this.cachedProfile;
      }
      // Read and identify the same inode. Another writer may publish a new
      // profile between stat(path) and open(path), or while this read awaits.
      const handle = await open(this.filePath, 'r');
      try {
        const before = fileKey(await handle.stat());
        const raw = JSON.parse(await handle.readFile('utf8')) as unknown;
        const after = fileKey(await handle.stat());
        const parsed = parseEngineProfileV3(raw);
        if (before === after) {
          this.cachedProfile = parsed;
          this.cachedFileKey = after;
        }
        return parsed;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cachedProfile = null;
        this.cachedFileKey = null;
        return null;
      }
      throw error;
    }
  }

  public async save(
    profile: IEngineProfileV3,
    options: { enforceWorkerLimit?: boolean; maxBytes?: number } = {},
  ): Promise<{ path: string; bytes: number; size: IProfileSizeReport }> {
    const packed = packEngineProfileV3(profile);
    const serialized = JSON.stringify(packed);
    const size = inspectEngineProfileSize(serialized, options.maxBytes);
    if (options.enforceWorkerLimit && !size.withinWorkerLimit) {
      throw new Error(
        size.warningMessage ??
          `Compact V3 profile (${size.bytes} bytes) exceeds the ${size.maxBytes}-byte Worker limit.`,
      );
    }
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      await writeFile(tmpPath, serialized, { encoding: 'utf8', flag: 'wx' });
      await rename(tmpPath, this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
      throw error;
    }
    // Never assign a just-written profile the metadata of the path: another
    // concurrent save may already have replaced the inode. Load will populate
    // the cache from the actual file identity.
    this.cachedProfile = null;
    this.cachedFileKey = null;
    return { path: this.filePath, bytes: size.bytes, size };
  }
}
