import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCanonicalTrackKey,
  buildEngineProfileV3,
  detectSessionShift,
  inspectEngineProfileSize,
  normalizeArtistKey,
  normalizeText,
  parseEngineProfileV3,
  rankMusicCandidates,
  scoreMusicInteraction,
  serializeEngineProfileV3,
  splitArtistCredits,
  tokenizeBilingual,
  WORKER_PROFILE_MAX_BYTES,
  type IMusicCandidate,
  type IMusicInteraction,
} from '../../src/recommendation/v3/index.js';
import { runCompactParityAudit } from '../../src/recommendation/v3/evaluate.js';
import { EngineProfileStore } from '../../src/recommendation/v3/profile-store.js';
import { createWorkerEngineV3 } from '../../worker/engine-v3.js';

const DAY_MS = 86_400_000;
const BASE_MS = Date.parse('2026-09-01T18:00:00Z');

function makeSyntheticMusicHistory(): IMusicInteraction[] {
  const events: IMusicInteraction[] = [];
  const pushSession = (
    dayOffset: number,
    hourUtc: number,
    plays: Array<{ uri: string; title: string; artist: string; ms?: number; end?: string; start?: string; shuffle?: boolean }>,
  ) => {
    let ts = BASE_MS - dayOffset * DAY_MS;
    const d = new Date(ts);
    d.setUTCHours(hourUtc, 0, 0, 0);
    ts = d.getTime();
    for (const p of plays) {
      events.push({
        timestampMs: ts,
        uri: p.uri,
        title: p.title,
        artist: p.artist,
        msPlayed: p.ms ?? 210_000,
        durationMs: 220_000,
        reasonStart: p.start ?? 'trackdone',
        reasonEnd: p.end ?? 'trackdone',
        shuffle: p.shuffle ?? true,
        skipped: p.end === 'fwdbtn',
        source: 'archive',
      });
      ts += 220_000;
    }
  };

  // Cluster A (Synthwave): Synth Alpha, Neon Drive, Midnight Pulse — played heavily in evening
  for (let d = 5; d <= 50; d += 3) {
    pushSession(d, 19, [
      { uri: 'spotify:track:synth1', title: 'Neon Highway', artist: 'Synth Alpha' },
      { uri: 'spotify:track:synth2', title: 'Retro Drift', artist: 'Neon Drive' },
      { uri: 'spotify:track:synth3', title: 'Chrome Horizon', artist: 'Midnight Pulse' },
      { uri: 'spotify:track:synth4', title: 'Laser Rain', artist: 'Synth Alpha' },
      // Repeatedly skipped filler track
      { uri: 'spotify:track:skip1', title: 'Annoying Jingle', artist: 'Skip Band', ms: 4_000, end: 'fwdbtn', shuffle: false },
    ]);
  }

  // Cluster B (Indie Acoustic): Cedar Folk, Meadow String, Pine Acoustic — played in mornings
  for (let d = 8; d <= 48; d += 4) {
    pushSession(d, 8, [
      { uri: 'spotify:track:indie1', title: 'Morning Mist', artist: 'Cedar Folk' },
      { uri: 'spotify:track:indie2', title: 'Wooden Porch', artist: 'Meadow String' },
      { uri: 'spotify:track:indie3', title: 'Quiet Trail', artist: 'Pine Acoustic' },
      { uri: 'spotify:track:indie4', title: 'River Cabin', artist: 'Cedar Folk' },
    ]);
  }

  // Forgotten Favorite: deeply loved 320-260 days ago, dormant since
  for (let d = 260; d <= 320; d += 7) {
    pushSession(d, 18, [
      { uri: 'spotify:track:dormant1', title: 'Old Anthem', artist: 'Legacy Star', start: 'clickrow' },
      { uri: 'spotify:track:synth1', title: 'Neon Highway', artist: 'Synth Alpha' },
    ]);
  }

  // Surging new artist in last 10 days (high short-term momentum)
  for (let d = 1; d <= 9; d += 2) {
    pushSession(d, 20, [
      { uri: 'spotify:track:surge1', title: 'Electric Surge', artist: 'Rising Nova', start: 'clickrow' },
      { uri: 'spotify:track:surge2', title: 'Velocity', artist: 'Rising Nova' },
      { uri: 'spotify:track:synth2', title: 'Retro Drift', artist: 'Neon Drive' },
    ]);
  }

  return events;
}

