// Portable listening signal taxonomy for V4 experiments and online feedback loop.
// Strictly separates intentional listening, repeats, passive/shuffle acceptance,
// rediscovery, explicit early skips, shuffle exposure skips, and interruptions/uncertain signals.
// CRITICAL RULE: Never treat missing feedback, unobserved items, or playback interruptions
// as negative dislike.

import type { IMusicInteraction } from '../../../../src/recommendation/v3/types.js';

export type TListeningSignalKind =
  | 'intentional_play'
  | 'repeat_play'
  | 'passive_accept'
  | 'explicit_skip'
  | 'shuffle_skip'
  | 'interruption_or_uncertain';

export interface IClassifiedMusicSignal {
  kind: TListeningSignalKind;
  isPositive: boolean;
  isIntentional: boolean;
  isRepeat: boolean;
  isShuffle: boolean;
  /** True ONLY for genuine skip evidence (explicit or shuffle early skip); NEVER true for interruptions. */
  isExplicitNegative: boolean;
  /** True when the event ended due to an interruption or uncertain Observer reconstruction. */
  isInterruptionOrUncertain: boolean;
  /** Non-negative confidence weight for training / online updates (0 for uncertain interruptions). */
  confidenceWeight: number;
  /** Signed preference label in [-1, +1] (0 for uncertain/interrupted plays). */
  signedLabel: number;
}

const INTENTIONAL_START_REASONS = new Set(['clickrow', 'playbtn', 'backbtn']);
const INTERRUPTION_END_REASONS = new Set([
  'logout',
  'remote',
  'unexpected-exit',
  'unexpected-exit-while-paused',
  'unknown',
  '',
]);

/**
 * Classifies a single music listening event without mistaking interruptions or missing
 * Observer metadata for negative feedback.
 */
export function classifyMusicSignal(
  ev: IMusicInteraction,
  opts?: { priorSessionUris?: ReadonlySet<string> },
): IClassifiedMusicSignal {
  const start = (ev.reasonStart ?? '').toLowerCase().trim();
  const end = (ev.reasonEnd ?? '').toLowerCase().trim();
  const ms = Math.max(0, ev.msPlayed);
  const dur = ev.durationMs && ev.durationMs > 0 ? ev.durationMs : undefined;
  const ratio = dur ? ms / dur : undefined;
  const isShuffle = ev.shuffle === true;
  const isObserver = ev.source === 'observer';

  const isRepeatStart =
    start === 'backbtn' || Boolean(opts?.priorSessionUris?.has(ev.uri));
  const isIntentionalStart = INTENTIONAL_START_REASONS.has(start) && !isShuffle;

  // 1. Positive sustained / completed listening
  const completed =
    end === 'trackdone' ||
    (ratio !== undefined && ratio >= 0.72 && ms >= 30_000) ||
    ms >= 150_000;
  const sustained =
    completed ||
    ms >= 45_000 ||
    (ratio !== undefined && ratio >= 0.45 && ms >= 25_000);

  if (sustained) {
    if (isRepeatStart && ms >= 30_000) {
      return {
        kind: 'repeat_play',
        isPositive: true,
        isIntentional: true,
        isRepeat: true,
        isShuffle,
        isExplicitNegative: false,
        isInterruptionOrUncertain: false,
        confidenceWeight: isObserver ? 0.9 : 1.15,
        signedLabel: completed ? 1.0 : 0.85,
      };
    }
    if (isIntentionalStart) {
      return {
        kind: 'intentional_play',
        isPositive: true,
        isIntentional: true,
        isRepeat: false,
        isShuffle: false,
        isExplicitNegative: false,
        isInterruptionOrUncertain: false,
        confidenceWeight: isObserver ? 0.9 : 1.2,
        signedLabel: completed ? 1.0 : 0.88,
      };
    }
    return {
      kind: 'passive_accept',
      isPositive: true,
      isIntentional: false,
      isRepeat: false,
      isShuffle,
      isExplicitNegative: false,
      isInterruptionOrUncertain: false,
      confidenceWeight: isObserver ? 0.75 : isShuffle ? 0.8 : 0.95,
      signedLabel: completed ? 0.9 : 0.72,
    };
  }

  // 2. Interruption or uncertain Observer signal — NEVER treat as negative dislike!
  // Short listens that ended because of app exit, logout, device switch, endplay pause,
  // or Observer snapshot boundaries without explicit fwdbtn/skipped=true are strictly uncertain.
  const hasExplicitSkipReason = end === 'fwdbtn' || ev.skipped === true;
  if (!hasExplicitSkipReason || INTERRUPTION_END_REASONS.has(end) || (isObserver && end !== 'fwdbtn' && ev.skipped !== true)) {
    return {
      kind: 'interruption_or_uncertain',
      isPositive: false,
      isIntentional: false,
      isRepeat: false,
      isShuffle,
      isExplicitNegative: false,
      isInterruptionOrUncertain: true,
      confidenceWeight: 0,
      signedLabel: 0,
    };
  }

  // 3. Explicit early skip (< 30s with explicit skip indicator)
  if (ms < 30_000) {
    // Extremely brief (< 1.5s) double-tap skips in shuffle are noisy rapid-zapping
    const rapidZapDamp = ms < 1_500 ? 0.5 : 1.0;
    if (isShuffle) {
      return {
        kind: 'shuffle_skip',
        isPositive: false,
        isIntentional: false,
        isRepeat: false,
        isShuffle: true,
        isExplicitNegative: true,
        isInterruptionOrUncertain: false,
        confidenceWeight: 0.45 * rapidZapDamp,
        signedLabel: -0.45,
      };
    }
    return {
      kind: 'explicit_skip',
      isPositive: false,
      isIntentional: false,
      isRepeat: false,
      isShuffle: false,
      isExplicitNegative: true,
      isInterruptionOrUncertain: false,
      confidenceWeight: (isObserver ? 0.65 : 1.0) * rapidZapDamp,
      signedLabel: -0.9,
    };
  }

  // Mid-track skip (30s..45s): ambiguous partial listen, treat as uncertain rather than dislike
  return {
    kind: 'interruption_or_uncertain',
    isPositive: false,
    isIntentional: false,
    isRepeat: false,
    isShuffle,
    isExplicitNegative: false,
    isInterruptionOrUncertain: true,
    confidenceWeight: 0,
    signedLabel: 0,
  };
}

/**
 * Checks whether a track play represents a rediscovery event (track not played for >= minDormantDays
 * after having established prior positive history).
 */
export function isRediscoveryEvent(
  lastPlayedBeforeMs: number | undefined,
  currentMs: number,
  priorAcceptedCount: number,
  minDormantDays = 60,
): boolean {
  if (!lastPlayedBeforeMs || priorAcceptedCount < 2) return false;
  return currentMs - lastPlayedBeforeMs >= minDormantDays * 86_400_000;
}
