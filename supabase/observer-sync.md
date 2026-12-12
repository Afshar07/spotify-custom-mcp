# Observer capture sync

## Supabase-hosted schedule (primary)

Use **one scheduler only**. Leave `OBSERVER_SYNC_ENABLED` unset on GitHub
when using the hosted job. The Edge Function uses the project's built-in
credentials and the same projection and transaction code as the CLI. The
database generates a fresh single-use ticket for each invocation, stores
only its hash, and expires it after 60 seconds. The function checks the
ticket itself instead of relying on the gateway's JWT check. Never expose
the private schema or grant mobile clients the scheduler function.

Apply the migrations in order. Set the Vault entry `observer_sync_url` to
`https://<project-ref>.supabase.co/functions/v1/observer-sync` privately.
No static scheduler token is required. Deploy `supabase/functions/observer-sync`
with gateway JWT verification disabled **only** for this ticket-protected
function. Bundle its repository-relative TypeScript dependencies when
deploying from a single-file client. Do not copy project secrets into source.

As the database owner, run `select listening_analytics.request_observer_sync()`
once. Use its request ID to check `status_code`, `timed_out` and `error_msg`
in `net._http_response`. Verify the latest 15-minute run's source count and
dashboard freshness, then enable the job:

```sql
select cron.schedule('observer-hourly-sync', '17 * * * *',
  'select listening_analytics.request_observer_sync()');
```

The schedule uses UTC. Cron success means the HTTP request was queued,
not that the import succeeded. To pause, run
`select cron.unschedule('observer-hourly-sync')`. Existing sessions remain
readable. After fixing a failure, trigger one manual request and recheck
before resuming. Keep the Edge Function and CLI projection versions aligned.

## Alternative: GitHub Actions

`experiments/session-analytics/src/observer-sync-cli.ts` is the owner-run,
scheduled bridge between the private `observer-captures` Storage bucket and the
`listening_analytics` schema. It lists a single owner's captures, projects them
with `observer-projection.ts`, and publishes the new work through the existing
`ingest_capture` and `publish_observer_run` admin functions. The
`.github/workflows/observer-sync.yml` workflow runs it hourly and on an explicit
manual opt-in, gated by the `OBSERVER_SYNC_ENABLED` repository variable. Nothing
here deploys or runs in the Android app.

## What it does

1. Lists `observer-captures` under the fixed owner UUID prefix using the Storage
   REST API and the project's **service-role key**.
2. Strictly validates each object name (`<utc>-<hex>-<sha256>.ndjson`), verifies
   the embedded digest against the downloaded bytes, and bounds every stream and
   the whole download set.
3. Projects the verified bytes deterministically, then reconciles against the
   database: captures already imported under the same Storage path are skipped,
   and runs whose `run_id` is already present are skipped. Only the latest
   `observer_snapshot` run per inactivity window is read back, so the read cost
   stays bounded as history accumulates.
4. Publishes new captures and runs in a single `psql` transaction under a fixed
   advisory lock. Inside that lock, before any insert, it asserts that every
   previously imported source hash is still present in the current full set, so
   a source deleted from Storage is rejected as a regression rather than
   silently dropped. JSON payloads are hex-encoded on stdin, never process
   arguments. Only aggregate counts (captures, events, runs, plays) are logged.

## Setup

### Repository variables and environment

- Set the repository **variable** `OBSERVER_SYNC_ENABLED` to `true` to allow the
  scheduled run (manual runs also require it). Leaving it unset or anything
  other than `true` disables the job entirely.
- In the `observer-sync` environment, restrict **deployment branches** to the
  default branch only. This makes the environment refuse any other branch or
  tag. Leave reviewers **unset or optional**: required reviewers would also
  block the automated hourly run, which has no human to approve it. The opt-in
  variable, the default-branch gate, and the environment's secrets are the
  intended controls instead.
- Provision these **protected-environment** secrets on the `observer-sync`
  environment (never in the app, never in a `.env` file).

| Secret | Purpose |
| --- | --- |
| `SUPABASE_PROJECT_REF` | The 20-char project reference (`.supabase.co` host). |
| `SUPABASE_SERVICE_KEY` | Storage list/read. Service-role only; never ship it. |
| `OBSERVER_OWNER_ID` | The fixed owner `auth.users.id` whose folder is synced. |
| `PGHOST` / `PGPORT` / `PGDATABASE` / `PGUSER` / `PGPASSWORD` | The private Postgres connection for the sync role. |
| `PG_SSL_ROOT_CERT` | The PEM CA used with `sslmode=verify-full` (written to a temp file by the job). |

`PGSSLMODE` is forced to `verify-full`; the workflow writes `PG_SSL_ROOT_CERT`
to a file and points `PGSSLROOTCERT` at it. Manual runs are an explicit
`confirm = true` opt-in on the default branch only.

`SUPABASE_SERVICE_KEY` is a **service-role** key: even though this job uses it
for Storage read only, it bypasses Storage RLS, can reach every bucket, and
over the Data API carries service-role database access. Treat it as highly
privileged — store it only in the protected environment, rotate it on exposure,
and never log it. Prefer a narrowly scoped Storage key if one is available.

### Database role (security invoker)

`ingest_capture` and `publish_observer_run` are `SECURITY INVOKER` functions
(`set search_path = ''`), and every `listening_analytics` table has row-level
security enabled with grants revoked from `public`, `anon`, `authenticated`,
and `service_role`. Merely granting `EXECUTE` is therefore **not enough**: the
sync must connect as a dedicated private role whose table access is granted via
row-level policies scoped to that role.

