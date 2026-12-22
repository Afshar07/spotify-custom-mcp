-- Owner-run, aggregate-only, read-only experimental evaluation. No migration.
-- Freeze a seven-day holdout relative to the selected snapshot; change the
-- explicit parameters to reproduce a particular evaluation. No future labels
-- enter either arm, no live playback or full-catalog recommendation claims.
with params as (
  select null::text as pinned_run, null::timestamptz as pinned_cutoff
), run as (
  select r.* from listening_analytics.analysis_runs r, params p
  where r.analysis_scope='observer_snapshot' and r.inactivity_minutes=15
    and (p.pinned_run is null or r.run_id=p.pinned_run)
  order by r.completed_at desc, r.run_id desc limit 1
), bounds as (
  select r.run_id, r.completed_at, min(p.started_at) as first_at,
         max(p.ended_at) as last_at,
         coalesce((select pinned_cutoff from params),max(p.ended_at)-interval '7 days') as cutoff
  from run r join listening_analytics.plays p on p.reconstruction_run_id=r.run_id
  group by r.run_id,r.completed_at
), archive as (
  select source_id from listening_analytics.archive_imports
  where completed_at is not null order by completed_at desc,source_id desc limit 1
), archive_rows as (
  select distinct on (h.ended_at,h.spotify_uri,lower(trim(h.creator_name)),h.listened_ms,h.reason_start,h.reason_end)
         h.play_id,h.ended_at,h.spotify_uri as uri,lower(trim(h.creator_name)) as artist,
         h.listened_ms,h.reason_start,h.reason_end
  from listening_analytics.spotify_history h join archive a using(source_id) cross join bounds b
  where h.content_type='music' and h.spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
    and trim(h.creator_name)<>'' and h.listened_ms>0
    and h.ended_at < least(b.first_at,b.cutoff)
  order by h.ended_at,h.spotify_uri,lower(trim(h.creator_name)),h.listened_ms,h.reason_start,h.reason_end,h.play_id
), archive_gap as (
  select *, max(ended_at) over(order by ended_at,play_id rows between unbounded preceding and 1 preceding) prior_end
  from archive_rows
), archive_session as (
  select *,sum(case when prior_end is null or ended_at-listened_ms*interval '1 millisecond'-prior_end>interval '15 minutes' then 1 else 0 end)
    over(order by ended_at,play_id) as sid
  from archive_gap
), archive_signal as (
  select *,case when reason_start is distinct from 'trackerror' and reason_end='trackdone' and listened_ms>=30000 then 1.0
                when reason_start is distinct from 'trackerror' and reason_end='fwdbtn' and listened_ms<30000 then -0.5 end as signal,
           case when reason_end='trackdone' and reason_start='clickrow' then 1.5
                when reason_end='trackdone' then 1.0 else 0.5 end as weight
  from archive_session
), archive_weighted as (
  select distinct on (sid,uri) s.*,
     weight*power(0.5,extract(epoch from b.cutoff-s.ended_at)/86400/365) as w
  from archive_signal s cross join bounds b where signal is not null
  order by sid,uri,ended_at,play_id
), hist_track as (
  select uri,sum(signal*w)/(sum(w)+3) as affinity,max(ended_at) filter(where signal>0) as last_positive
  from archive_weighted group by uri
), hist_artist as (
  select artist,sum(signal*w)/(sum(w)+3) as affinity from archive_weighted group by artist
), ordered_plays as (
  select p.*,s.started_at as session_start,s.last_active_at as session_end,
     lead(p.spotify_uri) over w as next_uri,lead(p.started_at) over w as next_at
  from listening_analytics.plays p join bounds b on p.reconstruction_run_id=b.run_id
  join listening_analytics.listening_sessions s on s.run_id=b.run_id and s.listening_session_id=p.listening_session_id
  window w as(partition by p.listening_session_id order by p.started_at,p.ended_at,p.stable_play_id)
), observed as (
  select p.play_id,p.listening_session_id as sid,p.session_start,p.session_end,
         p.started_at,p.ended_at,p.spotify_uri as uri,p.listened_ms,p.net_position_change_ms,p.next_uri,p.next_at,
         p.uncertain_previous_stable_play_id,p.resumed_from_stable_play_id,
         min(lower(trim(e.creator_name))) filter(where trim(e.creator_name)<>'') as artist,
         count(distinct lower(trim(e.creator_name))) filter(where trim(e.creator_name)<>'') as artists,
         min(e.item_duration_ms) filter(where e.item_duration_ms>0) as duration,
         count(distinct e.item_duration_ms) filter(where e.item_duration_ms>0) as durations,
         min(e.position_ms) filter(where e.position_ms>=0 and e.is_playing) as first_position,
         max(e.position_ms) filter(where e.position_ms>=0) as max_position
  from ordered_plays p
  left join listening_analytics.reconstructed_play_events l on l.run_id=p.reconstruction_run_id and l.play_id=p.play_id
  left join listening_analytics.observer_events e on e.session_id=l.capture_id and e.seq=l.seq and e.spotify_uri=p.spotify_uri
  where p.content_type='music' and p.spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
  group by p.play_id,p.listening_session_id,p.session_start,p.session_end,p.started_at,p.ended_at,p.spotify_uri,p.listened_ms,p.net_position_change_ms,p.next_uri,p.next_at,p.uncertain_previous_stable_play_id,p.resumed_from_stable_play_id
), evidence as (
  select o.*,case
    when artists=1 and durations=1 and first_position<=5000 and listened_ms>=duration*0.9
         and net_position_change_ms>=duration*0.9 then 1.0
    when artists=1 and durations=1 and first_position<=5000 and max_position<=35000
         and listened_ms>0 and listened_ms<30000 and net_position_change_ms>0
         and next_uri<>uri and next_at between ended_at and ended_at+interval '5 seconds'
         and uncertain_previous_stable_play_id is null and resumed_from_stable_play_id is null then -0.5
    end as signal
  from observed o
), train_raw as (
  select e.*,row_number() over(partition by sid,uri order by started_at,play_id) as exposure
  from evidence e cross join bounds b
  where e.session_end<b.cutoff and e.signal is not null
), train as (
  select t.*, (case when signal>0 then 1.0 else 0.8 end)*
     (case when exposure>1 then 1.5 else 1.0 end)*
     power(0.5,extract(epoch from b.cutoff-t.ended_at)/86400/30) as w
  from train_raw t cross join bounds b
), recent_track as (
  select uri, sum(signal*w)/(sum(w)+1) as affinity from train group by uri
), recent_artist as (
  select artist,sum(signal*w*0.5)/(sum(w*0.5)+1) as affinity from train group by artist
), seen_recently as (
  select distinct uri from evidence e cross join bounds b
  where e.session_end<b.cutoff and e.listened_ms>0
), evaluated as (
  select e.sid,e.uri,min(e.artist) as artist,max(e.signal) as signal
  from evidence e cross join bounds b where e.session_start>=b.cutoff and e.signal is not null
  group by e.sid,e.uri having min(e.signal)=max(e.signal) and count(distinct e.artist)=1
), ranked as (
  select e.*,
    0.30*(0.6*coalesce(ha.affinity,0)+0.4*coalesce(ht.affinity,0)) as control,
    0.35*(0.6*coalesce(ra.affinity,0)+0.4*coalesce(rt.affinity,0)) as recent,
    (e.signal>0 and ht.last_positive<b.cutoff-interval '90 days' and sr.uri is null) as rediscovery
  from evaluated e cross join bounds b
  left join hist_track ht using(uri) left join hist_artist ha using(artist)
  left join recent_track rt using(uri) left join recent_artist ra using(artist) left join seen_recently sr using(uri)
), ranked_positions as (
  select *,row_number() over(partition by sid order by control desc,uri) as a_pos,
           row_number() over(partition by sid order by control+recent desc,uri) as b_pos
  from ranked
), pairs as (
  select p.sid, case when p.control>n.control then 1 when p.control=n.control then 0.5 else 0 end as a,
                case when p.control+p.recent>n.control+n.recent then 1 when p.control+p.recent=n.control+n.recent then 0.5 else 0 end as b
  from ranked p join ranked n on p.sid=n.sid and p.signal>0 and n.signal<0
), pair_sessions as (
  select sid,count(*) as pairs,avg(a) as a,avg(b) as b from pairs group by sid
)
select b.run_id,b.completed_at,b.cutoff,b.last_at,
  (select count(*) from archive_weighted) as historical_evidence,
  (select count(distinct sid) from train) as training_sessions_with_verdicts,
  (select count(*) from train) as training_verdicts,
  (select count(*) from evidence e where e.session_start>=b.cutoff) as heldout_music_plays,
  (select count(*) from ranked) as labelled_distinct_exposures,
  (select count(*) from ranked where signal>0) as positive_exposures,
  (select count(*) from ranked where signal<0) as negative_exposures,
  (select count(*) from pair_sessions) as comparable_sessions,
  (select count(*) from pairs) as comparable_pairs,
  (select round(avg(a)*100,2) from pairs) as control_pair_accuracy_pct,
  (select round(avg(b)*100,2) from pairs) as observer_pair_accuracy_pct,
  (select round(avg(a)*100,2) from pair_sessions) as control_session_mean_pct,
  (select round(avg(b)*100,2) from pair_sessions) as observer_session_mean_pct,
  (select count(*) from ranked_positions where a_pos<=5 and signal<0) as control_top5_skips,
  (select count(*) from ranked_positions where b_pos<=5 and signal<0) as observer_top5_skips,
  (select count(*) from ranked_positions where rediscovery) as rediscovery_exposures,
  (select count(*) from ranked_positions where rediscovery and a_pos<=5) as control_top5_rediscovery,
  (select count(*) from ranked_positions where rediscovery and b_pos<=5) as observer_top5_rediscovery
from bounds b;
