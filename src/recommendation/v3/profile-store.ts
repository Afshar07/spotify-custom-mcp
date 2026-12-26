// Node disk persistence layer for the V3 recommendation engine profile.
// Reads/writes `engine-profile-v3.json` in `getDataDir()` or `SPOTIFY_ENGINE_PROFILE_PATH`.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../../auth/app-paths.js';
import { parseEngineProfileV3, serializeEngineProfileV3 } from './profile-io.js';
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

  public exists(): boolean {
    return existsSync(this.filePath);
  }

  public load(): IEngineProfileV3 | null {
    if (!existsSync(this.filePath)) {
      this.cachedProfile = null;
      this.cachedMtimeMs = -1;
      return null;
    }
    const stat = statSync(this.filePath);
    if (this.cachedProfile && stat.mtimeMs === this.cachedMtimeMs) {
      return this.cachedProfile;
    }
    const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
    const parsed = parseEngineProfileV3(raw);
    this.cachedProfile = parsed;
    this.cachedMtimeMs = stat.mtimeMs;
    return parsed;
  }

  public save(profile: IEngineProfileV3): { path: string; bytes: number } {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const serialized = serializeEngineProfileV3(profile);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, this.filePath);
    const stat = statSync(this.filePath);
    this.cachedProfile = profile;
    this.cachedMtimeMs = stat.mtimeMs;
    return { path: this.filePath, bytes: Buffer.byteLength(serialized, 'utf8') };
  }
}
