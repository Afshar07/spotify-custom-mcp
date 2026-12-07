# Supabase listening analytics

These migrations version the private `listening_analytics` schema. The original
migration filenames match the already-deployed versions so a linked project
does not run them twice. They contain schema and functions only, not Spotify
data, Storage object paths, auth user IDs, or credentials.

## Reproduce or update a database

- On a fresh **local or disposable Supabase** project, apply
  `supabase/migrations/*.sql` in filename order. This expects Supabase's
  standard Postgres roles, Auth and Storage schemas. The migrations do **not**
  create buckets or copy any listening data.
- The existing hosted project has older owner-specific Storage policy
  migrations that aren't in this directory. Compare its migration ledger
  before any remote push. Do not repair those entries, replace the existing
  policies, or replay an already applied migration just to make a local CLI
  history match.
- Keep the raw archive and Observer files in private Storage. Never put
  archives, exported rows, owner IDs, or live test output in Git.

## Read history

Run [the example queries](listening-analytics-queries.sql) in the Supabase SQL
Editor as the project owner. `spotify_history` returns only finalized
Extended Streaming History sources; its dates are the UTC playback end
timestamps supplied by Spotify. `logical_session_history` shows reconstructed
Observer sessions, independently of the archive. Choose one analysis run and
one inactivity threshold for comparisons; don't add results across thresholds.
Supported playback, unassigned time within captures and excluded cross-capture
gaps are separate quantities.

Keep the `listening_analytics` schema off the Data API's exposed-schemas list.
The Android History RPC is the only supported mobile read surface. It requires a
signed-in Supabase user and an explicit, privately maintained entry in
`listening_analytics.history_readers`; applying the SQL does not enroll anyone.
Storage access alone does not grant History access. Never put an admin or
service-role key in the APK.

## Ingestion

`ingest_capture` first imports a verified source and its immutable normalized
observations. `publish_observer_run` stores a deterministic reconstruction and
links derived plays back to source capture IDs and event sequence numbers.
`start_archive`, `ingest_archive_chunk`, and `finish_archive` support
transactional batches with stable member record ordinals. Verify the input
archive and field coverage before finalizing it; incomplete archives are
hidden from the published history view. These functions are admin-only.
Storage sync does not automatically invoke them.
