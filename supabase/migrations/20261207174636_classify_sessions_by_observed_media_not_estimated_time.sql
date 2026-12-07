begin;
create or replace view listening_analytics.logical_session_history with (security_invoker=true) as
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
 case when kinds.known_kinds>1 then 'mixed'
  else coalesce(kinds.single_kind,'unknown')
 end as content_mix
from listening_analytics.reconstructed_session_overview s
left join lateral (select name from pg_catalog.pg_timezone_names where name=s.timezone_id) z on true
cross join lateral (select s.started_at at time zone z.name as started_local) loc
cross join lateral (
 select count(distinct content_type) filter(where content_type<>'unknown') as known_kinds,
        min(content_type) filter(where content_type<>'unknown') as single_kind
 from listening_analytics.plays p
 where p.reconstruction_run_id=s.run_id and p.listening_session_id=s.listening_session_id
) kinds
where s.analysis_scope='observer_snapshot';


commit;
