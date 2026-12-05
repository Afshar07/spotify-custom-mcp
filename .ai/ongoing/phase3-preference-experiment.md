# Phase 3: Prospective recommendation experiment

History-only V2 is the next challenger, V1 remains baseline. Other features
remain experimental. Private data and all personal evaluation results stay
in Supabase, never Git. Offline comparisons measure observed exposure
separation, not acceptance. Do not tune against the held-out sessions.

## Milestone 1: compact historical preference persistence

Versioned portable profile, exact historical score parity, explicit cutoff,
immutable owner-scoped upload and readback verification. Reuse the existing
private streaming-history bucket and authenticated account. No new infrastructure.
Implementation in PREFERENCES-V2.md; live publication requires an authenticated
runtime. No owner paths, real profile bytes or digests in source control.

## Next milestones

- Consume a validated compact profile in the existing MCP integration. Keep
  all liked tracks eligible, avoid processing the archive in the hosted Worker,
  and preserve V1. Measure the actual Worker compute budget.
- Blinded V1 vs history-only V2 recommendations with private experiment
  identifiers and explicit fit/replay judgments; no automatic playback writes.
- Validate the repaired observer track attribution against real capture shapes
  before enabling recent evidence. The analysis layer now resolves identity from
  one broadcast, drops convergent mixed rapid-skip runs, and handles backward
  seeks and silence gaps. Residual limits: a mixed transition at session start,
  exact metadata matching, and the conservatively dropped transition interval.
  An observer-side explicit track-change marker is optional only if those limits
  prove material.

## Hosted experiment implementation

See [worker/recommendations.md](../../worker/recommendations.md). The hosted
library-read grant and explicit operator enablement expose a resumable full
library scan, frozen V1 control, history-only V2 challenger and blinded
feedback. No Spotify writes, other feature signals or new infrastructure.
Private trial and feedback objects are immutable.

Deployed live on 2026-12-05 as Worker version `5c2e08f4-f720-404f-b093-2fb3ea178d87`
after an isolated canary on the existing ChatGPT connector. Published V1 and
history-only V2 artifacts were hash-verified through the app-user auth;
authenticated MCP scanned all 3,524 Liked Songs, feedback retries were
idempotent, conflicts were rejected, and synthetic canary records stayed
separate from live records. Measured CPU remained far below the Standard
usage-model limits. Prospective listener judgments and the separate Observer
attribution repair remain open.