describe('V3 multilingual normalizer & canonicalizer', () => {
  it('folds Latin diacritics and Arabic/Persian character variants consistently', () => {
    expect(normalizeArtistKey('JAŸ-Z')).toBe('jay-z');
    expect(normalizeArtistKey('Tiësto')).toBe('tiesto');
    expect(normalizeText('طبقه\u200c۱۶ پادكست يكي')).toBe('طبقه 16 پادکست یکی');
  });

  it('splits multi-artist credits while preserving atomic band names', () => {
    expect(splitArtistCredits('JAŸ-Z, Eminem')).toEqual(['jay-z', 'eminem']);
    expect(splitArtistCredits('Earth, Wind & Fire')).toEqual(['earth, wind & fire']);
    expect(splitArtistCredits('AC/DC')).toEqual(['ac/dc']);
  });

  it('canonicalizes remasters, live editions, and featuring suffixes to one song key', () => {
    const k1 = buildCanonicalTrackKey('Neon Highway', 'Synth Alpha');
    const k2 = buildCanonicalTrackKey('Neon Highway (2024 Remastered)', 'Synth Alpha');
    const k3 = buildCanonicalTrackKey('Neon Highway - Radio Edit', 'Synth Alpha');
    expect(k1).toBe(k2);
    expect(k2).toBe(k3);
  });

  it('tokenizes mixed English and Persian text while removing stopwords', () => {
    const tokens = tokenizeBilingual('معماری سیستم‌های توزیع‌شده و TypeScript برای مهندسان');
    expect(tokens).toContain('معماری');
    expect(tokens).toContain('typescript');
    expect(tokens).not.toContain('برای');
  });
});

