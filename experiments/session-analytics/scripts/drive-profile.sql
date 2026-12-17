-- Minimal trend snapshot for the private picker. No raw events, episode IDs,
-- personal timestamps, or completion heuristics leave the analytics database.
with latest as (
  select run_id, completed_at from listening_analytics.analysis_runs
  where analysis_scope = 'observer_snapshot' and inactivity_minutes = 15
  order by completed_at desc, run_id desc limit 1
), recent as (
  select left(coalesce(meta.show, archive.show), 120) as show, p.listened_ms, p.ended_at
  from listening_analytics.plays p join latest l on p.reconstruction_run_id = l.run_id
  left join lateral (
    select coalesce(nullif(btrim(e.collection_name), ''), nullif(btrim(e.creator_name), '')) as show
    from listening_analytics.listening_session_captures c
    join listening_analytics.observer_events e on e.session_id = c.capture_id
    where c.run_id = l.run_id and c.listening_session_id = p.listening_session_id
      and e.spotify_uri = p.spotify_uri
      and coalesce(nullif(btrim(e.collection_name), ''), nullif(btrim(e.creator_name), '')) is not null
    order by e.received_at desc, e.seq desc limit 1
  ) meta on true
  left join lateral (
    select nullif(btrim(h.collection_name), '') as show
    from listening_analytics.spotify_history h
    where meta.show is null and h.spotify_uri = p.spotify_uri and h.content_type = 'podcast'
      and nullif(btrim(h.collection_name), '') is not null
    order by h.ended_at desc limit 1
  ) archive on true
  where p.content_type = 'podcast' and p.ended_at > now() - interval '30 days'
), ranked as (
  select show, sum(listened_ms *
    case when ended_at > now() - interval '7 days' then 3 else 1 end) as weight
  from recent where show <> '' group by show
  having sum(listened_ms) >= 300000
  order by weight desc, show limit 8
)
select json_build_object(
  'asOf', to_char(l.completed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'shows', coalesce((select json_agg(show order by weight desc, show) from ranked), '[]'::json)
)
from latest l;
