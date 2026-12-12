-- Run after all migrations in a disposable, empty database.
-- Verifies the corrected overview classification (deterministic first-positive
-- tie-break, zero-time rows as unknown, positive-time-only track count, empty
-- vs unavailable percentages) and the corrected forgotten-favorites
-- eligibility, ranking, and boundaries.
begin;

set local time zone 'UTC';

do $$
begin
  if exists (select 1 from listening_analytics.source_files) then
    raise exception 'Insights metrics fixture requires an empty database';
  end if;
end $$;

insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000001');
insert into listening_analytics.insights_readers(user_id)
  values ('00000000-0000-4000-8000-000000000001');

-- ---------------------------------------------------------------------------
-- Archive 1: overview classification (ties, zeros, invalid/null URIs) plus the
-- yearly share. T1's zero-time record is earliest but does not establish first;
-- T2's two tied positive records yield exactly one first; T3 is zero-only and
-- never heard; episode/null URIs are unknown. A 2025 T1 repeat is a previous
-- with no first, so 2025's first-duration share is 0.00 (not null).
-- ---------------------------------------------------------------------------
do $$
declare src bigint;
begin
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture-storage', 'overview-archive', repeat('a',64))
  returning source_id into src;
  insert into listening_analytics.archive_imports(source_id, expected_members)
  values (src, '{"listening.json":10}');
  insert into listening_analytics.plays
    (source_id, source_format, source_member, source_record_number, ended_at, listened_ms,
     duration_basis, content_type, spotify_uri, item_name, creator_name)
  select src, 'spotify_extended_history', 'listening.json', (row_number() over ())::integer,
    ended_at, listened_ms, 'spotify_reported', 'music', uri,
    case when uri is null then null else 'Track ' || uri end, 'Artist'
  from (values
    ('2024-01-01T00:00:00Z'::timestamptz, 0,      'spotify:track:T1'),
    ('2024-01-01T01:00:00Z', 60000,  'spotify:track:T1'),
    ('2024-01-01T02:00:00Z', 60000,  'spotify:track:T1'),
    ('2024-02-01T00:00:00Z', 30000,  'spotify:track:T2'),
    ('2024-02-01T00:00:00Z', 30000,  'spotify:track:T2'),
    ('2024-03-01T00:00:00Z', 0,      'spotify:track:T3'),
    ('2024-03-01T01:00:00Z', 0,      'spotify:track:T3'),
    ('2024-03-01T02:00:00Z', 120000, 'spotify:episode:E1'),
    ('2024-03-01T03:00:00Z', 60000,  null),
    ('2025-01-01T00:00:00Z', 60000,  'spotify:track:T1')
  ) v(ended_at, listened_ms, uri);
  perform listening_analytics.finish_archive(src);
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
do $$
declare
  o jsonb := public.observer_insights('overview');
  f jsonb := public.observer_insights('forgotten_favorites');
