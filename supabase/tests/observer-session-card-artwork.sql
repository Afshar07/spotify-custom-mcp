-- Run after all migrations in a disposable, empty database.
begin;
insert into auth.users(id) values ('00000000-0000-4000-8000-000000000001'),
                                  ('00000000-0000-4000-8000-000000000002');
insert into listening_analytics.history_readers(user_id) values ('00000000-0000-4000-8000-000000000001');

insert into listening_analytics.analysis_runs(run_id,algorithm_version,analysis_scope,inactivity_minutes,source_hashes)
values (repeat('a',64),'fixture','observer_snapshot',15,array[repeat('f',64)]);
insert into listening_analytics.listening_sessions(run_id,listening_session_id,started_at,last_active_at,timezone_id)
values (repeat('a',64),repeat('a',64),'2026-01-02T03:04:00Z','2026-01-02T03:24:00Z','UTC'),
       (repeat('a',64),repeat('b',64),'2026-01-01T03:04:00Z','2026-01-01T03:24:00Z','UTC');

insert into listening_analytics.plays
  (source_format,source_record_number,analysis_version,started_at,ended_at,listened_ms,duration_basis,content_type,spotify_uri,
   item_name,reconstruction_run_id,listening_session_id,stable_play_id,net_position_change_ms)
select 'observer_ndjson',id::bigint,'fixture','2026-01-02T03:10:00Z','2026-01-02T03:14:00Z',ms,
  'observer_estimate', kind, uri, title,repeat('a',64),repeat('a',64),repeat(id,64),ms
from (values
  ('1',10000,'music','spotify:track:AAAAAAAAAAAAAAAAAAAAAA','Short track'),
  ('2',90000,'podcast','spotify:episode:BBBBBBBBBBBBBBBBBBBBBB','Long episode'),
  ('3',95000,'music','spotify:local:excluded','No cover available')
) v(id,ms,kind,uri,title);

with f as (
  insert into listening_analytics.source_files(source_format,bucket,object_path,sha256)
  values ('spotify_extended_history','fixture','test-archive',repeat('c',64))
  returning source_id
), a as (
  insert into listening_analytics.archive_imports(source_id, expected_members, completed_at)
  select source_id,'{"history.json":1}',now() from f returning source_id
)
insert into listening_analytics.plays
  (source_id,source_format,source_member,source_record_number,ended_at,listened_ms,duration_basis,
   content_type,spotify_uri,item_name,collection_name)
select source_id,'spotify_extended_history','history.json',1,'2026-01-01T03:10:00Z',2000,'spotify_reported',
  'podcast','spotify:episode:BBBBBBBBBBBBBBBBBBBBBB','Long episode','Fixture Show' from a;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $$
begin
  begin
    perform public.observer_history_page('sessions',1,null,null,15);
    raise exception 'An unlisted account received session cards';
  exception when insufficient_privilege then null;
  end;
end $$;

select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
declare
  card jsonb := public.observer_history_page('sessions',1,null,null,15)->0;
  next_card jsonb;
  plays jsonb;
  archive jsonb;
begin
  if card->>'featured_title' is distinct from 'Long episode'
     or card->>'featured_uri' is distinct from 'spotify:episode:BBBBBBBBBBBBBBBBBBBBBB'
     or card->>'featured_subtitle' is distinct from 'Fixture Show'
     or card->>'kind' is distinct from 'mixed'
     or card->>'key' is distinct from repeat('a',64)
     or card->>'uri' is not null then
    raise exception 'Wrong featured item or changed session contract: %',card;
  end if;
  next_card := public.observer_history_page('sessions',1,(card->>'at')::timestamptz,card->>'key',15,card->>'run')->0;
  if next_card->>'key' is distinct from repeat('b',64) or next_card->>'featured_uri' is not null then
    raise exception 'Cursor or no-artwork fallback failed: %',next_card;
  end if;
  plays := public.observer_history_page('session_plays',4,null,null,null,card->>'run',card->>'session');
  archive := public.observer_history_page('archive',1)->0;
  if jsonb_array_length(plays) is distinct from 3 or (plays->0) ? 'featured_uri'
     or archive->>'subtitle' is distinct from 'Fixture Show' or archive ? 'featured_uri' then
    raise exception 'Other history modes changed';
  end if;
end $$;
rollback;
