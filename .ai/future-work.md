# Future work and planned milestones

This file records durable, not-yet-started work on the Adaptive Spotify
Listening Engine. It is a plan, not a task state: nothing here is in progress and
no code in `src/`, `worker/`, the installer or the plugin implements it yet.
Active work lives in `ongoing/`; product direction lives in `vision.md`.

Read this when planning Phase 3–5 work, ranking changes, or anything that would
change how listening behavior becomes a recommendation.

## Milestones

| Milestone | Status | Depends on |
| --- | --- | --- |
| Session-aware preference adaptation | Planned — pending real-world listening data | Validated scoring and ranking on real captures; an evaluation loop |

---

## Session-Aware Preference Adaptation

- **Status:** Planned — pending real-world listening data
- **Priority:** After validating the current scoring and ranking engine

### Goal

Let the recommendation engine recognize preference changes **within** a listening
session and adapt recommendations accordingly, deterministically and without an
LLM.

The engine should follow what is working now, not only what has worked
historically — the core promise in `vision.md`.

### Current limitation

`experiments/session-analytics/src/ranking.ts` ranks candidates from:

- long-term track affinity and artist affinity (`scoring.ts`, 30-day half-life),
- a recency penalty for tracks heard recently,
- a flat bonus for an artist already present in the current session.

It cannot distinguish between earlier and more recent preferences inside that
session. Presence of an artist is treated as interest, but it may be an artist
the listener is moving away from. A session that starts with hard rock and ends
in melodic alternative is scored as one undifferentiated session.

### Proposed implementation

1. **Short-term preference model.** Derive preferences from recent playback
   behavior (e.g. the last 5–10 tracks or segments), using skips, completions and
   replays. Reuse the existing per-segment outcomes; do not invent new signals
   the observer does not capture.
2. **Dynamic weighting.** Combine long-term affinity with short-term session
   preference. Increase the weight of recent behavior only when consistent
   evidence suggests a shift, so one skip does not dominate.
3. **Preference-shift detection.** Identify a meaningful change in listening
   patterns — sustained completion of a different artist/genre cluster, repeated
   skips of the previously dominant one — rather than reacting to individual
   skips.
4. **Musical similarity (later).** Add track characteristics or similarity
   signals so transitions across artists and genres can be recognized. Requires a
   data source that survives Spotify's current API restrictions; do not fabricate
   audio features.
5. **Explainable ranking.** Preserve each component's contribution in the score
   and in the explanation: long-term taste, session preference, recency, and any
   similarity term.

Explicit mood classification, embeddings, or heavier models are **out of scope**
until real listening data shows the lightweight version is insufficient.

### Validation

- Collect several days of natural listening before implementing. The archived
  `sessions/_test/` captures are test behavior and must not drive tuning.
- Compare against the existing long-term affinity baseline: does session-aware
  ranking predict subsequently accepted tracks better?
- Run only in **shadow mode**: no Spotify mutation, no queue insertion, no
  playback change.
- Record what the listener actually played next so "was the top candidate a good
  call?" has an answer; this evaluation loop does not exist yet.

### Success criteria

- Detect sustained changes in listening preference within a session.
- Adapt without overreacting to isolated skips.
- Improve acceptance versus the current ranker on real data.
- Keep every decision deterministic, explainable and LLM-independent.

### Implementation principle

Start with lightweight recency-weighted behavioral scoring. Add explicit mood
classification, musical embeddings or more complex algorithms only when real
listening data demonstrates their value.

### Where it would live

- Analyzer: `experiments/session-analytics/src/` — the short-term model belongs
  beside `scoring.ts`, the weighting/shift logic beside `ranking.ts`, with tests
  in `experiments/session-analytics/test/` and a CLI flag or field that records
  the weighting mode used, the way `sessionization.version` does today.
- Not in `src/` and not on the MCP surface: the analyzer is read-only and never
  queues music, and the MCP server is a separate product surface.
- Adding infrastructure (Worker persistence, Durable Objects, upload) is a
  separate decision, not part of this milestone.

### Prerequisites before starting

- Real captures containing skips and replays, not only completions.
- Accepted scoring weights and ranking weights (currently first proposals).
- A repeatable, non-committing candidate-pool generation script.
- An evaluation method that records acceptance, not just play history.
