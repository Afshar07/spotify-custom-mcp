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

## Owner-only insights API

The Android Observer's **Listening insights** screen uses
`public.observer_insights(p_mode)`. It is separate from History: the function
requires an explicit `listening_analytics.insights_readers` entry for the
signed-in user and returns `42501` otherwise. History access does not grant
insights, and the function is the only supported read path.

- `overview` returns archive cutoff, track and play counts, the first-observed
  vs. previously observed shares for records, sustained plays and reported
  time, and a yearly new-to-you share. Only aggregates are returned.
- `forgotten_favorites` returns up to 25 private track rows with sustained days,
  sustained minutes, last record time and dormant days at the cutoff.
- `podcasts` returns aggregate `podcastRecords`, `listenedMs`, distinct
  episode URIs and recorded show labels, yearly listening (UTC by playback
  end timestamp), and the top 10 shows by reported listening time. Its
  `archiveCutoff` is the latest **podcast** record in the selected archive, not
  the music cutoff. All podcast records contribute to totals; missing or
  malformed episode URIs do not count as distinct episodes, and missing show
  labels are omitted from show counts and rankings. Show names are grouped by
  their trimmed export label, so renames can appear separately. Plays are
  archive records, not episodes completed, and repeated listening contributes
  time without creating a new distinct episode. Observer captures are excluded.
- Responses come from `listening_analytics.insights_snapshot`, a private
  precomputed payload for the latest finalized archive. `finish_archive`
  refreshes it automatically; run
  `select listening_analytics.refresh_observer_insights()` only when repairing
  or rebuilding a snapshot manually. The RPC returns `ready: false` when no
  snapshot matches the latest archive. All modes share `computedAt`; a
  finalized archive with no podcast records returns a ready empty summary.
  For a disposable database, run
  [the podcast fixture](tests/observer-podcast-insights.sql) after applying all
  migrations to verify owner gating, snapshot refresh, and separation by media.
- Provision access privately, never from the APK:

```sql
insert into listening_analytics.insights_readers(user_id)
values ('<auth.users.id>'::uuid);
```

Keep `listening_analytics` off the Data API's exposed-schemas list. Do not add
an administrative or service-role key to the Android app.

For a first archive behavior pass, run
[archive-behavior-analytics.sql](archive-behavior-analytics.sql) in the SQL
Editor as the project owner. It checks coverage and skip-flag consistency,
then compares first-observed and previously observed **track URIs** using
playback records, sustained records (at least 30 seconds), and Spotify-reported
listening time. A blank year is the all-archive total; boundary years may be
partial. First observed means first in the selected export, not first ever.
The queries exclude Observer data and use only the latest finalized archive to
avoid pooling overlapping exports. Keep live results out of Git.

For skip-and-return behavior, run [archive-skip-return.sql](archive-skip-return.sql).
It compares forward actions after more than zero but less than 30 reported
seconds with `trackdone` records, stratified by prior records for the same
track URI. The 1-, 7-, and 30-day windows are cumulative; each anchor must
have 30 days of observational runway before the archive's music cutoff.
The next strictly later timestamp is the return; if tied, any record at
that timestamp with at least 30 reported seconds counts as sustained.
The sustained percentage is among 30-day returns, not all anchors. Repeated
records for the same track can contribute multiple anchors, and prior counts
only look back to the start of the export. This is descriptive, not evidence
that a forward action caused a return or meant dislike.

Run [archive-skip-return-within-track.sql](archive-skip-return-within-track.sql)
to compare the same track URI in the same UTC quarter. It averages qualifying
quarters within each track, then weights tracks equally. Both 30-day outcomes
use all eligible anchors as the denominator, including the outcome where the
first return has a record of at least 30 reported seconds. Negative gaps mean
lower rates after brief forwards. The two rows require at least one or three
anchors of each kind per track-quarter; they describe matched tracks only.
This controls track identity and roughly aligns calendar time, not shuffle,
listening context, or changes in exposure within a quarter.

For a private rediscovery shortlist, run
[archive-forgotten-favorites.sql](archive-forgotten-favorites.sql). It returns
up to 25 track URIs with at least five sustained records across at least
three UTC days, and no recorded exposure in the last 180 days of the
selected archive. It ranks by sustained days, then sustained listening
minutes. This is a shortlist of historical favorites to revisit, not proof
that a track went unplayed after the archive cutoff. It does not update
Spotify, use Observer data, or merge different releases. Keep the track
list private and out of Git.

Keep the `listening_analytics` schema off the Data API's exposed-schemas list.
The Android History RPC is the only supported mobile read surface. It requires a
signed-in Supabase user and an explicit, privately maintained entry in
`listening_analytics.history_readers`; applying the SQL does not enroll anyone.
Storage access alone does not grant History access. Never put an admin or
service-role key in the APK.

Observer session rows can include an optional `featured_uri`, `featured_title`
and `featured_subtitle`. The preview selects the session's longest reconstructed
play with a valid Spotify track or episode URI, breaking ties by latest start
time and play ID. It uses existing metadata from the play, linked observations,
or finalized archive. It does not change listen-time totals, pagination, or
session reconstruction. Archive and detail rows retain their existing fields.
Run [the session artwork fixture](tests/observer-session-card-artwork.sql) in
a disposable, empty database after applying migrations.

## Ingestion

`ingest_capture` first imports a verified source and its immutable normalized
observations. `publish_observer_run` stores a deterministic reconstruction and
links derived plays back to source capture IDs and event sequence numbers.
`start_archive`, `ingest_archive_chunk`, and `finish_archive` support
transactional batches with stable member record ordinals. Verify the input
archive and field coverage before finalizing it; incomplete archives are
hidden from the published history view. These functions are admin-only.
Storage sync does not automatically invoke them.
