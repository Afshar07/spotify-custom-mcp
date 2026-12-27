import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildEngineProfileV3 } from '../../../src/recommendation/v3/profile-io.js';
import type { IMusicInteraction, IPodcastCandidate } from '../../../src/recommendation/v3/types.js';
import {
  bootstrapPairedDelta,
  runV4RollingOriginEvaluation,
} from '../src/v4/evaluation-harness.js';
import {
  BlindedComparisonHarness,
  OnlineFeedbackCalibrator,
} from '../src/v4/feedback-loop.js';
import {
  scoreGbdt,
  trainPairwiseGbdtLtr,
  type ILtrTrainingGroup,
} from '../src/v4/gbdt-ltr.js';
import {
  extractPodcastEpisodeFeatures,
  getMaxDecayedShowHours90d,
  scorePodcastRidge,
  trainPodcastEpisodeChallengers,
} from '../src/v4/podcast-challengers.js';
import {
  buildAsOfCatalogIndex,
  retrieveMusicCandidates,
} from '../src/v4/retrieval.js';
import {
  SessionSequenceIndex,
  trainSessionSequenceModel,
} from '../src/v4/sequence-model.js';
import {
  classifyMusicSignal,
  isRediscoveryEvent,
} from '../src/v4/signal-taxonomy.js';
import { generateRealisticSyntheticDataset } from '../src/v4/v4-experiment-cli.js';

function makeMusicEvent(overrides: Partial<IMusicInteraction>): IMusicInteraction {
  return {
    timestampMs: Date.parse('2026-06-01T12:00:00Z'),
    uri: 'spotify:track:0000000000000000000001',
    title: 'Test Track',
    artist: 'Test Artist',
    durationMs: 200_000,
    msPlayed: 190_000,
    reasonStart: 'trackdone',
    reasonEnd: 'trackdone',
    shuffle: false,
    skipped: false,
    source: 'archive',
    ...overrides,
  };
}

describe('V4 Signal Taxonomy (interruption-safe & missing-feedback-safe)', () => {
  it('distinguishes intentional plays, repeats, passive accepts, explicit skips, shuffle skips, and interruptions', () => {
    const intentional = classifyMusicSignal(
      makeMusicEvent({ reasonStart: 'clickrow', msPlayed: 185_000, shuffle: false }),
    );
    expect(intentional.kind).toBe('intentional_play');
    expect(intentional.isPositive).toBe(true);
    expect(intentional.isIntentional).toBe(true);
    expect(intentional.isExplicitNegative).toBe(false);

    const repeat = classifyMusicSignal(
      makeMusicEvent({
        uri: 'spotify:track:repeat1',
        reasonStart: 'backbtn',
        msPlayed: 120_000,
      }),
    );
    expect(repeat.kind).toBe('repeat_play');
    expect(repeat.isRepeat).toBe(true);
    expect(repeat.isPositive).toBe(true);

    const explicitSkip = classifyMusicSignal(
      makeMusicEvent({ msPlayed: 9_000, reasonEnd: 'fwdbtn', skipped: true, shuffle: false }),
    );
    expect(explicitSkip.kind).toBe('explicit_skip');
    expect(explicitSkip.isExplicitNegative).toBe(true);
    expect(explicitSkip.confidenceWeight).toBeGreaterThan(0.8);

    const shuffleSkip = classifyMusicSignal(
      makeMusicEvent({ msPlayed: 9_000, reasonEnd: 'fwdbtn', skipped: true, shuffle: true }),
    );
    expect(shuffleSkip.kind).toBe('shuffle_skip');
    expect(shuffleSkip.isExplicitNegative).toBe(true);
    expect(shuffleSkip.confidenceWeight).toBeLessThan(explicitSkip.confidenceWeight);

    // Interruptions and uncertain Observer cuts MUST NEVER be classified as negative dislike!
    for (const reasonEnd of ['logout', 'remote', 'unexpected-exit', 'endplay', 'unknown', '']) {
      const interrupted = classifyMusicSignal(
        makeMusicEvent({ msPlayed: 6_000, reasonEnd, skipped: false }),
      );
      expect(interrupted.kind).toBe('interruption_or_uncertain');
      expect(interrupted.isExplicitNegative).toBe(false);
      expect(interrupted.confidenceWeight).toBe(0);
      expect(interrupted.signedLabel).toBe(0);
    }

    const observerUncertain = classifyMusicSignal(
      makeMusicEvent({ source: 'observer', msPlayed: 12_000, reasonEnd: 'unknown', skipped: false }),
    );
    expect(observerUncertain.kind).toBe('interruption_or_uncertain');
    expect(observerUncertain.isExplicitNegative).toBe(false);
    expect(observerUncertain.confidenceWeight).toBe(0);
  });

  it('detects rediscovery strictly for dormant established favorites (>= 60 days)', () => {
    const now = Date.parse('2026-10-01T00:00:00Z');
    expect(isRediscoveryEvent(now - 90 * 86_400_000, now, 5, 60)).toBe(true);
    expect(isRediscoveryEvent(now - 20 * 86_400_000, now, 5, 60)).toBe(false);
    expect(isRediscoveryEvent(now - 90 * 86_400_000, now, 1, 60)).toBe(false);
  });
});

