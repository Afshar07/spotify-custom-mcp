import {
  EFlowStrategy,
  type IFlowEntry,
  type IFlowMetrics,
  type IFlowMove,
  type IFlowNeedsInput,
  type IFlowOptions,
  type IFlowPlan,
  type INormalizedTrack,
} from '../models/curation.js';
import { primaryArtistKey } from './playlist-items.js';

export const DEFAULT_FLOW_EDGE_COUNT = 3;
const MAX_REPORTED_MISSING_SCORES = 20;

function toEntry(track: INormalizedTrack): IFlowEntry {
  return {
    uri: track.uri,
    name: track.name,
    artists: track.artists.map((artist) => artist.name),
    fromPosition: track.position,
  };
}

export function measureFlow(tracks: INormalizedTrack[]): IFlowMetrics {
  let adjacentSameArtistPairs = 0;
  let longestSameArtistRun = tracks.length > 0 ? 1 : 0;
  let run = 1;

  for (let index = 1; index < tracks.length; index += 1) {
    const previous = primaryArtistKey(tracks[index - 1]);
    const current = primaryArtistKey(tracks[index]);
    if (previous !== undefined && previous === current) {
      adjacentSameArtistPairs += 1;
      run += 1;
      longestSameArtistRun = Math.max(longestSameArtistRun, run);
    } else {
      run = 1;
    }
  }
  return { adjacentSameArtistPairs, longestSameArtistRun };
}

interface ITrackQueue {
  tracks: INormalizedTrack[];
  head: number;
}

interface IArtistBucket {
  key: string;
  tracks: INormalizedTrack[];
  indices: number[];
  head: number;
}

class BinaryHeap<T> {
  private readonly items: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    this.items.push(item);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.compare(this.items[index], this.items[parent]) >= 0) {
        break;
      }
      const tmp = this.items[parent];
      this.items[parent] = this.items[index];
      this.items[index] = tmp;
      index = parent;
    }
  }

  pop(): T | undefined {
    const length = this.items.length;
    if (length === 0) {
      return undefined;
    }
    const top = this.items[0];
    const last = this.items.pop()!;
    if (length > 1) {
      this.items[0] = last;
      let index = 0;
      const newLength = length - 1;
      while (true) {
        const left = (index << 1) + 1;
        const right = left + 1;
        let best = index;
        if (left < newLength && this.compare(this.items[left], this.items[best]) < 0) {
          best = left;
        }
        if (right < newLength && this.compare(this.items[right], this.items[best]) < 0) {
          best = right;
        }
        if (best === index) {
          break;
        }
        const tmp = this.items[index];
        this.items[index] = this.items[best];
        this.items[best] = tmp;
        index = best;
      }
    }
    return top;
  }
}

/** Takes one track per artist per round, artists ordered by first appearance. */
export function balanceArtists(tracks: INormalizedTrack[]): INormalizedTrack[] {
  const groups = new Map<string, ITrackQueue>();
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    const key = primaryArtistKey(track) ?? `unknown:${index}`;
    const existing = groups.get(key);
    if (existing) {
      existing.tracks.push(track);
    } else {
      groups.set(key, { tracks: [track], head: 0 });
    }
  }

  let active = [...groups.values()];
  const result: INormalizedTrack[] = [];
  while (active.length > 0) {
    const nextActive: ITrackQueue[] = [];
    for (const queue of active) {
      result.push(queue.tracks[queue.head]);
      queue.head += 1;
      if (queue.head < queue.tracks.length) {
        nextActive.push(queue);
      }
    }
    active = nextActive;
  }
  return result;
}

/**
 * Keeps the original order as much as possible while avoiding back-to-back
 * tracks by the same primary artist. An artist holding more than half of the
 * remaining tracks is placed immediately so repeats are not forced at the end.
 */
