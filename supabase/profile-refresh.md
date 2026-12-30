# Automatic V3 taste profile refresh

The existing hourly Supabase Observer import continues unchanged. A GitHub-hosted
job checks the latest complete 15-minute reconstruction and finalized archive once
daily (02:32 UTC). If the source IDs match the current profile, it stops without
installing dependencies or reading listening records.

When the data changes, the trusted main-branch workflow obtains a short-lived
GitHub OIDC token for the dedicated profile-refresh Edge Function. It paginates
only the normalized archive and Observer play fields required by V3; responses
are bounded and gzip-compressed. No raw ZIP, device/IP information, capture
files, credentials, or profile artifacts are uploaded to GitHub. Logs contain
only aggregate coverage, timestamps, size and safe failure stages.

The job uses the existing deterministic V3 builder, checks complete archive
coverage and Observer coverage, validates the compact round trip, smoke-tests
music and podcast ranking, and refuses profiles larger than 2 MiB. The Edge
Function validates the current source IDs and cutoff before writing a
content-addressed immutable profile to the existing private Storage bucket.
Only after readback matches does it update the private current manifest. Any
failure leaves the previous pointer intact. No Worker deployment per refresh,
no Worker cron, no AI/LLM calls, and no new Cloudflare products.

## Provisioning

- Reuse the repository's existing `OBSERVER_PROJECT_REF` Actions variable
  (already used by Android release builds). No long-lived Supabase key or
  database password is provided to Actions.
- Deploy `recommendation-profile-refresh` with `verify_jwt=false` **only**
  because it verifies GitHub's signed RS256 OIDC tokens itself, including issuer,
  audience, immutable repository/owner IDs, exact workflow and main branch,
  GitHub-hosted runner and allowed event. Other workflows, branches, forks,
  unsigned tokens and anonymous requests are denied before data access.
- The storage prefix policy reserves the automatic manifest and objects for
  server-side publication; normal owner archive/Observer uploads and reads
  remain unchanged.
- Set `RECOMMENDATION_V3_AUTO_REFRESH=true` on the existing live Worker only
  after the first validated publication. Keep the existing
  `RECOMMENDATION_V3_PROFILE_SHA256` unchanged as the rollback/fallback.
  Canaries remain pinned. Each warm instance checks the small pointer no more
  than once per six hours (hourly on failure), verifies the digest and parses
  a profile only when changed. No request-time rebuild.
- To disable adaptation, remove the opt-in Worker variable and disable the
  GitHub schedule; the original pin and source storage remain intact.

The first publication is triggered by the change to this workflow on main;
subsequent updates are daily and only if a new completed source snapshot exists.
A profile update is not evidence that recommendation quality improved; evaluate
future unseen sessions separately. The 2 MiB bound deliberately stops
publication rather than truncating evidence. Review the compact representation
if the profile reaches that bound.

## Recording identity

The private `listening_analytics.recording_metadata` table stores verified
Spotify track URI, ISRC and catalog duration only. Do not infer or insert
ISRCs from titles. The source fingerprint includes a versioned digest of this
table; identity corrections trigger a rebuild even without new captures.
The OIDC-restricted runner reads the metadata once and builds recording-level
profiles from unchanged source events. Same ISRC joins recordings; metadata-only
fallback requires an exact normalized artist/title (including version labels)
and compatible duration evidence. Archive estimates require repeated consistent
completed plays. Contradictory ISRCs or duration evidence are not merged.
The compact profile carries aliases and verified codes, and ranking resolves
release aliases without replacing the playable Spotify URI. Deep Cuts excludes
recordings with more than two accepted listens. Old compact files remain readable.
The aggregate counts/coverage and existing atomic profile publication checks
still apply. Metadata-only matches remain inferred, not verified.

A separate private `recording_metadata_backfill` queue tracks high-priority
duplicate catalog URIs pending exact verification. Only the owner-authorized
Spotify metadata lookup may confirm a code, and a relinked result cannot
verify the original URI. Triage explicit unavailability separately; leave
transient failures pending. Each successful metadata update triggers the next
scheduled profile rebuild via the identity digest, without changing the raw archive.
