// Node disk persistence layer for the V3 recommendation engine profile.
// Reads/writes `engine-profile-v3.json` in `getDataDir()` or `SPOTIFY_ENGINE_PROFILE_PATH`.

import { access, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from '../../auth/app-paths.js';
import { packEngineProfileV3, unpackEngineProfileV3 } from './compact-codec.js';
import {
  inspectEngineProfileSize,
  parseEngineProfileV3,
  type IProfileSizeReport,
} from './profile-io.js';
import type { IEngineProfileV3 } from './types.js';

export const DEFAULT_ENGINE_PROFILE_FILENAME = 'engine-profile-v3.json';

export class EngineProfileStore {
  private readonly filePath: string;
  private cachedProfile: IEngineProfileV3 | null = null;
  private cachedMtimeMs = -1;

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
    let fileStat;
    try {
      fileStat = await stat(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cachedProfile = null;
        this.cachedMtimeMs = -1;
        return null;
      }
      throw error;
    }
    if (this.cachedProfile && fileStat.mtimeMs === this.cachedMtimeMs) {
      return this.cachedProfile;
    }
    const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown;
    const parsed = parseEngineProfileV3(raw);
    this.cachedProfile = parsed;
    this.cachedMtimeMs = fileStat.mtimeMs;
    return parsed;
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
    await writeFile(tmpPath, serialized, 'utf8');
    await rename(tmpPath, this.filePath);
    const fileStat = await stat(this.filePath);
    this.cachedProfile = unpackEngineProfileV3(packed);
    this.cachedMtimeMs = fileStat.mtimeMs;
    return { path: this.filePath, bytes: size.bytes, size };
  }
}
