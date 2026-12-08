-- Run in the Supabase SQL Editor as the project owner. Aggregate SELECT only.
-- Compare brief forward actions with Spotify-reported track endings. Neither
-- event is a verdict. Each eligible anchor is a playback record, not a track.
-- Use one finalized archive and give every anchor a full 30-day follow-up.
with chosen_archive as (
  select source_id
  from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc
  limit 1
), music as (
  select spotify_uri, ended_at, reason_end, listened_ms
  from listening_analytics.spotify_history
  join chosen_archive using (source_id)
  where content_type = 'music'
), coverage as (
  select max(ended_at) as cutoff from music
), track_times as (
  -- Rows at the same timestamp do not establish sequence. Keep those ties
  -- together and look for the next strictly later timestamp for this URI.
  select spotify_uri, ended_at,
         count(*) as records,
         count(*) filter (where reason_end = 'fwdbtn'
                           and listened_ms > 0 and listened_ms < 30000) as brief_forwards,
         count(*) filter (where reason_end = 'trackdone') as track_endings,
         bool_or(listened_ms >= 30000) as has_sustained_record
  from music
  where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
  group by spotify_uri, ended_at
), sequenced as (
  select *,
         coalesce(sum(records) over (by_track rows between unbounded preceding and 1 preceding), 0) as prior_records,
         lead(ended_at) over by_track as next_end,
         lead(has_sustained_record) over by_track as next_has_sustained_record
  from track_times
  window by_track as (partition by spotify_uri order by ended_at)
), anchors as (
  select case when prior_records = 0 then '0'
              when prior_records < 5 then '1-4'
              when prior_records < 20 then '5-19'
              else '20+'
         end as prior_record_band,
         anchor.kind, anchor.records, next_end - ended_at as return_delay,
         next_has_sustained_record
  from sequenced
  cross join coverage
  cross join lateral (values ('brief_forward', brief_forwards),
                             ('track_ending', track_endings)) as anchor(kind, records)
  where anchor.records > 0
    and ended_at <= cutoff - interval '720 hours'
), totals as (
  select prior_record_band, kind, sum(records) as anchors,
         coalesce(sum(records) filter (where return_delay <= interval '24 hours'), 0) as returned_1d,
         coalesce(sum(records) filter (where return_delay <= interval '168 hours'), 0) as returned_7d,
         coalesce(sum(records) filter (where return_delay <= interval '720 hours'), 0) as returned_30d,
         coalesce(sum(records) filter (where return_delay <= interval '720 hours'
                                       and next_has_sustained_record), 0) as sustained_return_30d
  from anchors
  group by prior_record_band, kind
)
select prior_record_band, kind, anchors,
       returned_1d, round(100.0 * returned_1d / anchors, 2) as returned_1d_pct,
       returned_7d, round(100.0 * returned_7d / anchors, 2) as returned_7d_pct,
       returned_30d, round(100.0 * returned_30d / anchors, 2) as returned_30d_pct,
       sustained_return_30d,
       round(100.0 * sustained_return_30d / nullif(returned_30d, 0), 2) as sustained_pct_of_30d_returns
from totals
order by case prior_record_band when '0' then 1 when '1-4' then 2 when '5-19' then 3 else 4 end, kind;
