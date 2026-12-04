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
- Correct conflicting observer track attribution before enabling recent evidence.