export function minimizeRepetition(tracks: INormalizedTrack[]): INormalizedTrack[] {
  if (tracks.length <= 1) {
    return [...tracks];
  }

  const buckets = new Map<string, IArtistBucket>();
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    const key = primaryArtistKey(track) ?? `unknown:${index}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.tracks.push(track);
      existing.indices.push(index);
    } else {
      buckets.set(key, { key, tracks: [track], indices: [index], head: 0 });
    }
  }

  const byCount = new BinaryHeap<{ bucket: IArtistBucket; count: number }>((a, b) => b.count - a.count);
  const byIndex = new BinaryHeap<{ bucket: IArtistBucket; index: number }>((a, b) => a.index - b.index);

  for (const bucket of buckets.values()) {
    byCount.push({ bucket, count: bucket.tracks.length });
    byIndex.push({ bucket, index: bucket.indices[0] });
  }

  const peekMaxCount = () => {
    while (byCount.size > 0) {
      const top = byCount.peek()!;
      const remaining = top.bucket.tracks.length - top.bucket.head;
      if (remaining > 0 && top.count === remaining) {
        return top;
      }
      byCount.pop();
    }
    return undefined;
  };

  const popEarliest = () => {
    while (byIndex.size > 0) {
      const top = byIndex.pop()!;
      if (top.bucket.head < top.bucket.tracks.length && top.bucket.indices[top.bucket.head] === top.index) {
        return top;
      }
    }
    return undefined;
  };

  const result: INormalizedTrack[] = [];
  let previousKey: string | undefined;

  for (let remainingCount = tracks.length; remainingCount > 0; remainingCount -= 1) {
    let pickedBucket: IArtistBucket | undefined;

    const topCount = peekMaxCount();
    if (topCount && topCount.bucket.key !== previousKey && topCount.count * 2 > remainingCount) {
      pickedBucket = topCount.bucket;
    } else {
      const first = popEarliest();
      if (first) {
        if (first.bucket.key !== previousKey) {
          pickedBucket = first.bucket;
        } else {
          const second = popEarliest();
          if (second) {
            byIndex.push(first);
            pickedBucket = second.bucket;
          } else {
            pickedBucket = first.bucket;
          }
        }
      }
    }

    if (!pickedBucket) {
      break;
    }

    result.push(pickedBucket.tracks[pickedBucket.head]);
    pickedBucket.head += 1;
    previousKey = pickedBucket.key;

    const nextRemaining = pickedBucket.tracks.length - pickedBucket.head;
    if (nextRemaining > 0) {
      byCount.push({ bucket: pickedBucket, count: nextRemaining });
      byIndex.push({ bucket: pickedBucket, index: pickedBucket.indices[pickedBucket.head] });
    }
  }
  return result;
}

function sortByScore(
  tracks: INormalizedTrack[],
  scores: Record<string, number>,
  direction: 'asc' | 'desc',
): INormalizedTrack[] {
  const sign = direction === 'asc' ? 1 : -1;
  return tracks
    .map((track, index) => ({ track, index }))
    .sort(
      (left, right) =>
        sign * (scores[left.track.uri] - scores[right.track.uri]) || left.index - right.index,
    )
    .map((entry) => entry.track);
}

function applyScoreStrategy(
  tracks: INormalizedTrack[],
  strategy: EFlowStrategy,
  scores: Record<string, number>,
  edgeCount: number,
): INormalizedTrack[] {
  const edge = Math.min(Math.max(edgeCount, 0), tracks.length);
  if (strategy === EFlowStrategy.GradualBuild) {
    return sortByScore(tracks, scores, 'asc');
  }

  const ranked = sortByScore(tracks, scores, strategy === EFlowStrategy.CalmStart ? 'asc' : 'desc');
  const chosen = new Set(ranked.slice(0, edge));
  const rest = tracks.filter((track) => !chosen.has(track));
  if (strategy === EFlowStrategy.CalmStart) {
    return [...ranked.slice(0, edge), ...rest];
  }
  // strong_finish: the highest-scored tracks close the playlist, lowest of them first.
  return [...rest, ...ranked.slice(0, edge).reverse()];
}

/** Orders `kept` to match `proposedOrder`, requiring an exact multiset match. */
function applyProposedOrder(kept: INormalizedTrack[], proposedOrder: string[]): INormalizedTrack[] {
  const pool = new Map<string, ITrackQueue>();
  for (const track of kept) {
    const existing = pool.get(track.uri);
    if (existing) {
      existing.tracks.push(track);
    } else {
      pool.set(track.uri, { tracks: [track], head: 0 });
    }
  }

  const result: INormalizedTrack[] = [];
  const unknown: string[] = [];
  for (const uri of proposedOrder) {
    const queue = pool.get(uri);
    if (queue && queue.head < queue.tracks.length) {
      result.push(queue.tracks[queue.head]);
      queue.head += 1;
    } else {
      unknown.push(uri);
    }
  }

  const missing: string[] = [];
  for (const queue of pool.values()) {
    for (let index = queue.head; index < queue.tracks.length; index += 1) {
      missing.push(queue.tracks[index].uri);
    }
  }

  if (unknown.length > 0 || missing.length > 0) {
    const parts: string[] = [];
    if (unknown.length > 0) {
      parts.push(`not in the playlist or repeated too often: ${unknown.slice(0, 5).join(', ')}`);
    }
    if (missing.length > 0) {
      parts.push(`playlist items missing from the proposed order: ${missing.slice(0, 5).join(', ')}`);
    }
    throw new Error(
      `proposedOrder must contain every playlist item exactly once (${parts.join('; ')}). Nothing was changed.`,
    );
  }
  return result;
}

/**
 * Computes a deterministic sequence for a playlist. Subjective strategies
 * need caller-supplied scores or an explicit order; energy, tempo and key are
 * never inferred. Returns a "needs input" result when that input is absent.
 */
export function planFlow(
  tracks: INormalizedTrack[],
  options: IFlowOptions,
): IFlowPlan | IFlowNeedsInput {
  const excludeUris = new Set(options.excludeUris ?? []);
  const kept = tracks.filter((track) => !excludeUris.has(track.uri));
  const excluded = tracks.filter((track) => excludeUris.has(track.uri));
  const { strategy } = options;
  const deterministic =
    strategy === EFlowStrategy.BalancedArtists || strategy === EFlowStrategy.MinimizeRepetition;

  if (deterministic && (options.scores || options.proposedOrder)) {
    throw new Error(
      `Strategy "${strategy}" is computed from artist metadata only; do not supply scores or proposedOrder (use "custom" for an explicit order).`,
    );
  }

  let ordered: INormalizedTrack[];
  if (strategy === EFlowStrategy.BalancedArtists) {
    ordered = balanceArtists(kept);
  } else if (strategy === EFlowStrategy.MinimizeRepetition) {
    ordered = minimizeRepetition(kept);
  } else if (options.proposedOrder) {
    ordered = applyProposedOrder(kept, options.proposedOrder);
  } else if (strategy === EFlowStrategy.Custom) {
    return {
      needsInput: true,
      reason: 'Strategy "custom" needs proposedOrder: a full ordering of the playlist item URIs.',
    };
  } else if (options.scores) {
    const missingScoreUris = kept
      .map((track) => track.uri)
      .filter((uri) => !Number.isFinite(options.scores?.[uri]));
    if (missingScoreUris.length > 0) {
      return {
        needsInput: true,
        reason: 'Every playlist item needs a numeric score for this strategy.',
        missingScoreUris: [...new Set(missingScoreUris)].slice(0, MAX_REPORTED_MISSING_SCORES),
      };
    }
    ordered = applyScoreStrategy(kept, strategy, options.scores, options.edgeCount);
  } else {
    return {
      needsInput: true,
      reason: `Strategy "${strategy}" is subjective. Supply scores (URI -> number, higher = more intense) or a full proposedOrder; this server does not compute energy, tempo or key.`,
    };
  }

  const keptIndex = new Map(kept.map((track, index) => [track, index]));
  const movedItems = ordered.filter((track, index) => keptIndex.get(track) !== index).length;

  return {
    order: ordered.map(toEntry),
    excluded: excluded.map(toEntry),
    before: measureFlow(kept),
    after: measureFlow(ordered),
    movedItems,
  };
}

/**
 * Converts a target ordering into Spotify reorder operations. `targetIndices[i]`
 * is the current index of the item that must end at position `i`. Each move
 * applies to the playlist as left by the previous move.
 */
export function computeReorderMoves(targetIndices: number[]): IFlowMove[] {
  const count = targetIndices.length;
  // Fenwick traversal requires a complete permutation of valid integer indices.
  const seen = new Uint8Array(count);
  for (const item of targetIndices) {
    if (!Number.isInteger(item) || item < 0 || item >= count || seen[item]) {
      throw new RangeError('Target indices must be a permutation of playlist item indices.');
    }
    seen[item] = 1;
  }
  const tree = new Int32Array(count + 1);
  for (let i = 1; i <= count; i += 1) {
    tree[i] += 1;
    const parent = i + (i & -i);
    if (parent <= count) {
      tree[parent] += tree[i];
    }
  }

  const moves: IFlowMove[] = [];
  for (let target = 0; target < count; target += 1) {
    const item = targetIndices[target];
    let unplacedBefore = 0;
    for (let i = item; i > 0; i -= i & -i) {
      unplacedBefore += tree[i];
    }

    const from = target + unplacedBefore;
    if (from !== target) {
      moves.push({ rangeStart: from, insertBefore: target });
    }

    for (let i = item + 1; i <= count; i += i & -i) {
      tree[i] -= 1;
    }
  }
  return moves;
}
