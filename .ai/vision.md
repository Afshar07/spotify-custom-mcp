# Adaptive Spotify Listening Engine — Product Vision

Status: long-term personal research project. The current workspace contains the
Spotify integration, hosted connector, and playback-observation groundwork; it
is not yet the recommendation engine.

## Core principle

The system learns from listening behavior, not conversations or manually
submitted preferences. Recommendation decisions must be deterministic,
explainable, and independent of LLM inference.

## Problem

Traditional recommenders rely mostly on historical listening patterns and
predefined personalization. Musical preference is contextual: a user may want
Eminem in the morning, melodic alternative rock while working, heavy metal when
aggressive, and introspective music late at night. Preferences can also change
within one listening session.

We want a system that continuously adapts to what the user wants to listen to
**right now**, rather than only what they have historically enjoyed.

## Target architecture

```text
Spotify playback (phone / desktop / other)
        │
        ▼
Playback observation (Android companion / other sources)
  track changes, play/pause, skips, timing, repeats, duration, queue
        │ normalized events
        ▼
Adaptive recommendation engine
  session analysis, behavioral scoring, preference modeling,
  track similarity, candidate ranking
        │ recommendations
        ▼
Spotify integration
  existing Spotify MCP / Web API
  queue additions and playback control where supported
        │
        ▼
More listening ── feedback loop
```

### A. Playback observer

A lightweight, event-driven observer that forwards normalized listening events.
The first target is a native Kotlin Android companion.

Capture where observable:

- track changes
- playback start/stop
- play/pause
- skips and skip timing
- listening duration
- repeated tracks
- queue changes

Avoid continuous Spotify Web API polling. Investigate native broadcasts, SDKs,
and other supported event-driven mechanisms. The Android companion is the first
observation source, not necessarily the only one.

### B. Behavioral analysis engine

Convert events into behavioral signals and maintain three time horizons:

- long-term preferences: what the user generally enjoys
- short-term preferences: what the user currently enjoys
- session preferences: what is working in this listening session

Example signals:

| Behavior | Possible interpretation |
| --- | --- |
| Immediate skip | Strong negative signal |
| Skip after 30 seconds | Moderate negative signal |
| Complete playback | Positive signal |
| Replay | Strong positive signal |
| Repeated artist selection | Increased current interest |
| Several similar songs completed | Emerging session preference |

### C. Recommendation algorithm

Start deterministic and statistical; add complexity only when real data
justifies it.

Candidate techniques:

- Exponential Moving Average (EMA) for preference adaptation
- weighted behavioral scoring
- cosine similarity for track similarity
- K-Nearest Neighbors for candidate discovery
- contextual bandits for balancing familiar music and exploration

The engine should eventually discover patterns, detect preference changes,
predict likely next tracks, avoid repeatedly recommending rejected tracks,
balance familiar and new music, and recognize when a strategy stops working.

**Library coverage:** The entire Liked Songs library (3,000+ tracks today) is
a candidate source. Page through the library rather than limiting eligibility
to a recent window or a fixed number of latest likes. Save date and playback
recency may affect rank and sampling; age alone must not remove a liked track
from consideration. The engine can still return a bounded set for each
session and include discovery tracks outside the library.

### D. Spotify integration

Reuse the existing Spotify MCP/Worker capabilities instead of duplicating
authentication and API code. The engine should eventually be able to:

1. generate candidate tracks
2. rank them against the current session profile
3. select suitable upcoming tracks
4. add them to the Spotify queue
5. observe the user's reaction
6. improve subsequent recommendations

Never aggressively modify the user's listening experience. Respect Spotify's
actual API capabilities, limits, developer policies, and data-usage rules.

## Learning without LLMs

The recommendation engine must not depend on LLM inference:

- no LLM API calls
- no prompt-based decision-making
- no GPU requirement
- minimal computational overhead
- explainable recommendation decisions
- predictable, testable algorithms

Initial engine implementation: TypeScript and conventional algorithms. Machine
learning can be introduced later only if a demonstrated need exists.

The existing MCP/plugin's AI-assistant-facing curation surface is separate from
this engine. The engine may reuse Spotify integration/execution capabilities,
but its recommendation decisions must remain deterministic and LLM-independent.

