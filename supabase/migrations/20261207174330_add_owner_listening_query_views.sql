begin;
create view listening_analytics.logical_session_history with (security_invoker=true) as
select s.*, loc.started_local,
 case
  when loc.started_local is null then 'unknown'
  when loc.started_local::time < time '05:00' then 'night'
  when loc.started_local::time < time '11:00' then 'morning'
  when loc.started_local::time < time '14:00' then 'midday'
  when loc.started_local::time < time '18:00' then 'afternoon'
  when loc.started_local::time < time '22:00' then 'evening'
  else 'night'
 end as daypart,
 case when (s.music_ms>0)::int+(s.podcast_ms>0)::int+(s.other_ms>0)::int>1 then 'mixed'
  when s.music_ms>0 then 'music'
  when s.podcast_ms>0 then 'podcast'
  when s.other_ms>0 then 'other'
  else 'unknown'
 end as content_mix
from listening_analytics.reconstructed_session_overview s
left join lateral (select name from pg_catalog.pg_timezone_names where name=s.timezone_id) z on true
cross join lateral (select s.started_at at time zone z.name as started_local) loc
where s.analysis_scope='observer_snapshot';

create view listening_analytics.reconstructed_play_provenance with (security_invoker=true) as
select p.reconstruction_run_id as run_id,p.listening_session_id,p.stable_play_id,p.resumed_from_stable_play_id,
 p.uncertain_previous_stable_play_id,e.capture_id,e.seq,o.source_line,o.received_at,o.posted_at,o.event_type,
 f.bucket,f.object_path,f.sha256
from listening_analytics.plays p
join listening_analytics.reconstructed_play_events e on e.play_id=p.play_id
join listening_analytics.observer_events o on o.session_id=e.capture_id and o.seq=e.seq
join listening_analytics.observer_sessions s on s.session_id=o.session_id
join listening_analytics.source_files f on f.source_id=s.source_id;
revoke all on listening_analytics.logical_session_history,listening_analytics.reconstructed_play_provenance from public,anon,authenticated,service_role;
commit;