describe('V3 music implicit feedback, graph clustering, shift detection & MMR ranking', () => {
  it('calibrates shuffle fast-skips gentler than non-shuffle explicit skips', () => {
    const shuffleSkip = scoreMusicInteraction({
      timestampMs: BASE_MS,
      uri: 'spotify:track:x',
      title: 'X',
      artist: 'A',
      msPlayed: 4_000,
      shuffle: true,
      skipped: true,
      reasonEnd: 'fwdbtn',
      source: 'archive',
    });
    const intentionalSkip = scoreMusicInteraction({
      timestampMs: BASE_MS,
      uri: 'spotify:track:x',
      title: 'X',
      artist: 'A',
      msPlayed: 4_000,
      shuffle: false,
      skipped: true,
      reasonEnd: 'fwdbtn',
      source: 'archive',
    });
    expect(shuffleSkip.signal).toBeLessThan(0);
    expect(intentionalSkip.signal).toBeLessThan(shuffleSkip.signal);
  });

  it('discovers separated taste clusters and pivots on sustained session mood shift (while ignoring isolated skips)', () => {
    const history = makeSyntheticMusicHistory();
    const profile = buildEngineProfileV3(history, [], { asOfMs: BASE_MS, timeZone: 'UTC' });

    expect(profile.music.clusters.length).toBeGreaterThanOrEqual(2);
    expect(profile.music.forgottenFavoriteUris).toContain('spotify:track:dormant1');

    // Single skipped play does NOT trigger a preference shift
    const singleSkipShift = detectSessionShift(
      profile.music,
      [{ uri: 'spotify:track:indie1', title: 'Morning Mist', artist: 'Cedar Folk', playedAtMs: BASE_MS + 60_000, signal: -0.35 }],
      [],
      [],
      BASE_MS + 120_000,
      'adaptive',
    );
    expect(singleSkipShift.shift.detected).toBe(false);

    // 3 consecutive accepted indie plays trigger shift toward Cluster B
    const indieShift = detectSessionShift(
      profile.music,
      [
        { uri: 'spotify:track:indie1', title: 'Morning Mist', artist: 'Cedar Folk', playedAtMs: BASE_MS + 60_000, signal: 1.0 },
        { uri: 'spotify:track:indie2', title: 'Wooden Porch', artist: 'Meadow String', playedAtMs: BASE_MS + 280_000, signal: 1.0 },
        { uri: 'spotify:track:indie4', title: 'River Cabin', artist: 'Cedar Folk', playedAtMs: BASE_MS + 500_000, signal: 1.0 },
      ],
      [],
      [],
      BASE_MS + 600_000,
      'adaptive',
    );
    expect(indieShift.shift.detected).toBe(true);
    expect(indieShift.shift.sessionWeight).toBeGreaterThan(0.35);

    const candidates: IMusicCandidate[] = [
      { uri: 'spotify:track:synth1', title: 'Neon Highway', artist: 'Synth Alpha' },
      { uri: 'spotify:track:synth2', title: 'Retro Drift', artist: 'Neon Drive' },
      { uri: 'spotify:track:indie3', title: 'Quiet Trail', artist: 'Pine Acoustic' },
      { uri: 'spotify:track:indie_new', title: 'Cedar Dawn', artist: 'Cedar Folk' },
      { uri: 'spotify:track:skip1', title: 'Annoying Jingle', artist: 'Skip Band' },
    ];

    const ranked = rankMusicCandidates(profile, {
      candidates,
      mode: 'session_flow',
      limit: 5,
      nowMs: BASE_MS + 600_000,
      recentPlays: [
        { uri: 'spotify:track:indie1', title: 'Morning Mist', artist: 'Cedar Folk', playedAtMs: BASE_MS + 60_000, signal: 1.0 },
        { uri: 'spotify:track:indie2', title: 'Wooden Porch', artist: 'Meadow String', playedAtMs: BASE_MS + 280_000, signal: 1.0 },
      ],
    });

    expect(ranked.recommendations[0]!.candidate.uri).toBe('spotify:track:indie3');
    expect(ranked.recommendations[ranked.recommendations.length - 1]!.candidate.uri).toBe('spotify:track:skip1');
  });

  it('surfaces forgotten favorites in rediscover mode, deduplicates remasters, and enforces MMR maxPerArtist', () => {
    const profile = buildEngineProfileV3(makeSyntheticMusicHistory(), [], { asOfMs: BASE_MS, timeZone: 'UTC' });

    const candidates: IMusicCandidate[] = [
      { uri: 'spotify:track:dormant1', title: 'Old Anthem', artist: 'Legacy Star' },
      { uri: 'spotify:track:synth1', title: 'Neon Highway', artist: 'Synth Alpha' },
      { uri: 'spotify:track:synth1_remaster', title: 'Neon Highway (2025 Remastered)', artist: 'Synth Alpha' },
      { uri: 'spotify:track:synth4', title: 'Laser Rain', artist: 'Synth Alpha' },
      { uri: 'spotify:track:synth_extra', title: 'Synth Extra', artist: 'Synth Alpha' },
      { uri: 'spotify:track:indie1', title: 'Morning Mist', artist: 'Cedar Folk' },
    ];

    const rediscover = rankMusicCandidates(profile, {
      candidates,
      mode: 'rediscover',
      limit: 5,
      nowMs: BASE_MS + 3_600_000,
      maxPerArtist: 1,
    });

    expect(rediscover.recommendations[0]!.candidate.uri).toBe('spotify:track:dormant1');
    expect(rediscover.recommendations[0]!.banditArm).toBe('rediscover');
    // Remaster deduplicated so deduplicatedCount is 5 instead of 6
    expect(rediscover.deduplicatedCount).toBe(5);
    const synthCount = rediscover.recommendations.filter((r) => r.candidate.artist === 'Synth Alpha').length;
    expect(synthCount).toBeLessThanOrEqual(1);
  });

  it('round-trips compact-v3 and legacy verbose profiles cleanly through parseEngineProfileV3 and WorkerEngineV3', () => {
    const profile = buildEngineProfileV3(makeSyntheticMusicHistory(), [], { asOfMs: BASE_MS, timeZone: 'UTC' });
    const compactJson = serializeEngineProfileV3(profile);
    const verboseJson = JSON.stringify(profile);
    const compactRaw = JSON.parse(compactJson) as { encoding?: string };
    expect(compactRaw.encoding).toBe('compact-v3');
    expect(compactJson.length).toBeLessThan(verboseJson.length);

    const restored = parseEngineProfileV3(compactRaw);
    expect(restored.schemaVersion).toBe(3);
    expect(restored.music.uniqueArtists).toBe(profile.music.uniqueArtists);
    expect(Object.keys(restored.music.tracks).length).toBe(Object.keys(profile.music.tracks).length);

    // Legacy verbose profile JSON also parses cleanly
    const restoredLegacy = parseEngineProfileV3(JSON.parse(verboseJson));
    expect(restoredLegacy.music.uniqueTracks).toBe(profile.music.uniqueTracks);

    const candidates: IMusicCandidate[] = [
      { uri: 'spotify:track:synth1', title: 'Neon Highway', artist: 'Synth Alpha' },
      { uri: 'spotify:track:surge1', title: 'Electric Surge', artist: 'Rising Nova' },
      { uri: 'spotify:track:dormant1', title: 'Old Anthem', artist: 'Legacy Star' },
      { uri: 'spotify:track:skip1', title: 'Annoying Jingle', artist: 'Skip Band' },
    ];
    const directRes = rankMusicCandidates(profile, { candidates, nowMs: BASE_MS + DAY_MS });
    const workerEngine = createWorkerEngineV3(compactRaw);
    const compactRes = workerEngine.recommendMusic({ candidates, nowMs: BASE_MS + DAY_MS });

    expect(compactRes.recommendations.map((r) => r.candidate.uri)).toEqual(
      directRes.recommendations.map((r) => r.candidate.uri),
    );
    for (let i = 0; i < directRes.recommendations.length; i += 1) {
      expect(Math.abs(compactRes.recommendations[i]!.score - directRes.recommendations[i]!.score)).toBeLessThan(0.002);
    }
    expect(workerEngine.summarize(4).music.topClusters.length).toBeGreaterThan(0);
  });

  it('reports compact profile size headroom, warns on low headroom, and fails closed before writing oversized profiles without truncating', async () => {
    const profile = buildEngineProfileV3(makeSyntheticMusicHistory(), [], { asOfMs: BASE_MS, timeZone: 'UTC' });
    const compactJson = serializeEngineProfileV3(profile);
    const report = inspectEngineProfileSize(compactJson);
    expect(report.maxBytes).toBe(WORKER_PROFILE_MAX_BYTES);
    expect(report.withinWorkerLimit).toBe(true);
    expect(report.headroomBytes).toBe(WORKER_PROFILE_MAX_BYTES - report.bytes);
    expect(report.lowHeadroomWarning).toBe(false);

    // Tight headroom (< 256 KiB) triggers explicit warning without failing
    const tightReport = inspectEngineProfileSize(compactJson, report.bytes + 64 * 1024);
    expect(tightReport.withinWorkerLimit).toBe(true);
    expect(tightReport.lowHeadroomWarning).toBe(true);
    expect(tightReport.warningMessage).toMatch(/headroom/i);

    // Oversized profile fails closed BEFORE writing to disk (never truncates evidence)
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-size-guard-'));
    try {
      const targetPath = path.join(dir, 'oversized-profile.json');
      const store = new EngineProfileStore(targetPath);
      expect(await store.exists()).toBe(false);
      expect(await store.load()).toBeNull();
      await expect(
        store.save(profile, { enforceWorkerLimit: true, maxBytes: Math.max(100, report.bytes - 10) }),
      ).rejects.toThrow(/exceeds the .*Worker limit/i);
      expect(existsSync(targetPath)).toBe(false);

      // Valid save writes atomically without JSON.parse, and matches cold reload
      const { vi } = await import('vitest');
      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        await store.save(profile, { enforceWorkerLimit: true });
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        parseSpy.mockRestore();
      }
      expect(await store.exists()).toBe(true);
      const cached = await store.load();
      const reloaded = await new EngineProfileStore(targetPath).load();
      expect(cached).toEqual(reloaded);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not associate a concurrent save with another profile’s file identity', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-save-race-'));
    try {
      const targetPath = path.join(dir, 'profile.json');
      const store = new EngineProfileStore(targetPath);
      const profiles = ['UTC', 'Asia/Tehran', 'Europe/London'].map((timeZone) =>
        buildEngineProfileV3([], [], { asOfMs: BASE_MS, timeZone }),
      );
      for (let i = 0; i < 8; i += 1) {
        await Promise.all(profiles.map((profile) => store.save(profile)));
        const cached = await store.load();
        const cold = await new EngineProfileStore(targetPath).load();
        expect(cached).toEqual(cold);
        expect(await store.load()).toBe(cached);
      }
      const other = new EngineProfileStore(targetPath);
      const prior = await store.load();
      const next = profiles.find((profile) => profile.timeZone !== prior?.timeZone)!;
      await other.save(next);
      expect(await store.load()).toEqual(await other.load());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalidates cached profiles when an atomic replacement has the same mtime', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-cache-identity-'));
    try {
      const targetPath = path.join(dir, 'profile.json');
      const first = new EngineProfileStore(targetPath);
      const second = new EngineProfileStore(targetPath);
      const mtime = new Date(BASE_MS);
      await first.save(buildEngineProfileV3([], [], { asOfMs: BASE_MS, timeZone: 'UTC' }));
      utimesSync(targetPath, mtime, mtime);
      expect((await first.load())?.timeZone).toBe('UTC');
      await second.save(buildEngineProfileV3([], [], { asOfMs: BASE_MS, timeZone: 'Asia/Tehran' }));
      utimesSync(targetPath, mtime, mtime);
      expect((await first.load())?.timeZone).toBe('Asia/Tehran');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('audits verbose-vs-compact ranking drift across deterministic randomized candidate sets', () => {
    const profile = buildEngineProfileV3(makeSyntheticMusicHistory(), [], { asOfMs: BASE_MS, timeZone: 'UTC' });
    const audit = runCompactParityAudit(profile, {
      queryCount: 8,
      musicPoolSize: 12,
      topK: 5,
      seed: 20261226,
    });
    expect(audit.compactProfileSize.withinWorkerLimit).toBe(true);
    expect(audit.music.queriesEvaluated).toBe(8);
    expect(audit.music.maxSharedScoreDiff).toBeLessThanOrEqual(audit.music.tolerances.maxSharedScoreDiff);
    expect(audit.music.avgTopKOverlap).toBeGreaterThanOrEqual(audit.music.tolerances.minAvgTopKOverlap);
    expect(audit.music.top1AgreementRate).toBeGreaterThanOrEqual(audit.music.tolerances.minTop1AgreementRate);
    expect(audit.allWithinTolerance).toBe(true);
  });
});