begin
  if o->>'metricVersion' is distinct from '2' then raise exception 'metricVersion: %', o; end if;
  if (o->>'musicRecords')::int is distinct from 10 then raise exception 'musicRecords: %', o; end if;
  if (o->>'positiveRecords')::int is distinct from 7 then raise exception 'positiveRecords: %', o; end if;
  if (o->>'zeroRecords')::int is distinct from 3 then raise exception 'zeroRecords: %', o; end if;
  if (o->>'listenedMs')::bigint is distinct from 420000 then raise exception 'listenedMs: %', o; end if;
  if (o->>'tracks')::int is distinct from 2 then raise exception 'tracks: %', o; end if;
  if (o->>'musicHours')::numeric is distinct from 0.1 then raise exception 'musicHours: %', o; end if;
  if (o->>'coverageStart')::timestamptz is distinct from '2024-01-01T00:00:00Z'::timestamptz
     then raise exception 'coverageStart: %', o; end if;
  if (o->>'archiveCutoff')::timestamptz is distinct from '2025-01-01T00:00:00Z'::timestamptz
     then raise exception 'archiveCutoff: %', o; end if;
  -- exactly one first among T2's two tied positive records
  if (o->'cohorts'->'first'->>'records')::int is distinct from 2 then raise exception 'first records: %', o; end if;
  if (o->'cohorts'->'previous'->>'records')::int is distinct from 3 then raise exception 'previous records: %', o; end if;
  if (o->'cohorts'->'unknown'->>'records')::int is distinct from 5 then raise exception 'unknown records: %', o; end if;
  -- real (non-null) percentage when records exist
  if (o->'cohorts'->'first'->>'recordPct')::numeric is distinct from 20.00 then raise exception 'recordPct: %', o; end if;
  -- yearly additions, ordered by year
  if jsonb_array_length(o->'years') is distinct from 2 then raise exception 'years count: %', o; end if;
  if (o->'years'->0->>'yr')::int is distinct from 2024 then raise exception 'year 0: %', o; end if;
  if (o->'years'->0->>'positive_records')::int is distinct from 6 then raise exception 'year positive: %', o; end if;
  if (o->'years'->0->>'listened_ms')::bigint is distinct from 360000 then raise exception 'year ms: %', o; end if;
  if (o->'years'->0->>'first_duration_pct')::numeric is distinct from 25.00 then raise exception 'year first pct: %', o; end if;
  -- 2025 has a positive repeat (previous) but no first: share is 0%, not null
  if (o->'years'->1->>'yr')::int is distinct from 2025 then raise exception 'year 1: %', o; end if;
  if (o->'years'->1->>'first_records')::int is distinct from 0 then raise exception 'year1 first: %', o; end if;
  if (o->'years'->1->>'positive_records')::int is distinct from 1 then raise exception 'year1 positive: %', o; end if;
  if (o->'years'->1->>'listened_ms')::bigint is distinct from 60000 then raise exception 'year1 ms: %', o; end if;
  if (o->'years'->1->>'first_duration_pct')::numeric is distinct from 0.00 then raise exception 'year1 first pct: %', o; end if;
  -- no track in archive 1 reaches five sustained records
  if jsonb_array_length(f->'tracks') is distinct from 0 then raise exception 'favorites should be empty: %', f; end if;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Archive 2: forgotten-favorites eligibility, ranking, and boundaries.