describe('V4 Session Sequence Model & Independent Multi-Channel Retrieval', () => {
  it('learns multi-order transitions, bigrams, and quantized PPMI embeddings and retrieves without target injection', () => {
    const syn = generateRealisticSyntheticDataset(101);
    const cutoffIdx = Math.floor(syn.music.length * 0.8);
    const trainMusic = syn.music.slice(0, cutoffIdx);
    const asOfMs = trainMusic[trainMusic.length - 1]!.timestampMs;

    const profile = buildEngineProfileV3(trainMusic, [], { asOfMs, timeZone: 'Asia/Tehran' });
    const seqArtifact = trainSessionSequenceModel(trainMusic, { asOfMs });
    expect(seqArtifact.trackKeys.length).toBeGreaterThan(20);
    expect(seqArtifact.artistKeys.length).toBeGreaterThan(10);
    expect(seqArtifact.artistEmbeddingsQ8.length).toBe(seqArtifact.artistKeys.length);

    // Verify JSON round-trip portability
    const reparsed = JSON.parse(JSON.stringify(seqArtifact)) as typeof seqArtifact;
    const seqIndex = new SessionSequenceIndex(reparsed);
    const catalog = buildAsOfCatalogIndex(profile);

    // Pick a known track from a non-top cluster (ambient_night) as active session prefix
    const nightTrack = trainMusic.find((m) => m.artist === 'Nils Frahm')!;
    const recentPlays = [
      {
        uri: nightTrack.uri,
        title: nightTrack.title,
        artist: nightTrack.artist,
        playedAtMs: asOfMs + 60_000,
        signal: 1.0,
      },
    ];

    const v4Retrieved = retrieveMusicCandidates('v4_multichannel', profile, catalog, {
      recentPlays,
      nowMs: asOfMs + 120_000,
      timeZone: 'Asia/Tehran',
      maxCandidates: 40,
      sequenceIndex: seqIndex,
    });
    const popRetrieved = retrieveMusicCandidates('baseline_popularity', profile, catalog, {
      recentPlays,
      nowMs: asOfMs + 120_000,
      timeZone: 'Asia/Tehran',
      maxCandidates: 40,
    });

    expect(v4Retrieved.length).toBe(40);
    // Multi-channel retrieval should retrieve ambient_night cluster tracks when Nils Frahm is playing
    const ambientArtists = new Set(['Nils Frahm', 'Olafur Arnalds', 'Max Richter', 'Brian Eno', 'Hammock']);
    const v4AmbientHits = v4Retrieved.filter((r) => ambientArtists.has(r.candidate.artist)).length;
    const popAmbientHits = popRetrieved.filter((r) => ambientArtists.has(r.candidate.artist)).length;
    expect(v4AmbientHits).toBeGreaterThan(popAmbientHits);
  });

  it('keeps inference modules strictly portable with zero Node-only imports', () => {
    const portableFiles = [
      'signal-taxonomy.ts',
      'sequence-model.ts',
      'retrieval.ts',
      'music-features.ts',
      'gbdt-ltr.ts',
      'podcast-challengers.ts',
    ];
    for (const file of portableFiles) {
      const content = readFileSync(
        path.resolve('experiments/session-analytics/src/v4', file),
        'utf8',
      );
      expect(content).not.toMatch(/from\s+['"]node:/);
    }
  });
});

describe('V4 Pairwise GBDT LTR', () => {
  it('learns non-linear feature interactions and produces deterministic compact trees', () => {
    // Non-linear XOR-like interaction: high relevance ONLY when f0 > 0.5 AND f1 > 0.5
    const groups: ILtrTrainingGroup[] = [];
    for (let g = 0; g < 35; g += 1) {
      groups.push({
        groupId: `g_${g}`,
        timestampMs: 1_700_000_000_000 + g * 60_000,
        items: [
          { features: new Float64Array([0.9, 0.9, 0.1]), relevance: 2, weight: 1.0, isExplicitNegative: false },
          { features: new Float64Array([0.9, 0.1, 0.5]), relevance: 0, weight: 1.0, isExplicitNegative: true },
          { features: new Float64Array([0.1, 0.9, 0.5]), relevance: 0, weight: 1.0, isExplicitNegative: true },
          { features: new Float64Array([0.1, 0.1, 0.9]), relevance: 0, weight: 0.4, isExplicitNegative: false },
        ],
      });
    }

    const model = trainPairwiseGbdtLtr(groups, ['f0', 'f1', 'f2'], {
      numTrees: 25,
      maxDepth: 2,
      learningRate: 0.12,
      l2Lambda: 1.0,
      minChildHessian: 0.5,
    });

    expect(model.trees.length).toBeGreaterThan(0);
    expect(model.featureImportance.length).toBeGreaterThan(0);

    const sPos = scoreGbdt(model, new Float64Array([0.9, 0.9, 0.1]));
    const sNeg1 = scoreGbdt(model, new Float64Array([0.9, 0.1, 0.5]));
    const sNeg2 = scoreGbdt(model, new Float64Array([0.1, 0.9, 0.5]));
    expect(sPos).toBeGreaterThan(sNeg1);
    expect(sPos).toBeGreaterThan(sNeg2);

    // Deterministic JSON round-trip
    const roundTripped = JSON.parse(JSON.stringify(model)) as typeof model;
    expect(scoreGbdt(roundTripped, new Float64Array([0.9, 0.9, 0.1]))).toBe(sPos);
  });
});

describe('V4 Podcast Exact-Episode Challengers', () => {
  it('strictly honors Spotify-authoritative resume_point and warns on small sample sizes', () => {
    const syn = generateRealisticSyntheticDataset(202);
    const profile = buildEngineProfileV3([], syn.podcast, { timeZone: 'Asia/Tehran' });
    const maxD90 = getMaxDecayedShowHours90d(profile);

    // Unverified historical episode (fullyPlayed: null) MUST yield liveResumeUtility === 0!
    const unverifiedCand: IPodcastCandidate = {
      uri: syn.podcast[0]!.uri,
      title: syn.podcast[0]!.episodeTitle,
      showName: syn.podcast[0]!.showName,
      durationMs: 2_700_000,
      fullyPlayed: null,
      resumePositionMs: null,
      source: 'saved_episodes',
    };
    const unverifiedFeat = extractPodcastEpisodeFeatures(
      profile,
      unverifiedCand,
      Date.parse('2026-12-20T12:00:00Z'),
      'Asia/Tehran',
      maxD90,
    );
    expect(unverifiedFeat.verifiedResume).toBe(false);
    expect(unverifiedFeat.features[8]).toBe(0);

    // Live-verified in-progress episode (fullyPlayed: false, resumePositionMs: 900_000) gets positive resume utility!
    const verifiedCand: IPodcastCandidate = {
      ...unverifiedCand,
      fullyPlayed: false,
      resumePositionMs: 900_000,
      source: 'spotify_live_verified',
    };
    const verifiedFeat = extractPodcastEpisodeFeatures(
      profile,
      verifiedCand,
      Date.parse('2026-12-20T12:00:00Z'),
      'Asia/Tehran',
      maxD90,
    );
    expect(verifiedFeat.verifiedResume).toBe(true);
    expect(verifiedFeat.features[8]).toBeGreaterThan(0.25);

    const trained = trainPodcastEpisodeChallengers(syn.podcast.slice(0, 30), 'Asia/Tehran');
    expect(trained.ridge.smallSampleWarning).toBe(true);
    expect(scorePodcastRidge(trained.ridge, verifiedFeat.features)).toBeGreaterThan(
      scorePodcastRidge(trained.ridge, unverifiedFeat.features),
    );
  });
});

describe('V4 Local Feedback Loop & Blinded A/B Comparison', () => {
  it('conceals arms, enforces immutable verdicts, and computes exact binomial p-values', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'v4-blinded-'));
    try {
      const storePath = path.join(tmpDir, 'blinded.json');
      const harness = new BlindedComparisonHarness(storePath);

      for (let i = 0; i < 6; i += 1) {
        const trial = harness.createTrial({
          trialId: `trial_${i}`,
          contextSummary: `Evening session ${i}`,
          baselineModel: 'v3_compact',
          baselineItems: [{ uri: 'spotify:track:b', title: 'Base', artist: 'A' }],
          challengerModel: 'v4_hybrid',
          challengerItems: [{ uri: 'spotify:track:c', title: 'Chal', artist: 'B' }],
        });
        expect('armMapping' in trial).toBe(false);
        const winner = trial.armA[0]!.uri === 'spotify:track:c' ? 'A' : 'B';
        harness.recordVerdict(`trial_${i}`, { winner });
      }

      // Immutable verdict guard
      expect(() => harness.recordVerdict('trial_0', { winner: 'tie' })).toThrow(/immutable/i);

      // Reload from disk and verify unblinded summary
      const reloaded = new BlindedComparisonHarness(storePath);
      const summary = reloaded.summarize('v3_compact', 'v4_hybrid');
      expect(summary.judgedTrials).toBe(6);
      expect(summary.modelWins['v4_hybrid']).toBe(6);
      expect(summary.challengerWinRate).toBe(1);
      expect(summary.twoSidedBinomialPValue).toBeLessThan(0.05);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never penalizes tracks or artists for interruption skips or not_now judgments', () => {
    const calibrator = new OnlineFeedbackCalibrator();
    const now = Date.parse('2027-01-10T18:00:00Z');

    const res = calibrator.ingestSession([
      makeMusicEvent({
        timestampMs: now,
        uri: 'spotify:track:interrupted1',
        title: 'Interrupted Song',
        artist: 'Favorite Band',
        msPlayed: 5_000,
        reasonEnd: 'logout',
        skipped: false,
      }),
      makeMusicEvent({
        timestampMs: now + 30_000,
        uri: 'spotify:track:uncertain1',
        title: 'Observer Cut',
        artist: 'Favorite Band',
        msPlayed: 8_000,
        reasonEnd: 'unknown',
        skipped: false,
        source: 'observer',
      }),
    ]);

    expect(res.ignoredInterruptions).toBe(2);
    expect(res.appliedExplicitNegative).toBe(0);
    expect(calibrator.getTrackCalibration('Interrupted Song', 'Favorite Band', now + 60_000)).toBe(0);

    // Explicit `not_now` MUST NOT produce a negative penalty
    calibrator.recordExplicitJudgment({
      title: 'Mood Song',
      artist: 'Mood Artist',
      judgment: 'not_now',
      nowMs: now,
    });
    expect(calibrator.getTrackCalibration('Mood Song', 'Mood Artist', now + 60_000)).toBe(0);

    // Explicit `love` produces positive bounded calibration
    calibrator.recordExplicitJudgment({
      title: 'Loved Song',
      artist: 'Loved Artist',
      judgment: 'love',
      nowMs: now,
    });
    expect(calibrator.getTrackCalibration('Loved Song', 'Loved Artist', now + 60_000)).toBeGreaterThan(0.1);
  });
});