## Infrastructure and technology

| Component | Preferred initial technology |
| --- | --- |
| Android observer | Kotlin |
| Event transport | HTTPS initially |
| Backend | Cloudflare Workers |
| Stateful session engine | Durable Objects |
| Persistent data | Durable Object SQLite / D1 |
| Spotify integration | Existing custom Spotify MCP |
| Recommendation engine | TypeScript |
| Analytics | custom listening-event history |

Durable Objects are attractive because they provide a persistent, coordinated
execution environment per listening session. Avoid introducing infrastructure
before it is necessary.

## Roadmap

### Phase 1 — Playback observation
Build the Android companion, receive Spotify broadcasts, validate event
accuracy and reliability, test background execution/device limits, and establish
a normalized event format.

### Phase 2 — Session analytics
Build event processing, record listening sessions, calculate skip/completion
rates, identify repeated artists/tracks/patterns, and add session-level
analytics.

### Phase 3 — Recommendation engine
Implement behavioral scoring, dynamic preference profiles, track similarity,
candidate ranking, and shadow-mode recommendations without changing playback.
Planned refinement: session-aware preference adaptation — see `future-work.md`.

### Phase 4 — Autonomous adaptation
Connect recommendations to Spotify, add suitable tracks to the queue, observe
reactions, update continuously, and add safeguards against repetitive or
unwanted recommendations.

### Phase 5 — Personal music intelligence
Add long-term preference modeling, contextual bandits/exploration, multiple
playback devices, quality improvements from accumulated behavior, and explore
independence from Spotify as a playback provider.

## Engineering principles

1. Event-driven architecture over unnecessary polling.
2. Algorithmic decisions over LLM inference.
3. Start with observable behavior, not assumptions about mood.
4. Separate observation, analysis, recommendation, and execution.
5. Keep recommendation decisions explainable.
6. Prioritize data quality before algorithm complexity.
7. Measure recommendation quality using actual listening behavior.
8. Avoid premature abstractions and unnecessary infrastructure.
9. Preserve user control over playback.
10. Respect Spotify's developer policies, API restrictions, and data-usage
    requirements.

## Current groundwork

- The local stdio MCP server, plugin, and private Cloudflare Worker provide
  Spotify authentication, reads, playlist mutations, playback control, and
  hosted ChatGPT integration. See `project-overview.md`.
- The Kotlin feasibility prototype at
  `experiments/spotify-session-observer/` receives Spotify playback broadcasts,
  logs timestamps, metadata, playback state, queue changes, and delivery
  latency, and exports each observation session as normalized NDJSON (contract
  v1, local file only). It is still an observation experiment: no upload, no
  analysis, no recommender.
- A local TypeScript analyzer at `experiments/session-analytics/` converts those
  captures into listening sessions and play segments (Phase 2 groundwork). It is
  read-only and has no infrastructure; it is not the recommendation engine.
- Not yet built: off-device event transport/upload, server-side session
  persistence and analytics, behavioral scoring, preference profiles, candidate
  generation/ranking, queue insertion, feedback measurement, and safeguards.
- Reuse the existing MCP/Worker for Spotify credentials and execution rather
  than duplicating OAuth or API plumbing. Do not couple engine decisions to the
  MCP's LLM-facing curation surface.
- The Android observer is local/experimental; the Windows installer and hosted
  Worker release workflows do not ship it.

## Open questions and risks

- Spotify broadcast reliability, field/unit drift, background delivery limits,
  and Android version differences.
- Defining a listening session and attributing skips/completions correctly.
- Spotify queue/playback constraints and current-track/queue visibility.
- Event privacy, credential storage, and retention.
- Offline/degraded behavior and avoiding duplicate or aggressive queue edits.
- Evaluating recommendation quality without disrupting the user.
- Deciding when (if ever) ML is justified beyond deterministic algorithms.

## Success

Starting Spotify without choosing a playlist, the system observes the session,
recognizes a preference shift, and gradually adapts the upcoming queue. It
learns that classic hard rock is being skipped while emotionally intense
alternative rock is being completed, and follows what is working now rather
than only historical taste.

We are not building another playlist generator. We are building a continuously
learning, autonomous personal music recommendation engine.
