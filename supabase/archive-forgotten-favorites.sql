-- Run in the Supabase SQL Editor as the project owner. SELECT only.
-- Returns private track details; don't commit or share the output.
--
-- A favorite needs at least 5 sustained (>= 30s) records across at least
-- 3 UTC days and 2 distinct UTC weeks, with no positive listen
-- (listened_ms > 0) in the last 180 days (4320 hours) before the selected
-- archive's music cutoff. Zero-time records neither count as listens nor reset
-- dormancy. Ranking is last sustained record desc, then sustained weeks, then
-- sustained days, then the Laplace-smoothed sustained fraction of positive
-- records ((sustained + 1) / (positive + 2)), then URI.
with chosen_archive as (
  select source_id
  from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc
  limit 1
), music as (
  select play_id, spotify_uri, item_name, creator_name, ended_at, listened_ms
  from listening_analytics.spotify_history
  join chosen_archive using (source_id)
  where content_type = 'music'
), coverage as (
  select max(ended_at) as cutoff from music
), track_history as (
  select base.*,
         (base.sustained_records + 1.0) / (base.positive_records + 2.0) as sustained_fraction
  from (
    select spotify_uri,
           max(ended_at) filter (where listened_ms > 0) as last_positive,
           max(ended_at) filter (where listened_ms >= 30000) as last_sustained_record,
           count(*) filter (where listened_ms > 0) as positive_records,
           count(*) filter (where listened_ms >= 30000) as sustained_records,
           count(distinct (ended_at at time zone 'UTC')::date)
             filter (where listened_ms >= 30000) as sustained_days,
           count(distinct date_trunc('week', ended_at at time zone 'UTC')::date)
             filter (where listened_ms >= 30000) as sustained_weeks,
           sum(listened_ms) filter (where listened_ms >= 30000) as sustained_ms
    from music
    where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
    group by spotify_uri
  ) base
), shortlist as (
  -- A brief positive play still resets dormancy; a zero-time record does not.
  select track_history.*, cutoff
  from track_history cross join coverage
  where sustained_records >= 5 and sustained_days >= 3 and sustained_weeks >= 2
    and last_positive <= cutoff - interval '4320 hours'
  order by last_sustained_record desc, sustained_weeks desc, sustained_days desc,
    sustained_fraction desc, spotify_uri
  limit 25
), labels as (
  select distinct on (m.spotify_uri) m.spotify_uri, m.item_name, m.creator_name
  from music m join shortlist s using (spotify_uri)
  order by m.spotify_uri, m.ended_at desc, m.play_id desc
)
select s.spotify_uri, l.item_name, l.creator_name,
       s.sustained_weeks, s.sustained_days, s.sustained_records, s.positive_records,
       round(s.sustained_ms / 60000.0, 1) as sustained_reported_minutes,
       s.last_positive at time zone 'UTC' as last_positive_utc,
       s.last_sustained_record at time zone 'UTC' as last_sustained_record_utc,
       floor(extract(epoch from (s.cutoff - s.last_positive)) / 86400)::integer as dormant_days_at_cutoff,
       s.cutoff at time zone 'UTC' as archive_cutoff_utc
from shortlist s join labels l using (spotify_uri)
order by s.last_sustained_record desc, s.sustained_weeks desc, s.sustained_days desc,
  s.sustained_fraction desc, s.spotify_uri;
