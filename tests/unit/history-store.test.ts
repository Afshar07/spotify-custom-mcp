import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoryStore } from '../../src/history/store.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
  };
});

const readFileMock = vi.mocked(readFile);

afterEach(() => {
  vi.restoreAllMocks();
  readFileMock.mockClear();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'curator-history-'));
  const source = join(root, 'export');
  const dataDir = join(root, 'data');
  await mkdir(source);
  return { root, source, dataDir, store: new HistoryStore(dataDir) };
}
function event(ts = '2026-09-12T12:00:00Z', overrides = {}) {
  return { ts, ms_played: 180000, master_metadata_track_name: 'The Fall', master_metadata_album_artist_name: 'Imagine Dragons', spotify_track_uri: 'spotify:track:abc123', skipped: false, ip_addr: 'private-address', ...overrides };
}
describe('optional local history', () => {
  it('works without an import', async () => {
    const { store } = await fixture();
    expect((await store.status()).connected).toBe(false);
    expect((await store.profile({})).connected).toBe(false);
  });
  it('deduplicates exact events, preserves repeat plays and excludes private export fields', async () => {
    const { source, root, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event(), event(), event('2026-09-13T12:00:00Z')]));
    const status = await store.importFolder(source);
    expect(status.eventCount).toBe(2);
    expect(status.duplicateCount).toBe(1);
    expect(status.cutoff).toBe('2026-09-13T12:00:00.000Z');
    expect(await readFile(join(root, 'data', 'history', 'index.json'), 'utf8')).not.toContain('private-address');
    const profile = await store.profile({});
    expect(profile.tracks?.[0].listenedMs).toBe(360000);
    const checked = await store.checkTracks([{ uri: 'spotify:track:other', name: 'The Fall - Remastered 2025', artists: ['Imagine Dragons'] }]);
    expect(checked.tracks?.[0].recordedStarts).toBe(2);
    await store.clear();
    expect((await store.status()).connected).toBe(false);
  });
  it('keeps the prior index after a malformed import and never reports empty files as connected', async () => {
    const { source, store } = await fixture();
    const file = join(source, 'Streaming_History_Audio_1.json');
    await writeFile(file, JSON.stringify([event()]));
    await store.importFolder(source);
    await writeFile(file, '{broken');
    await expect(store.importFolder(source)).rejects.toThrow(/valid JSON/);
    expect((await store.status()).eventCount).toBe(1);
    await writeFile(file, '[]');
    await expect(store.importFolder(source)).rejects.toThrow(/music events/);
    expect((await store.status()).eventCount).toBe(1);
  });
  it('filters by date and artist and counts zero-duration encounters separately from sustained plays', async () => {
    const { source, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event(), event('2026-08-01T00:00:00Z', { ms_played: 0, skipped: true })]));
    await store.importFolder(source);
    expect((await store.profile({ since: '2026-09-01', artist: 'imagine dragons' })).tracks?.[0].recordedStarts).toBe(1);
    expect((await store.profile({})).tracks?.[0].sustainedPlays).toBe(1);
  });
  it('reads sibling history/status.json without reading history/index.json and caches warm status calls', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event(), event('2026-09-13T12:00:00Z')]));
    const imported = await store.importFolder(source);

    const freshStore = new HistoryStore(dataDir);
    const indexPath = join(dataDir, 'history', 'index.json');
    const statusPath = join(dataDir, 'history', 'status.json');
    readFileMock.mockClear();
    const parseSpy = vi.spyOn(JSON, 'parse');

    const first = await freshStore.status();
    const second = await freshStore.status();

    expect(first).toEqual(imported);
    expect(second).toEqual(imported);
    const readPaths = readFileMock.mock.calls.map(([target]) => String(target));
    expect(readPaths).toEqual([statusPath]);
    expect(readPaths).not.toContain(indexPath);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });
  it('caches parsed history/index.json across repeated profile() and checkTracks() calls', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event(), event('2026-09-13T12:00:00Z')]));
    await store.importFolder(source);

    const profileStore = new HistoryStore(dataDir);
    readFileMock.mockClear();
    const profileParseSpy = vi.spyOn(JSON, 'parse');
    const firstProfile = await profileStore.profile({});
    const secondProfile = await profileStore.profile({ artist: 'imagine dragons' });
    expect(firstProfile.tracks?.[0].recordedStarts).toBe(2);
    expect(secondProfile.tracks?.[0].recordedStarts).toBe(2);
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(profileParseSpy).toHaveBeenCalledTimes(1);
    profileParseSpy.mockRestore();

    const checkStore = new HistoryStore(dataDir);
    readFileMock.mockClear();
    const checkParseSpy = vi.spyOn(JSON, 'parse');
    const query = [{ uri: 'spotify:track:abc123', name: 'The Fall', artists: ['Imagine Dragons'] }];
    const firstCheck = await checkStore.checkTracks(query);
    const secondCheck = await checkStore.checkTracks(query);
    expect(firstCheck.tracks?.[0].recordedStarts).toBe(2);
    expect(secondCheck.tracks?.[0].recordedStarts).toBe(2);
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(checkParseSpy).toHaveBeenCalledTimes(1);
  });
  it('populates the authoritative cache during importFolder() so immediate queries avoid disk reads', async () => {
    const { source, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event()]));
    await store.importFolder(source);

    readFileMock.mockClear();
    const parseSpy = vi.spyOn(JSON, 'parse');

    expect((await store.status()).eventCount).toBe(1);
    expect((await store.profile({})).tracks?.[0].recordedStarts).toBe(1);
    expect((await store.checkTracks([{ name: 'The Fall', artists: ['Imagine Dragons'] }])).tracks?.[0].recordedStarts).toBe(1);
    expect(readFileMock).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
  });
  it('invalidates cached index and rejects a stale sidecar when files change externally', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event()]));
    await store.importFolder(source);

    const indexPath = join(dataDir, 'history', 'index.json');
    const statusPath = join(dataDir, 'history', 'status.json');

    // Warm both caches.
    expect((await store.profile({})).tracks?.[0].name).toBe('The Fall');
    expect((await store.status()).eventCount).toBe(1);

    // 1. External size change on index.json.
    const parsedIndex = JSON.parse(await readFile(indexPath, 'utf8'));
    parsedIndex.events.push({ ...parsedIndex.events[0], ts: '2026-09-14T12:00:00.000Z' });
    parsedIndex.status.eventCount = 2;
    await writeFile(indexPath, JSON.stringify(parsedIndex), 'utf8');
    expect((await store.profile({})).tracks?.[0].recordedStarts).toBe(2);

    // 2. External same-size content change with updated mtimeMs on index.json.
    const sameSizeRaw = (await readFile(indexPath, 'utf8')).replaceAll('The Fall', 'The Tall');
    const prevStat = await stat(indexPath);
    await writeFile(indexPath, sameSizeRaw, 'utf8');
    const bumpedTime = new Date(prevStat.mtimeMs + 2_000);
    await utimes(indexPath, bumpedTime, bumpedTime);
    expect((await store.profile({})).tracks?.[0].name).toBe('The Tall');

    // 3. Editing the old sidecar cannot repair its stale index identity.
    const parsedStatus = JSON.parse(await readFile(statusPath, 'utf8'));
    parsedStatus.status.eventCount = 99;
    await writeFile(statusPath, JSON.stringify(parsedStatus), 'utf8');
    expect((await store.status()).eventCount).toBe(2);
    expect((await new HistoryStore(dataDir).status()).eventCount).toBe(2);
  });
  it('removes both files on clear() and returns disconnected when files are deleted externally', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event()]));
    await store.importFolder(source);

    const indexPath = join(dataDir, 'history', 'index.json');
    const statusPath = join(dataDir, 'history', 'status.json');
    await expect(stat(indexPath)).resolves.toBeDefined();
    await expect(stat(statusPath)).resolves.toBeDefined();

    await store.clear();
    await expect(stat(indexPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(statusPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await store.status()).toEqual({ connected: false, eventCount: 0 });
    expect(await store.profile({})).toEqual({ connected: false, eventCount: 0 });
    expect(await store.checkTracks([{ name: 'The Fall', artists: ['Imagine Dragons'] }])).toEqual({ connected: false, eventCount: 0 });

    // Re-import, warm caches, then delete externally to verify ENOENT clears caches.
    await store.importFolder(source);
    expect((await store.status()).connected).toBe(true);
    expect((await store.profile({})).connected).toBe(true);
    await rm(indexPath);
    // Old version or interrupted clear leaves the sidecar behind.
    await expect(stat(statusPath)).resolves.toBeDefined();
    expect(await new HistoryStore(dataDir).status()).toEqual({ connected: false, eventCount: 0 });
    expect(await store.status()).toEqual({ connected: false, eventCount: 0 });
    expect(await store.profile({})).toEqual({ connected: false, eventCount: 0 });
    expect(await store.checkTracks([{ name: 'The Fall', artists: ['Imagine Dragons'] }])).toEqual({ connected: false, eventCount: 0 });
  });
  it('ignores a stale sidecar when a legacy writer replaces or corrupts the authoritative index', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event()]));
    await store.importFolder(source);
    const indexPath = join(dataDir, 'history', 'index.json');
    const replacement = JSON.parse(await readFile(indexPath, 'utf8'));
    replacement.events.push({ ...replacement.events[0], ts: '2026-09-14T12:00:00.000Z' });
    replacement.status.eventCount = 2;
    await writeFile(indexPath, JSON.stringify(replacement), 'utf8');
    expect(await store.status()).toMatchObject({ eventCount: 2 });
    expect(await new HistoryStore(dataDir).status()).toMatchObject({ eventCount: 2 });
    await writeFile(indexPath, '{corrupt', 'utf8');
    await expect(store.status()).rejects.toThrow(/index is invalid/);
    await expect(new HistoryStore(dataDir).status()).rejects.toThrow(/index is invalid/);
  });
  it('keeps import success when a sidecar cannot be written and does not report connected after partial clear', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event()]));
    const statusPath = join(dataDir, 'history', 'status.json');
    await mkdir(statusPath, { recursive: true });
    await expect(store.importFolder(source)).resolves.toMatchObject({ eventCount: 1 });
    expect(await new HistoryStore(dataDir).status()).toMatchObject({ eventCount: 1 });
    await expect(store.clear()).rejects.toThrow();
    expect(await new HistoryStore(dataDir).status()).toEqual({ connected: false, eventCount: 0 });
  });
  it('falls back to history/index.json for legacy directories or unreadable status.json', async () => {
    const { source, dataDir, store } = await fixture();
    await writeFile(join(source, 'Streaming_History_Audio_1.json'), JSON.stringify([event()]));
    const imported = await store.importFolder(source);

    const statusPath = join(dataDir, 'history', 'status.json');
    await rm(statusPath);

    const legacyStore = new HistoryStore(dataDir);
    expect(await legacyStore.status()).toEqual(imported);
    expect((await legacyStore.profile({})).tracks?.[0].recordedStarts).toBe(1);
    expect((await legacyStore.checkTracks([{ name: 'The Fall', artists: ['Imagine Dragons'] }])).tracks?.[0].recordedStarts).toBe(1);

    // Corrupted status.json also falls back cleanly to history/index.json.
    await writeFile(statusPath, '{corrupted', 'utf8');
    expect(await legacyStore.status()).toEqual(imported);
  });
});
