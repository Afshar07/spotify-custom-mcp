-- Run after all migrations in a disposable, empty database.
begin;
set local time zone 'UTC';

do $$
begin
  if exists (select 1 from listening_analytics.source_files) then
    raise exception 'Observer dashboard fixture requires an empty database';
  end if;
end $$;

insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002');
insert into listening_analytics.insights_readers(user_id)
  values ('00000000-0000-4000-8000-000000000001');
-- History membership alone must not grant dashboard access.
insert into listening_analytics.history_readers(user_id)
  values ('00000000-0000-4000-8000-000000000002');

-- Gating and validation before any data exists.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
begin
  begin
    perform public.observer_dashboard(30);
    raise exception 'History-only user should not see the dashboard';
  exception when insufficient_privilege then null;
  end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
do $$
begin
  begin
    perform public.observer_dashboard(5);
    raise exception 'Invalid window should fail';
  exception when sqlstate '22023' then null;
  end;
end $$;
reset role;

set local role anon;
do $$
begin
  begin
    perform public.observer_dashboard(30);
    raise exception 'Anonymous caller should not see the dashboard';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Synthetic data, all timed relative to now() so the UTC window is deterministic
-- (subtracting whole days preserves the time-of-day and therefore the UTC date).
-- ---------------------------------------------------------------------------
do $$
declare
  arch_old bigint;
  arch_new bigint;
  cap_src bigint;
  idle_src bigint;
begin
  -- Two finalized archives; the newer one must be selected for cutoffs/reporting.
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture', 'archive-old', repeat('a', 64))
  returning source_id into arch_old;
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('spotify_extended_history', 'fixture', 'archive-new', repeat('b', 64))
  returning source_id into arch_new;

  insert into listening_analytics.archive_imports(source_id, expected_members, completed_at)
  values (arch_old, '{"history.json":1}', now() - interval '20 days'),
         (arch_new, '{"history.json":4}', now() - interval '1 day');

  insert into listening_analytics.plays
    (source_id, source_format, source_member, source_record_number, ended_at, listened_ms,
     duration_basis, content_type, spotify_uri, item_name, creator_name)
  values
    -- Older archive: must be ignored despite its huge reported time.
    (arch_old, 'spotify_extended_history', 'history.json', 1, now() - interval '12 days', 999999,
     'spotify_reported', 'music', 'spotify:track:IgnoredOld', 'Ignored Old', 'Old Artist'),
    -- Selected archive: music cutoff = now()-5d, podcast cutoff = now()-3d.
    (arch_new, 'spotify_extended_history', 'history.json', 1, now() - interval '10 days', 100000,
     'spotify_reported', 'music', 'spotify:track:ReportedMusic', 'Reported Track', 'Reported Artist'),
    (arch_new, 'spotify_extended_history', 'history.json', 2, now() - interval '5 days', 200000,
     'spotify_reported', 'music', 'spotify:track:ReportedMusic', 'Reported Track', 'Reported Artist'),
    (arch_new, 'spotify_extended_history', 'history.json', 3, now() - interval '3 days', 50000,
     'spotify_reported', 'podcast', 'spotify:episode:ReportedPod', 'Reported Pod', 'Reported Show');

  -- Playing capture source + session, plus a non-playing capture source + session
  -- that is part of the run's source hashes but never joins a listening session.
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('observer_ndjson', 'fixture', 'capture', repeat('c', 64))
  returning source_id into cap_src;
  insert into listening_analytics.source_files(source_format, bucket, object_path, sha256)
  values ('observer_ndjson', 'fixture', 'capture-idle', repeat('d', 64))
  returning source_id into idle_src;
  insert into listening_analytics.observer_sessions(session_id, source_id, contract_version, started_at)
  values ('cap-dashboard', cap_src, 1, now() - interval '2 days'),
         ('cap-idle', idle_src, 1, now() - interval '2 days');

  -- One latest 15-minute run, plus an older 15-minute run and a newer 30-minute run
  -- that must both be ignored. The selected run's source_hashes span both captures.
  insert into listening_analytics.analysis_runs(run_id, algorithm_version, analysis_scope, inactivity_minutes, source_hashes, completed_at)
  values
    (repeat('1', 64), 'fixture', 'observer_snapshot', 15, array[repeat('c', 64), repeat('d', 64)], now() - interval '1 day'),
    (repeat('2', 64), 'fixture', 'observer_snapshot', 15, array[repeat('c', 64)], now() - interval '20 days'),
    (repeat('3', 64), 'fixture', 'observer_snapshot', 30, array[repeat('c', 64)], now());

  insert into listening_analytics.listening_sessions(run_id, listening_session_id, started_at, last_active_at, timezone_id)
  values (repeat('1', 64), repeat('4', 64), now() - interval '2 days', now() - interval '1 day', 'UTC');
  insert into listening_analytics.listening_session_captures(run_id, listening_session_id, capture_id)
  values (repeat('1', 64), repeat('4', 64), 'cap-dashboard');