Create the role and grant only what the job needs. Provision the password
out-of-band — the Supabase dashboard, or an interactive `ALTER ROLE ... PASSWORD`
from a secret — never inline in a migration or shell history:

```sql
create role observer_sync login;
grant usage on schema listening_analytics to observer_sync;
-- The publish script creates temp tables; grant TEMP if it is not already
-- available to the role on this database.
grant temp on database postgres to observer_sync;

grant execute on function listening_analytics.ingest_capture(jsonb) to observer_sync;
grant execute on function listening_analytics.publish_observer_run(jsonb) to observer_sync;

grant select, insert on listening_analytics.source_files to observer_sync;
grant select, insert on listening_analytics.observer_sessions to observer_sync;
grant select, insert on listening_analytics.observer_events to observer_sync;
grant select, insert on listening_analytics.analysis_runs to observer_sync;
grant select, insert on listening_analytics.listening_sessions to observer_sync;
grant select, insert on listening_analytics.listening_session_captures to observer_sync;
grant select, insert on listening_analytics.plays to observer_sync;
grant select, insert on listening_analytics.reconstructed_play_events to observer_sync;
grant select, insert on listening_analytics.supported_play_intervals to observer_sync;
grant select, insert on listening_analytics.uncertain_playback_intervals to observer_sync;
```

Then add row-level policies for **only** these tables. `source_files` and
`plays` are shared with archive ingestion, so scope those to observer rows;
the reconstruction tables are observer-only:

```sql
-- Shared with archive ingestion: never expose archive rows to the sync role.
create policy observer_sync_sel_source_files on listening_analytics.source_files
  for select to observer_sync
  using (source_format = 'observer_ndjson' and bucket = 'observer-captures');
create policy observer_sync_ins_source_files on listening_analytics.source_files
  for insert to observer_sync
  with check (source_format = 'observer_ndjson' and bucket = 'observer-captures');

create policy observer_sync_sel_plays on listening_analytics.plays
  for select to observer_sync
  using (source_format = 'observer_ndjson');
create policy observer_sync_ins_plays on listening_analytics.plays
  for insert to observer_sync
  with check (source_format = 'observer_ndjson');

-- Observer-only reconstruction tables.
do $$
declare t text;
begin
  foreach t in array array[
    'observer_sessions', 'observer_events', 'analysis_runs', 'listening_sessions',
    'listening_session_captures', 'reconstructed_play_events',
    'supported_play_intervals', 'uncertain_playback_intervals'
  ] loop
    execute format('create policy observer_sync_sel on listening_analytics.%I for select to observer_sync using (true)', t);
    execute format('create policy observer_sync_ins on listening_analytics.%I for insert to observer_sync with check (true)', t);
  end loop;
end $$;
```

These policies are scoped `to observer_sync` only and leave the default-deny
for `public`, `anon`, `authenticated`, and `service_role` intact. They do not
weaken any public or mobile read path. If you want extra separation on
`analysis_runs`, add `using (analysis_scope = 'observer_snapshot')` to its
policies.

The Storage service key needs list/read on `observer-captures`. The observer's
own authenticated upload policies are separate and unchanged. The workflow is
`contents: read` only, `persist-credentials: false`, and gated to the default
branch.

## Recovery

- **Regression rejection**: if a run would drop a source hash a prior run used,
  the sync aborts (no partial writes) because the under-lock guard sees the
  missing `source_files` row. This usually means a capture was deleted from
  Storage. Restore the missing object or reconcile the source set, then re-run;
  the next run must again cover every previously imported hash.
- **Digest/path conflict**: if a digest was already imported under a different
  Storage path, the sync refuses to import it. Confirm the object in Storage is
  the intended source before retrying.
- **Partial failure**: publication is one transaction under `ON_ERROR_STOP`, so
  a failed run leaves the database unchanged. Retries are bounded and idempotent
  (`on conflict do nothing`), so re-running is safe.
- Manual trigger: set `OBSERVER_SYNC_ENABLED` to `true`, then run the workflow
  with `confirm = true` on the default branch.

## Smoke verification

Use the synthetic disposable procedure before trusting the schedule:

1. On a disposable, empty Supabase project, apply `supabase/migrations/*.sql`
   in filename order and provision the `observer_sync` role above.
2. Run `node experiments/session-analytics/scripts/dashboard-smoke.ts`, which
   prints a self-contained SQL script (no database or file access), and pipe it
   into the disposable project's SQL editor. It ingests one synthetic capture,
   publishes each reconstructed run twice to prove idempotency, and asserts the
   dashboard aggregates — including a regression-guard shape you can adapt to
   confirm a deleted source is rejected.
3. On the real project, run the workflow once via `workflow_dispatch` (with
   `confirm = true`) and check the run log shows only aggregate counts — no
   secrets, paths, or private rows.

## Bounded full-rebuild costs

Every sync re-lists, re-downloads, and re-projects **all** of the owner's
captures so the run set stays a superset of prior sources. Costs are bounded:

- Listing stops at 100 000 objects (100 per page).
- Each object is capped at 32 MiB and the whole download set at 512 MiB.
- Only the latest run per inactivity window is read back, so the read stays
  constant regardless of accumulated history.
- Projection and publication are deterministic and idempotent; already-present
  sources and runs are skipped rather than rewritten.

For very large histories, raise the total-download bound deliberately rather
than syncing partial folders: the regression check requires the full source set.

## No deployments

This is an owner-run data job. It does not deploy the Worker, the Android
installer, or any schema. Schema changes remain versioned migrations under
`supabase/migrations/`; apply them deliberately and re-grant the `observer_sync`
role and policies after each migration that touches these functions or tables.
