-- Run in the Supabase SQL Editor as the project owner. Aggregate SELECTs only.
-- Each query uses the latest finalized archive by import completion time, not
-- a union of potentially overlapping exports. Results are private; don't commit them.

-- 1. Coverage: check both ends of the selected archive before comparing years.
with chosen_archive as (
  select source_id
  from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc
  limit 1
)
select content_type,
       count(*) as playback_records,
       min(ended_at at time zone 'UTC') as first_end_utc,
       max(ended_at at time zone 'UTC') as last_end_utc,
       count(distinct (ended_at at time zone 'UTC')::date) as utc_days_with_records,
       round(sum(listened_ms) / 3600000.0, 2) as reported_hours
from listening_analytics.spotify_history
join chosen_archive using (source_id)
group by content_type
order by content_type;

-- 2. Music quality check: compare the skip flag with the reason and durations.
-- Every count uses the same year/reason group. A forward action is not a dislike.
with chosen_archive as (
  select source_id
  from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc
  limit 1
)
select extract(year from ended_at at time zone 'UTC')::integer as utc_year,
       reason_end,
       count(*) as playback_records,
       count(*) filter (where skipped is true) as skip_flag_true,
       count(*) filter (where skipped is false) as skip_flag_false,
       count(*) filter (where skipped is null) as skip_flag_missing,
       count(*) filter (where listened_ms = 0) as zero_duration_records,
       count(*) filter (where listened_ms >= 30000) as sustained_records,
       round(sum(listened_ms) / 60000.0, 1) as reported_minutes
from listening_analytics.spotify_history
join chosen_archive using (source_id)
where content_type = 'music'
group by 1, 2
order by utc_year, playback_records desc, reason_end;

-- 3. Familiarity: first vs. previously heard Spotify track URI.
-- Look back across the entire selected archive, even for the yearly breakdown.
-- The first *positive* record (listened_ms > 0) per valid track establishes the
-- first/previous split, chosen deterministically by ended_at then play_id so a
-- tied earliest timestamp yields exactly one first. A zero-duration record is
-- unclassified and never establishes familiarity, and missing/invalid URIs stay
-- in their own cohort. All records remain in the share denominators.
with chosen_archive as (
  select source_id
  from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc
  limit 1
), music as (
  select play_id, ended_at, listened_ms,
         case when spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$' then spotify_uri end as track_uri
  from listening_analytics.spotify_history
  join chosen_archive using (source_id)
  where content_type = 'music'
), first_positive as (
  select distinct on (track_uri) track_uri, ended_at as first_end, play_id as first_play_id
  from music
  where track_uri is not null and listened_ms > 0
  order by track_uri, ended_at, play_id
), classified as (
  select extract(year from m.ended_at at time zone 'UTC')::integer as utc_year,
         case
           when m.listened_ms = 0 or m.track_uri is null then 'unknown'
           when m.ended_at = f.first_end and m.play_id = f.first_play_id then 'first'
           else 'previous'
         end as familiarity,
         m.listened_ms
  from music m
  left join first_positive f on f.track_uri = m.track_uri
), totals as (
  select utc_year, familiarity,
         count(*) as playback_records,
         count(*) filter (where listened_ms > 0) as positive_records,
         count(*) filter (where listened_ms = 0) as zero_duration_records,
         count(*) filter (where listened_ms >= 30000) as sustained_records,
         sum(listened_ms) as reported_ms
  from classified
  group by grouping sets ((utc_year, familiarity), (familiarity))
)
select utc_year, familiarity, playback_records, positive_records, zero_duration_records,
       sustained_records,
       round(reported_ms / 60000.0, 1) as reported_minutes,
       round(100.0 * playback_records / sum(playback_records) over by_year, 2) as record_share_pct,
       round(100.0 * sustained_records / nullif(sum(sustained_records) over by_year, 0), 2) as sustained_share_pct,
       round(100.0 * reported_ms / nullif(sum(reported_ms) over by_year, 0), 2) as duration_share_pct
from totals
window by_year as (partition by utc_year)
order by utc_year nulls first, familiarity;