end $$;

-- Non-playing capture: only contributes to observedThrough via the run's source hashes.
insert into listening_analytics.observer_events
  (session_id, seq, source_line, event_type, received_at, posted_at, spotify_uri, item_name, creator_name)
values
  ('cap-idle', 1, 2, 'idle', now() - interval '5 hours', null, null, null, null),
  ('cap-idle', 2, 3, 'idle', now() - interval '3 days',  null, null, null, null);

-- Observer broadcast evidence. posted_at drives the wall clock; posted_at NULL
-- on both endpoints (seqs 30-31) must drop the interval rather than fall back to
-- received_at. The latest receipt across the run comes from cap-idle, not a
-- playing session.
insert into listening_analytics.observer_events
  (session_id, seq, source_line, event_type, received_at, posted_at, spotify_uri, item_name, creator_name)
values
  ('cap-dashboard', 1,  2,  'play', now() - interval '2 days', now() - interval '2 days',            'spotify:track:EstMusic',    'Est Music Track', 'Est Music Artist'),
  ('cap-dashboard', 2,  3,  'play', now() - interval '2 days', now() - interval '2 days' + interval '1 minute',  'spotify:track:EstMusic',    'Est Music Track', 'Est Music Artist'),
  ('cap-dashboard', 3,  4,  'play', now() - interval '2 days', now() - interval '6 days',            'spotify:track:BeforeCutoff', null, null),
  ('cap-dashboard', 4,  5,  'play', now() - interval '2 days', now() - interval '6 days' + interval '1 minute', 'spotify:track:BeforeCutoff', null, null),
  ('cap-dashboard', 5,  6,  'play', now() - interval '2 days', now() - interval '1 day',             'spotify:track:OverlapA',     null, null),
  ('cap-dashboard', 6,  7,  'play', now() - interval '2 days', now() - interval '1 day' + interval '10 minutes', 'spotify:track:OverlapA', null, null),
  ('cap-dashboard', 7,  8,  'play', now() - interval '2 days', now() - interval '1 day' + interval '5 minutes',  'spotify:track:OverlapA', null, null),
  ('cap-dashboard', 8,  9,  'play', now() - interval '2 days', now() - interval '1 day' + interval '15 minutes', 'spotify:track:OverlapA', null, null),
  ('cap-dashboard', 9,  10, 'play', now() - interval '2 days', now() - interval '2 days' + interval '10 minutes', 'spotify:track:TooLong', null, null),
  ('cap-dashboard', 10, 11, 'play', now() - interval '2 days', now() - interval '2 days' + interval '11 minutes', 'spotify:track:TooLong', null, null),
  ('cap-dashboard', 11, 12, 'play', now() - interval '2 days', now() + interval '1 day',             'spotify:track:Future',       null, null),
  ('cap-dashboard', 12, 13, 'play', now() - interval '2 days', now() + interval '1 day' + interval '1 minute',  'spotify:track:Future', null, null),
  ('cap-dashboard', 20, 21, 'play', now() - interval '2 days', now() - interval '2 days' + interval '2 minutes', 'spotify:episode:EstPod', 'Est Pod', 'Est Show'),
  ('cap-dashboard', 21, 22, 'play', now() - interval '2 days', now() - interval '2 days' + interval '3 minutes', 'spotify:episode:EstPod', 'Est Pod', 'Est Show'),
  ('cap-dashboard', 22, 23, 'play', now() - interval '2 days', now() - interval '4 days',            'spotify:episode:BeforePodCut', null, null),
  ('cap-dashboard', 23, 24, 'play', now() - interval '2 days', now() - interval '4 days' + interval '1 minute', 'spotify:episode:BeforePodCut', null, null),
  -- Missing posted: received_at would satisfy the window/cutoff, but posted is null.
  ('cap-dashboard', 30, 31, 'play', now() - interval '2 days' + interval '5 minutes', null, 'spotify:track:MissingPosted', null, null),
  ('cap-dashboard', 31, 32, 'play', now() - interval '2 days' + interval '6 minutes', null, 'spotify:track:MissingPosted', null, null),
  -- Cross-media overlap: a music and a podcast interval overlapping in wall time.
  ('cap-dashboard', 40, 41, 'play', now() - interval '2 days', now() - interval '3 hours',             'spotify:track:CrossMusic', null, null),
  ('cap-dashboard', 41, 42, 'play', now() - interval '2 days', now() - interval '3 hours' + interval '20 minutes', 'spotify:track:CrossMusic', null, null),
  ('cap-dashboard', 42, 43, 'play', now() - interval '2 days', now() - interval '3 hours' + interval '10 minutes', 'spotify:episode:CrossPod', null, null),
  ('cap-dashboard', 43, 44, 'play', now() - interval '2 days', now() - interval '3 hours' + interval '30 minutes', 'spotify:episode:CrossPod', null, null);

