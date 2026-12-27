// Node-only local snapshot auto-loader for Amir Wrapped.
// Checks known local directories for Amir's real uploaded Spotify & Observer snapshot files.
// Falls back honestly to the clearly labeled Sample Preview when real files are not on disk.

import fs from 'node:fs';
import path from 'node:path';
import type { IWrappedStoryPayload } from './types.js';
import {
  buildWrappedStory,
  parseUploadedListeningFiles,
  type IInputTextFile,
} from './wrapped-engine.js';
import { buildSamplePreviewStory } from './sample-preview.js';

export interface ILocalStoryResolution {
  story: IWrappedStoryPayload;
  resolvedFromDir: string | null;
  checkedDirs: string[];
}

const RECOGNIZED_EXTS = new Set(['.txt', '.tsv', '.json']);

function isListeningSnapshotFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  if (!RECOGNIZED_EXTS.has(ext)) return false;
  const low = fileName.toLowerCase();
  return (
    low.includes('history-') ||
    low.includes('historical-item-catalog') ||
    low.includes('observer-events') ||
    low.includes('observer-playback-evidence') ||
    low.includes('observer-reconstructed-plays') ||
    low.includes('streaming_history') ||
    low.includes('endsong')
  );
}

function collectFilesFromDir(dirPath: string): IInputTextFile[] {
  if (!fs.existsSync(dirPath)) return [];
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const entries = fs.readdirSync(dirPath);
  const matching = entries.filter(isListeningSnapshotFile).sort();
  if (matching.length === 0) return [];

  const loaded: IInputTextFile[] = [];
  for (const name of matching) {
    const full = path.join(dirPath, name);
    try {
      const fStat = fs.statSync(full);
      if (!fStat.isFile()) continue;
      loaded.push({
        name,
        content: fs.readFileSync(full, 'utf8'),
      });
    } catch {
      // Skip unreadable file safely
    }
  }
  return loaded;
}

let cachedLocalResolution: ILocalStoryResolution | null = null;

export function loadLocalOrSampleWrappedStory(
  workspaceRoot: string,
  options?: { forceReload?: boolean },
): ILocalStoryResolution {
  if (cachedLocalResolution && !options?.forceReload) {
    return cachedLocalResolution;
  }

  const candidateDirs: string[] = [];
  if (process.env.WRAPPED_DATA_DIR && process.env.WRAPPED_DATA_DIR.trim()) {
    candidateDirs.push(path.resolve(process.env.WRAPPED_DATA_DIR.trim()));
  }
  candidateDirs.push(
    path.join(workspaceRoot, 'experiments', 'session-analytics', 'data', 'snapshot-2026-12-26'),
    path.join(workspaceRoot, 'public', 'assets', 'aistudio'),
    path.join(workspaceRoot, 'wrapped', 'data'),
  );

  for (const dir of candidateDirs) {
    const files = collectFilesFromDir(dir);
    if (files.length === 0) continue;

    const parsed = parseUploadedListeningFiles(files);
    if (parsed.music.length + parsed.podcast.length > 0) {
      const story = buildWrappedStory(parsed, {
        datasetMode: 'real_local_disk',
        datasetLabel: `Amir’s Local Listening Archive (${files.length} files loaded from disk)`,
      });
      cachedLocalResolution = {
        story,
        resolvedFromDir: dir,
        checkedDirs: candidateDirs,
      };
      return cachedLocalResolution;
    }
  }

  cachedLocalResolution = {
    story: buildSamplePreviewStory(),
    resolvedFromDir: null,
    checkedDirs: candidateDirs,
  };
  return cachedLocalResolution;
}
