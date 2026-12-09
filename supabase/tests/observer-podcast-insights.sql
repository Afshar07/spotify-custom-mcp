-- Run after all migrations in a disposable, empty database.
begin;

set local time zone 'America/Los_Angeles';

do $$
begin
  if exists (select 1 from listening_analytics.source_files) then
    raise exception 'Podcast Insights fixture requires an empty database';
  end if;
end $$;

insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002');
insert into listening_analytics.insights_readers(user_id)
  values ('00000000-0000-4000-8000-000000000001');
-- History membership alone must not grant access to podcast insights.
insert into listening_analytics.history_readers(user_id)
  values ('00000000-0000-4000-8000-000000000002');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
do $$
begin
  if public.observer_insights('podcasts') is distinct from '{"mode":"podcasts","ready":false}'::jsonb then
    raise exception 'Expected not-ready payload before an archive is published';
  end if;
end $$;
reset role;

do $$
declare src bigint; pending bigint;
begin
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture-storage', 'synthetic-archive', repeat('a',64))
  returning source_id into src;
  insert into listening_analytics.archive_imports(source_id, expected_members)
  values (src, '{"listening.json":9}');
  insert into listening_analytics.plays
    (source_id, source_format, source_member, source_record_number, ended_at, listened_ms,
     duration_basis, content_type, spotify_uri, collection_name)
  select src, 'spotify_extended_history', 'listening.json', n, ended_at, listened_ms,
    'spotify_reported', kind, uri, collection
  from (values
    (1, '2025-12-31T23:59:00Z'::timestamptz, 120000, 'podcast', 'spotify:episode:A', '  Orbit Show  '),
    (2, '2026-01-01T00:00:00Z', 180000, 'podcast', 'spotify:episode:A', 'Orbit Show'),
    (3, '2026-01-01T10:00:00Z', 360000, 'podcast', 'spotify:episode:B', 'Noise Show'),
    (4, '2026-01-02T00:00:00Z', 72000, 'podcast', 'spotify:track:InvalidIdentity', ' '),
    (5, '2026-01-02T00:01:00Z', 0, 'podcast', null, null),
    (6, '2027-10-01T00:00:00Z', 999999, 'music', 'spotify:track:Fixture', 'Fixture Album'),
    (7, '2027-10-01T01:00:00Z', 999999, 'unknown', null, 'Unknown content'),
    (8, '2026-01-02T00:05:00Z', 120000, 'podcast', 'spotify:episode:C', 'Alpha Show'),
    (9, '2026-01-02T00:10:00Z', 120000, 'podcast', 'spotify:episode:D', 'Beta Show')
  ) v(n, ended_at, listened_ms, kind, uri, collection);
  perform listening_analytics.finish_archive(src);

  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture-storage', 'synthetic-pending', repeat('b',64))
  returning source_id into pending;
  insert into listening_analytics.archive_imports(source_id, expected_members)
  values (pending, '{"listening.json":1}');
  insert into listening_analytics.plays
    (source_id, source_format, source_member, source_record_number, ended_at, listened_ms,
     duration_basis, content_type, spotify_uri, collection_name)
  values (pending, 'spotify_extended_history', 'listening.json', 1, '2028-07-01T00:00:00Z',
    9000000, 'spotify_reported', 'music', 'spotify:track:Pending', 'Should not change the active snapshot');
  -- Explicit repeat refresh exercises the existing ON CONFLICT path.
  perform listening_analytics.refresh_observer_insights();
end $$;

set local role authenticated;
do $$
declare
  p jsonb := public.observer_insights('podcasts');
  m jsonb := public.observer_insights('overview');
  f jsonb := public.observer_insights('forgotten_favorites');
begin
  if (p - 'computedAt' - 'archiveCutoff') is distinct from '{
    "mode":"podcasts","ready":true,"podcastRecords":7,"listenedMs":972000,"episodes":4,"shows":4,
    "years":[
      {"year":2025,"records":1,"listenedMs":120000,"episodes":1},
      {"year":2026,"records":6,"listenedMs":852000,"episodes":4}
    ],
    "topShows":[
      {"show":"Noise Show","records":1,"listenedMs":360000,"episodes":1},
      {"show":"Orbit Show","records":2,"listenedMs":300000,"episodes":1},
      {"show":"Alpha Show","records":1,"listenedMs":120000,"episodes":1},
      {"show":"Beta Show","records":1,"listenedMs":120000,"episodes":1}
    ]
  }'::jsonb then raise exception 'Unexpected podcast aggregates: %', p; end if;
  if (p->>'archiveCutoff')::timestamptz is distinct from '2026-01-02T00:10:00Z'::timestamptz
     or (m->>'archiveCutoff')::timestamptz is distinct from '2027-10-01T00:00:00Z'::timestamptz
     or m->>'musicRecords' is distinct from '1' or f->>'ready' is distinct from 'true'
     or p->>'computedAt' is null or p->'computedAt' is distinct from m->'computedAt'
     or p->'computedAt' is distinct from f->'computedAt'
  then raise exception 'Unexpected podcast cutoffs, snapshot generation or legacy data'; end if;

  begin
    perform public.observer_insights('invalid');
    raise exception 'Unknown mode should fail';
  exception when sqlstate '22023' then null;
  end;

  begin
    perform 1 from listening_analytics.insights_snapshot;
    raise exception 'Direct authenticated snapshot read should fail';
  exception when insufficient_privilege then null;
  end;

  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
  begin
    perform public.observer_insights('podcasts');
    raise exception 'History-only user should not see podcast insights';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

set local role anon;
do $$
begin
  begin
    perform public.observer_insights('podcasts');
    raise exception 'Anonymous caller should not see podcast insights';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

select listening_analytics.finish_archive(source_id)
from listening_analytics.source_files
where object_path = 'synthetic-pending';

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
do $$
declare p jsonb := public.observer_insights('podcasts');
begin
  if p - 'computedAt' is distinct from '{
    "mode":"podcasts","ready":true,"archiveCutoff":null,
    "podcastRecords":0,"listenedMs":0,"episodes":0,"shows":0,"years":[],"topShows":[]
  }'::jsonb then raise exception 'Expected a ready empty snapshot for latest archive'; end if;
end $$;

rollback;