describe('Session Flow temporary negative context', () => {
  it('only penalizes repeated distinct recent confirmed skips, and newer positive resets it', () => {
    const profile = buildEngineProfileV3(makeSyntheticMusicHistory(), [], { asOfMs: BASE_MS, timeZone: 'UTC' });
    const nowMs = BASE_MS + 600_000;
    const candidates = [{ uri: 'spotify:track:synth_extra', title: 'Extra', artist: 'Synth Alpha' }];
    const first = { uri: 'spotify:track:synth1', title: 'Neon Highway', artist: 'Synth Alpha', playedAtMs: nowMs-120_000, signal: -0.5 };
    const second = { uri: 'spotify:track:synth4', title: 'Laser Rain', artist: 'Synth Alpha', playedAtMs: nowMs-60_000, signal: -0.5 };
    const run = (recentPlays: typeof first[]) => rankMusicCandidates(profile,{candidates,mode:'session_flow',nowMs,recentPlays}).recommendations[0]!.breakdown.skipPenalty;
    expect(run([first])).toBe(0);
    expect(run([first,{...first,playedAtMs:nowMs-60_000}])).toBe(0);
    expect(run([first,second])).toBeGreaterThan(0);
    expect(run([first,{...second,signal:-0.25}])).toBe(0);
    expect(run([first,second,{...first,playedAtMs:nowMs-1000,signal:1}])).toBe(0);
  });
});
