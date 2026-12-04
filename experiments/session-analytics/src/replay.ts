import { toTimeline } from './capture.ts';
import type { CandidatePool } from './candidates.ts';
import type { Capture } from './model.ts';
import { rankCandidates } from './ranking.ts';
import { addSignal, type HistorySignal, type Prior } from './replay-history.ts';
import { score } from './scoring.ts';
import { resolveTrack, sessionize, type PlaySegment } from './sessionize.ts';

function identity(segment: PlaySegment) {
  return JSON.stringify([segment.startMs, segment.uri, segment.name, segment.artist]);
}

export function replay(captures: Capture[], pool: CandidatePool, history: HistorySignal[] = []) {
  // Full sessions supply labels only, including the naturally bounded successor.
  const successors = new Map<string, PlaySegment>();
  for (const session of sessionize(toTimeline(captures))) {
    session.segments.slice(1).forEach((target, i) => successors.set(identity(session.segments[i]), target));
  }
  const poolUris = new Set<string>();
  const tracks = pool.tracks.filter(track => {
    if (poolUris.has(track.uri)) return false;
    poolUris.add(track.uri);
    return true;
  });
  const fixedPool = { ...pool, tracks };
  const byUri = new Map(tracks.map(track => [track.uri, track]));
  let conflictingTargetMetadata = 0;
  const arrivals = captures.flatMap((capture, index) => capture.events.map(event => ({
    index, event, at: Math.max(capture.header.started_at_ms, event.received_at_ms, event.posted_at_ms ?? 0),
  }))).sort((a, b) => a.at - b.at);
  if (arrivals.some(arrival => !Number.isFinite(arrival.at))) {
    throw new Error('Replay requires finite capture start, receipt and posting times');
  }
  const prefixes: Capture[] = captures.map(({ file, header }) => ({ file, header, events: [] }));
  const seen = new Set<string>();
  const archive = { tracks: new Map<string, Prior>(), artists: new Map<string, Prior>() };
  const rows = [...history].sort((a,b) => a.atMs - b.atMs);
  let h = 0;
  const checkpoints = [];
  for (let i = 0; i < arrivals.length;) {
    const nowMs = arrivals[i].at;
    do {
      const { index, event } = arrivals[i++];
      prefixes[index].events.push(event);
    } while (i < arrivals.length && arrivals[i].at === nowMs);
    const prefix = toTimeline(prefixes);
    const sessions = sessionize(prefix);
    const session = sessions.at(-1);
    const previous = session?.segments.at(-1);
    if (!session || previous?.outcome !== 'completed') continue;
    const key = identity(previous);
    if (seen.has(key)) continue;
    seen.add(key);
    const target = successors.get(key);
    if (!target?.uri?.match(/^spotify:track:[a-zA-Z0-9]+$/) || target.startMs <= nowMs) continue;
    const candidate = byUri.get(target.uri);
    if (candidate && target.name && candidate.name !== target.name) {
      conflictingTargetMetadata++;
      continue;
    }
    // A paused-only or metadata-only transition may already reveal another track.
    if (prefix.some(e => e.atMs >= previous.endMs && resolveTrack(e) &&
      resolveTrack(e)?.key !== [previous.uri ?? '', previous.name ?? '', previous.artist ?? ''].join('|'))) continue;
    while (h < rows.length && rows[h].atMs <= nowMs) {
      const row = rows[h++];
      addSignal(archive.tracks, row.uri, row.signal);
      addSignal(archive.artists, row.artist, row.signal);
    }
    const scores = score(sessions, { nowMs });
    const options = { session, nowMs, limit: tracks.length };
    const a = rankCandidates(fixedPool, scores, options);
    const b = rankCandidates(fixedPool, scores, { ...options, archive });
    const rankOf = (ranked: typeof a) => ranked.findIndex(track => track.uri === target.uri) + 1 || null;
    checkpoints.push({ nowMs, target: target.uri, outcome: target.outcome,
      retrospectivePool: !(pool.generatedAtMs !== undefined && pool.generatedAtMs <= nowMs),
      inPool: poolUris.has(target.uri), eligiblePoolSize: a.length, A: rankOf(a), B: rankOf(b),
      rankingA: a.map(track => track.uri), rankingB: b.map(track => track.uri) });
  }
  const accepted = checkpoints.filter(row => row.outcome === 'completed');
  const n = accepted.length;
  const covered = accepted.filter(row => row.A !== null).length;
  const miss = tracks.length + 1;
  function metrics(arm: 'A' | 'B') {
    return {
      hitRate10: n ? accepted.filter(row => row[arm] !== null && row[arm]! <= 10).length / n : null,
      meanRank: n ? accepted.reduce((sum, row) => sum + (row[arm] ?? miss), 0) / n : null,
    };
  }
  const wins = accepted.filter(row => (row.B ?? miss) < (row.A ?? miss));
  const losses = accepted.filter(row => (row.B ?? miss) > (row.A ?? miss));
  return { conflictingTargetMetadata, eligibleCheckpoints: checkpoints.length, accepted: n,
    skipped: checkpoints.filter(row => row.outcome === 'skipped').length,
    unknown: checkpoints.filter(row => row.outcome === 'unknown').length,
    acceptedInPool: accepted.filter(row => row.inPool).length, acceptedAfterExclusions: covered,
    uniquePoolSize: tracks.length, missRank: miss, insufficientSample: n < 30,
    insufficientCoverage: !n || covered / n < 0.5, A: metrics('A'), B: metrics('B'),
    wins: wins.length, losses: losses.length, ties: n - wins.length - losses.length,
    firstWinAtMs: wins[0]?.nowMs ?? null, firstLossAtMs: losses[0]?.nowMs ?? null, checkpoints };
}