insert into listening_analytics.plays
  (source_format, source_record_number, analysis_version, started_at, ended_at, listened_ms,
   duration_basis, content_type, spotify_uri, item_name, creator_name,
   reconstruction_run_id, listening_session_id, stable_play_id, net_position_change_ms)
values
  ('observer_ndjson', 1, 'fixture', now() - interval '2 days', now() - interval '2 days' + interval '1 minute', 30000,
   'observer_estimate', 'music', 'spotify:track:EstMusic', 'Est Music Track', 'Est Music Artist',
   repeat('1', 64), repeat('4', 64), repeat('a', 64), 30000),
  ('observer_ndjson', 2, 'fixture', now() - interval '6 days', now() - interval '6 days' + interval '1 minute', 50000,
   'observer_estimate', 'music', 'spotify:track:BeforeCutoff', null, null,
   repeat('1', 64), repeat('4', 64), repeat('b', 64), 50000),
  ('observer_ndjson', 3, 'fixture', now() - interval '1 day', now() - interval '1 day' + interval '15 minutes', 35000,
   'observer_estimate', 'music', 'spotify:track:OverlapA', null, null,
   repeat('1', 64), repeat('4', 64), repeat('c', 64), 35000),
  ('observer_ndjson', 4, 'fixture', now() - interval '2 days', now() - interval '2 days' + interval '11 minutes', 1000000,
   'observer_estimate', 'music', 'spotify:track:TooLong', null, null,
   repeat('1', 64), repeat('4', 64), repeat('d', 64), 1000000),
  ('observer_ndjson', 5, 'fixture', now() + interval '1 day', now() + interval '1 day' + interval '1 minute', 10000,
   'observer_estimate', 'music', 'spotify:track:Future', null, null,
   repeat('1', 64), repeat('4', 64), repeat('e', 64), 10000),
  ('observer_ndjson', 6, 'fixture', now() - interval '2 days', now() - interval '2 days' + interval '3 minutes', 40000,
   'observer_estimate', 'podcast', 'spotify:episode:EstPod', 'Est Pod', 'Est Show',
   repeat('1', 64), repeat('4', 64), repeat('f', 64), 40000),
  ('observer_ndjson', 7, 'fixture', now() - interval '4 days', now() - interval '4 days' + interval '1 minute', 99999,
   'observer_estimate', 'podcast', 'spotify:episode:BeforePodCut', null, null,
   repeat('1', 64), repeat('4', 64), repeat('10', 32), 99999),
  ('observer_ndjson', 8, 'fixture', now() - interval '2 days' + interval '5 minutes', now() - interval '2 days' + interval '6 minutes', 25000,
   'observer_estimate', 'music', 'spotify:track:MissingPosted', null, null,
   repeat('1', 64), repeat('4', 64), repeat('20', 32), 25000),
  ('observer_ndjson', 9, 'fixture', now() - interval '3 hours', now() - interval '3 hours' + interval '20 minutes', 10000,
   'observer_estimate', 'music', 'spotify:track:CrossMusic', null, null,
   repeat('1', 64), repeat('4', 64), repeat('30', 32), 10000),
  ('observer_ndjson', 10, 'fixture', now() - interval '3 hours' + interval '10 minutes', now() - interval '3 hours' + interval '30 minutes', 8000,
   'observer_estimate', 'podcast', 'spotify:episode:CrossPod', null, null,
   repeat('1', 64), repeat('4', 64), repeat('40', 32), 8000);