describe('V4 Rolling-Origin Evaluation Harness, Ablations & Promotion Gate', () => {
  it('computes accurate paired bootstrap confidence intervals', () => {
    const base = [0.2, 0.3, 0.25, 0.15, 0.3, 0.2, 0.1, 0.25, 0.2, 0.18];
    const chal = [0.5, 0.55, 0.6, 0.45, 0.62, 0.52, 0.48, 0.58, 0.55, 0.5];
    const res = bootstrapPairedDelta('base', 'chal', 'NDCG@10', base, chal, 500, 77);
    expect(res.meanDelta).toBeGreaterThan(0.25);
    expect(res.ci95Low).toBeGreaterThan(0.2);
    expect(res.twoSidedPValue).toBeLessThan(0.01);
    expect(res.wins).toBe(10);
    expect(res.losses).toBe(0);
  });

  it('runs end-to-end chronological rolling-origin benchmark, ablations, portability check, and blocks promotion on synthetic data', () => {
    const syn = generateRealisticSyntheticDataset(2026);
    const report = runV4RollingOriginEvaluation(syn.music, syn.podcast, {
      datasetKind: 'synthetic_dry_run',
      timeZone: 'Asia/Tehran',
      numFolds: 2,
      maxEvalSessionsPerFold: 25,
      maxTrainGbdtGroups: 80,
      seed: 2026,
    });

    expect(report.rollingFolds.length).toBe(2);
    expect(report.aggregateRetrieval.length).toBe(4);
    expect(report.aggregateEndToEnd.length).toBe(10);
    expect(report.aggregateFixedPool.length).toBe(7);
    expect(report.aggregatePodcast.length).toBe(4);
    expect(report.ablations.length).toBe(6);
    expect(report.retrospectiveObserverDiagnostic).not.toBeNull();
    expect(report.portability.withinWorkerLimit).toBe(true);
    expect(report.portability.combinedV4Bytes).toBeGreaterThan(0);

    // Multi-channel independent retrieval should beat static top-K popularity on Recall@50
    const popRet = report.aggregateRetrieval.find((r) => r.strategy === 'baseline_popularity')!;
    const v4Ret = report.aggregateRetrieval.find((r) => r.strategy === 'v4_multichannel')!;
    expect(v4Ret.recallAt50).toBeGreaterThanOrEqual(popRet.recallAt50);

    // Synthetic dry-run MUST NEVER promote a challenger into production
    expect(report.promotionDecision.musicDecision).toBe('retain_v3');
    expect(report.promotionDecision.podcastDecision).toBe('retain_decayed_show_hours_90d');
  }, 30_000);
});
