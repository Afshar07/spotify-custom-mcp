// Portable bounded-concurrency wave runner for Spotify API reads.
// Zero Node-only imports so Cloudflare Workers and local Node share identical behavior.

export const DEFAULT_PODCAST_FETCH_CONCURRENCY = 4;

export type TBoundedWaveTaskResult<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown }
  | { status: 'skipped'; reason: unknown };

export interface IBoundedWaveOptions {
  /** Maximum number of tasks allowed in flight simultaneously (defaults to 4). */
  concurrency?: number;
  /**
   * When true (default), stop launching new queued tasks in this wave as soon as any
   * task throws a SpotifyApiError with HTTP status 429. Already-in-flight tasks finish
   * naturally; unstarted queued tasks receive `{ status: 'skipped', reason }`.
   */
  stopOnRateLimit?: boolean;
}

/**
 * Structurally detects SpotifyApiError(429, ...) without coupling recommendation/v3
 * to the Node/Worker SpotifyClient module.
 */
export function isSpotifyRateLimitError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const candidate = err as Error & { status?: unknown };
  return candidate.name === 'SpotifyApiError' && candidate.status === 429;
}

/**
 * Executes `worker` across `items` with bounded in-flight concurrency while returning
 * results strictly aligned to the original input order (`0..items.length - 1`).
 */
export async function runBoundedWave<TItem, TResult>(
  items: readonly TItem[],
  worker: (item: TItem, index: number) => Promise<TResult>,
  options: IBoundedWaveOptions = {},
): Promise<Array<TBoundedWaveTaskResult<TResult>>> {
  if (items.length === 0) return [];

  const requestedConcurrency = options.concurrency ?? DEFAULT_PODCAST_FETCH_CONCURRENCY;
  const concurrency = Math.max(1, Math.min(items.length, Math.floor(requestedConcurrency)));
  const stopOnRateLimit = options.stopOnRateLimit ?? true;

  const results: Array<TBoundedWaveTaskResult<TResult> | undefined> = new Array<
    TBoundedWaveTaskResult<TResult> | undefined
  >(items.length).fill(undefined);
  let nextIndex = 0;
  let rateLimitError: unknown = null;

  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (stopOnRateLimit && rateLimitError !== null) return;
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;

      try {
        const value = await worker(items[idx]!, idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (err) {
        results[idx] = { status: 'rejected', reason: err };
        if (stopOnRateLimit && rateLimitError === null && isSpotifyRateLimitError(err)) {
          rateLimitError = err;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  return results.map((entry) =>
    entry !== undefined ? entry : { status: 'skipped', reason: rateLimitError },
  );
}