-- Cutoff is set by track R (2024-12-31). Expected order among eligible tracks:
-- ZZ (latest sustained), then AA (3 weeks), CC (5 days), BB/FF (3 days, URI),
-- DD (lower fraction), X5 (oldest sustained; its recent zero does not reset
-- dormancy). X1..X4 fail record/week/day/dormancy boundaries and are absent.
-- ---------------------------------------------------------------------------
do $$
declare src bigint;
begin
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture-storage', 'favorites-archive', repeat('b',64))
  returning source_id into src;
  insert into listening_analytics.archive_imports(source_id, expected_members)
  values (src, '{"listening.json":57}');
  insert into listening_analytics.plays
    (source_id, source_format, source_member, source_record_number, ended_at, listened_ms,
     duration_basis, content_type, spotify_uri, item_name, creator_name)
  select src, 'spotify_extended_history', 'listening.json', (row_number() over ())::integer,
    ended_at, listened_ms, 'spotify_reported', 'music', uri, 'Track ' || uri, 'Artist'
  from (values
    ('spotify:track:R',  '2024-12-31T00:00:00Z'::timestamptz, 30000),
    -- ZZ: last sustained 2024-02-01T12:00
    ('spotify:track:ZZ', '2024-01-27T00:00:00Z', 30000),
    ('spotify:track:ZZ', '2024-01-28T00:00:00Z', 30000),
    ('spotify:track:ZZ', '2024-01-29T00:00:00Z', 30000),
    ('spotify:track:ZZ', '2024-02-01T00:00:00Z', 30000),
    ('spotify:track:ZZ', '2024-02-01T12:00:00Z', 30000),
    -- AA: last sustained 2024-01-15, 3 weeks, 5 days
    ('spotify:track:AA', '2024-01-01T00:00:00Z', 30000),
    ('spotify:track:AA', '2024-01-02T00:00:00Z', 30000),
    ('spotify:track:AA', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:AA', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:AA', '2024-01-15T00:00:00Z', 30000),
    -- CC: last sustained 2024-01-15, 2 weeks, 5 days
    ('spotify:track:CC', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:CC', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:CC', '2024-01-10T00:00:00Z', 30000),
    ('spotify:track:CC', '2024-01-11T00:00:00Z', 30000),
    ('spotify:track:CC', '2024-01-15T00:00:00Z', 30000),
    -- BB: last sustained 2024-01-15, 2 weeks, 3 days
    ('spotify:track:BB', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:BB', '2024-01-08T12:00:00Z', 30000),
    ('spotify:track:BB', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:BB', '2024-01-09T12:00:00Z', 30000),
    ('spotify:track:BB', '2024-01-15T00:00:00Z', 30000),
    -- FF: identical to BB, URI tie-break
    ('spotify:track:FF', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:FF', '2024-01-08T12:00:00Z', 30000),
    ('spotify:track:FF', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:FF', '2024-01-09T12:00:00Z', 30000),
    ('spotify:track:FF', '2024-01-15T00:00:00Z', 30000),
    -- DD: 2 weeks, 3 days, 5 sustained + 1 non-sustained (lower fraction)
    ('spotify:track:DD', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:DD', '2024-01-08T12:00:00Z', 30000),
    ('spotify:track:DD', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:DD', '2024-01-09T12:00:00Z', 30000),
    ('spotify:track:DD', '2024-01-15T00:00:00Z', 30000),
    ('spotify:track:DD', '2024-01-16T00:00:00Z', 10000),
    -- X5: qualifies; recent zero-time record does not reset dormancy
    ('spotify:track:X5', '2024-01-01T00:00:00Z', 30000),
    ('spotify:track:X5', '2024-01-02T00:00:00Z', 30000),
    ('spotify:track:X5', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:X5', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:X5', '2024-01-10T00:00:00Z', 30000),
    ('spotify:track:X5', '2024-12-25T00:00:00Z', 0),
    -- X1: only four sustained records (record boundary)
    ('spotify:track:X1', '2024-01-01T00:00:00Z', 30000),
    ('spotify:track:X1', '2024-01-02T00:00:00Z', 30000),
    ('spotify:track:X1', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:X1', '2024-01-09T00:00:00Z', 30000),
    -- X2: five sustained but one UTC week (week boundary)
    ('spotify:track:X2', '2024-01-01T00:00:00Z', 30000),
    ('spotify:track:X2', '2024-01-02T00:00:00Z', 30000),
    ('spotify:track:X2', '2024-01-03T00:00:00Z', 30000),
    ('spotify:track:X2', '2024-01-04T00:00:00Z', 30000),
    ('spotify:track:X2', '2024-01-05T00:00:00Z', 30000),
    -- X3: five sustained but two UTC days (day boundary)
    ('spotify:track:X3', '2024-01-01T00:00:00Z', 30000),
    ('spotify:track:X3', '2024-01-01T12:00:00Z', 30000),
    ('spotify:track:X3', '2024-01-01T18:00:00Z', 30000),
    ('spotify:track:X3', '2024-01-02T00:00:00Z', 30000),
    ('spotify:track:X3', '2024-01-02T12:00:00Z', 30000),
    -- X4: qualifies on records/weeks/days but has a recent positive listen
    ('spotify:track:X4', '2024-01-01T00:00:00Z', 30000),
    ('spotify:track:X4', '2024-01-02T00:00:00Z', 30000),
    ('spotify:track:X4', '2024-01-08T00:00:00Z', 30000),
    ('spotify:track:X4', '2024-01-09T00:00:00Z', 30000),
    ('spotify:track:X4', '2024-12-20T00:00:00Z', 30000)
  ) v(uri, ended_at, listened_ms);
  perform listening_analytics.finish_archive(src);
end $$;

set local role authenticated;
do $$
declare
  o jsonb := public.observer_insights('overview');
  f jsonb := public.observer_insights('forgotten_favorites');
  uris jsonb;
begin
  -- snapshot switched to the favorites archive
  if (o->>'archiveCutoff')::timestamptz is distinct from '2024-12-31T00:00:00Z'::timestamptz
     then raise exception 'overview did not switch archive: %', o; end if;
  if (o->>'musicRecords')::int is distinct from 57 then raise exception 'musicRecords: %', o; end if;

  uris := coalesce((
    select jsonb_agg(t->>'uri' order by ord)
    from jsonb_array_elements(f->'tracks') with ordinality e(t, ord)
  ), '[]'::jsonb);
  if uris is distinct from '[
    "spotify:track:ZZ","spotify:track:AA","spotify:track:CC","spotify:track:BB",
    "spotify:track:FF","spotify:track:DD","spotify:track:X5"
  ]'::jsonb then raise exception 'unexpected favorites order: %', uris; end if;

  if ((select e.t->>'sustainedWeeks' from jsonb_array_elements(f->'tracks') e(t)
        where e.t->>'uri' = 'spotify:track:AA')::int) is distinct from 3
     then raise exception 'AA weeks: %', f; end if;
  if ((select e.t->>'sustainedWeeks' from jsonb_array_elements(f->'tracks') e(t)
        where e.t->>'uri' = 'spotify:track:ZZ')::int) is distinct from 2
     then raise exception 'ZZ weeks: %', f; end if;
  if ((select e.t->>'sustainedDays' from jsonb_array_elements(f->'tracks') e(t)
        where e.t->>'uri' = 'spotify:track:ZZ')::int) is distinct from 4
     then raise exception 'ZZ days: %', f; end if;
  if ((select e.t->>'positiveRecords' from jsonb_array_elements(f->'tracks') e(t)
        where e.t->>'uri' = 'spotify:track:DD')::int) is distinct from 6
     then raise exception 'DD positiveRecords: %', f; end if;
  -- X5's recent zero did not reset dormancy: 356 days from its last positive (01-10)
  if ((select e.t->>'dormantDays' from jsonb_array_elements(f->'tracks') e(t)
        where e.t->>'uri' = 'spotify:track:X5')::int) is distinct from 356
     then raise exception 'X5 dormantDays: %', f; end if;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Archive 3: a finalized archive with no music records. Overview must be a
-- ready empty summary (real zero counts, unavailable/absent percentages),
-- and favorites must be empty.
-- ---------------------------------------------------------------------------
do $$
declare src bigint;
begin
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture-storage', 'empty-music-archive', repeat('c',64))
  returning source_id into src;
  insert into listening_analytics.archive_imports(source_id, expected_members)
  values (src, '{"listening.json":1}');
  insert into listening_analytics.plays
    (source_id, source_format, source_member, source_record_number, ended_at, listened_ms,
     duration_basis, content_type, spotify_uri, collection_name)
  values (src, 'spotify_extended_history', 'listening.json', 1,
    '2025-01-01T00:00:00Z', 120000, 'spotify_reported', 'podcast', 'spotify:episode:X', 'Show');
  perform listening_analytics.finish_archive(src);
end $$;

set local role authenticated;
do $$
declare
  o jsonb := public.observer_insights('overview');
  f jsonb := public.observer_insights('forgotten_favorites');
begin
  if o->>'metricVersion' is distinct from '2' then raise exception 'metricVersion: %', o; end if;
  if (o->>'musicRecords')::int is distinct from 0 then raise exception 'musicRecords: %', o; end if;
  if (o->>'positiveRecords')::int is distinct from 0 then raise exception 'positiveRecords: %', o; end if;
  if (o->>'zeroRecords')::int is distinct from 0 then raise exception 'zeroRecords: %', o; end if;
  if (o->>'listenedMs')::bigint is distinct from 0 then raise exception 'listenedMs: %', o; end if;
  if (o->>'tracks')::int is distinct from 0 then raise exception 'tracks: %', o; end if;
  if o->>'coverageStart' is not null then raise exception 'coverageStart should be null: %', o; end if;
  if o->>'archiveCutoff' is not null then raise exception 'archiveCutoff should be null: %', o; end if;
  -- empty/unavailable percentages: cohorts is an empty object, years empty
  if o->'cohorts' is distinct from '{}'::jsonb then raise exception 'cohorts should be empty: %', o; end if;
  if o->'years' is distinct from '[]'::jsonb then raise exception 'years should be empty: %', o; end if;
  if jsonb_array_length(f->'tracks') is distinct from 0 then raise exception 'favorites should be empty: %', f; end if;
end $$;
reset role;

rollback;