insert into listening_analytics.supported_play_intervals(run_id, play_id, capture_id, from_seq, to_seq, estimated_ms)
select repeat('1', 64), p.play_id, 'cap-dashboard', v.f, v.t, v.ms
from (values
  (repeat('a', 64), 1, 2, 30000),
  (repeat('b', 64), 3, 4, 50000),
  (repeat('c', 64), 5, 6, 20000),
  (repeat('c', 64), 7, 8, 15000),
  (repeat('d', 64), 9, 10, 1000000),
  (repeat('e', 64), 11, 12, 10000),
  (repeat('f', 64), 20, 21, 40000),
  (repeat('10', 32), 22, 23, 99999),
  (repeat('20', 32), 30, 31, 25000),
  (repeat('30', 32), 40, 41, 10000),
  (repeat('40', 32), 42, 43, 8000)
) v(stable, f, t, ms)
join listening_analytics.plays p
  on p.reconstruction_run_id = repeat('1', 64) and p.stable_play_id = v.stable;

-- ---------------------------------------------------------------------------
-- Assertions.
-- ---------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
do $$
declare
  dash jsonb;
  d7 jsonb;
  d90 jsonb;
  today date := (now() at time zone 'UTC')::date;
  v bigint;
begin
  dash := public.observer_dashboard(30);

  -- Headers, cutoffs and run selection. observedThrough comes from the
  -- non-playing capture through the run's source hashes.
  if dash->>'days' is distinct from '30'
     or (dash->>'musicCutoff')::timestamptz is distinct from now() - interval '5 days'
     or (dash->>'podcastCutoff')::timestamptz is distinct from now() - interval '3 days'
     or (dash->>'runAt')::timestamptz is distinct from now() - interval '1 day'
     or (dash->>'observedThrough')::timestamptz is distinct from now() - interval '5 hours'
     or dash->>'asOf' is null
  then raise exception 'Wrong headers, cutoffs or run selection: %', dash; end if;

  -- Dense, ascending, all-days array.
  if jsonb_array_length(dash->'daily') is distinct from 30
     or (dash->'daily')->0->>'date' is distinct from to_char(today - 29, 'YYYY-MM-DD')
     or (dash->'daily')->29->>'date' is distinct from to_char(today, 'YYYY-MM-DD')
  then raise exception 'Daily array is not dense/ascending: %', dash->'daily'; end if;

  -- Per-day buckets (index 29-n is the day n days before today).
  if (dash->'daily')->19->>'musicReportedMs' is distinct from '100000'
     or (dash->'daily')->24->>'musicReportedMs' is distinct from '200000'
     or (dash->'daily')->26->>'podcastReportedMs' is distinct from '50000'
     or (dash->'daily')->27->>'musicEstimatedMs' is distinct from '30000'
     or (dash->'daily')->27->>'podcastEstimatedMs' is distinct from '40000'
  then raise exception 'Unexpected daily buckets: %', dash->'daily'; end if;

  -- A day with no activity stays at zero, not null.
  if (dash->'daily')->29->>'musicReportedMs' is distinct from '0'
     or (dash->'daily')->29->>'musicEstimatedMs' is distinct from '0'
     or (dash->'daily')->29->>'podcastReportedMs' is distinct from '0'
     or (dash->'daily')->29->>'podcastEstimatedMs' is distinct from '0'
  then raise exception 'Zero day should be all zeros: %', (dash->'daily')->29; end if;

  -- Totals: the older archive, pre-cutoff intervals, the overlapping pair,
  -- cross-media overlaps, wall-exceeding, future and missing-posted intervals
  -- are all excluded, so only EstMusic and EstPod estimated time remains.
  select coalesce(sum((x->>'musicReportedMs')::bigint), 0) into v from jsonb_array_elements(dash->'daily') x;
  if v is distinct from 300000 then raise exception 'musicReportedMs total wrong: %', v; end if;
  select coalesce(sum((x->>'podcastReportedMs')::bigint), 0) into v from jsonb_array_elements(dash->'daily') x;
  if v is distinct from 50000 then raise exception 'podcastReportedMs total wrong: %', v; end if;
  select coalesce(sum((x->>'musicEstimatedMs')::bigint), 0) into v from jsonb_array_elements(dash->'daily') x;
  if v is distinct from 30000 then raise exception 'musicEstimatedMs total wrong: %', v; end if;
  select coalesce(sum((x->>'podcastEstimatedMs')::bigint), 0) into v from jsonb_array_elements(dash->'daily') x;
  if v is distinct from 40000 then raise exception 'podcastEstimatedMs total wrong: %', v; end if;

  -- Top tracks: reported archive time and observer-estimated time, labeled from archive/observations.
  if dash->'topTracks' is distinct from '[
    {"uri":"spotify:track:ReportedMusic","title":"Reported Track","artist":"Reported Artist","reportedMs":300000,"estimatedMs":0},
    {"uri":"spotify:track:EstMusic","title":"Est Music Track","artist":"Est Music Artist","reportedMs":0,"estimatedMs":30000}
  ]'::jsonb then raise exception 'Unexpected topTracks: %', dash->'topTracks'; end if;

  -- Window length drives what reported rows fall inside the window.
  d7 := public.observer_dashboard(7);
  if jsonb_array_length(d7->'daily') is distinct from 7 or d7->>'days' is distinct from '7' then
    raise exception 'Wrong 7-day shape: %', d7;
  end if;
  select coalesce(sum((x->>'musicReportedMs')::bigint), 0) into v from jsonb_array_elements(d7->'daily') x;
  if v is distinct from 200000 then raise exception '7-day musicReportedMs should drop the 10-day-old row: %', v; end if;

  d90 := public.observer_dashboard(90);
  if jsonb_array_length(d90->'daily') is distinct from 90 or d90->>'days' is distinct from '90' then
    raise exception 'Wrong 90-day shape: %', d90;
  end if;
  select coalesce(sum((x->>'musicReportedMs')::bigint), 0) into v from jsonb_array_elements(d90->'daily') x;
  if v is distinct from 300000 then raise exception '90-day musicReportedMs wrong: %', v; end if;

  -- Direct snapshot read must still fail for the authenticated owner.
  begin
    perform 1 from listening_analytics.insights_snapshot;
    raise exception 'Direct snapshot read should fail';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

rollback;
