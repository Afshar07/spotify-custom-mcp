-- Run in the Supabase SQL Editor as the project owner. Aggregate SELECT only.
-- Compare the two anchor types within the same track URI and UTC quarter.
-- Keep only track-quarters with both types and give each track equal weight.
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
  select spotify_uri, ended_at,
         count(*) filter (where reason_end = 'fwdbtn'
                           and listened_ms > 0 and listened_ms < 30000) as brief_forwards,
         count(*) filter (where reason_end = 'trackdone') as track_endings,
         bool_or(listened_ms >= 30000) as has_sustained_record
  from music
  where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
  group by spotify_uri, ended_at
), sequenced as (
  -- As in archive-skip-return.sql, ties do not establish sequence.
  select *,
         lead(ended_at) over by_track as next_end,
         lead(has_sustained_record) over by_track as next_has_sustained_record
  from track_times
  window by_track as (partition by spotify_uri order by ended_at)
), quarter_counts as (
  select spotify_uri, date_trunc('quarter', ended_at at time zone 'UTC') as utc_quarter,
         kind, sum(records) as anchors,
         coalesce(sum(records) filter (where next_end - ended_at <= interval '720 hours'), 0) as returns,
         coalesce(sum(records) filter (where next_end - ended_at <= interval '720 hours'
                                       and next_has_sustained_record), 0) as sustained_returns
  from sequenced
  cross join coverage
  cross join lateral (values ('brief_forward', brief_forwards),
                             ('track_ending', track_endings)) as anchor(kind, records)
  where anchor.records > 0 and ended_at <= cutoff - interval '720 hours'
  group by 1, 2, 3
), matched as (
  select f.spotify_uri, f.anchors as forward_anchors, e.anchors as ending_anchors,
         f.returns / f.anchors as forward_returns, e.returns / e.anchors as ending_returns,
         f.sustained_returns / f.anchors as forward_sustained,
         e.sustained_returns / e.anchors as ending_sustained
  from quarter_counts f
  join quarter_counts e using (spotify_uri, utc_quarter)
  where f.kind = 'brief_forward' and e.kind = 'track_ending'
), track_rates as (
  -- Average each track's qualifying quarters before averaging across tracks.
  -- Report a sensitivity check that drops sparse track-quarter matches.
  select min_per_kind, spotify_uri, count(*) as matched_quarters,
         sum(forward_anchors) as forward_anchors, sum(ending_anchors) as ending_anchors,
         avg(forward_returns) as forward_returns, avg(ending_returns) as ending_returns,
         avg(forward_sustained) as forward_sustained, avg(ending_sustained) as ending_sustained
  from matched
  cross join (values (1), (3)) as thresholds(min_per_kind)
  where forward_anchors >= min_per_kind and ending_anchors >= min_per_kind
  group by min_per_kind, spotify_uri
)
select min_per_kind as min_anchors_per_kind_per_quarter,
       count(*) as tracks, sum(matched_quarters) as matched_track_quarters,
       sum(forward_anchors) as forward_anchors, sum(ending_anchors) as ending_anchors,
       round(100 * avg(forward_returns), 2) as forward_return_pct,
       round(100 * avg(ending_returns), 2) as ending_return_pct,
       round(100 * avg(forward_returns - ending_returns), 2) as return_gap_pp,
       round(100 * avg(forward_sustained), 2) as forward_sustained_return_pct,
       round(100 * avg(ending_sustained), 2) as ending_sustained_return_pct,
       round(100 * avg(forward_sustained - ending_sustained), 2) as sustained_return_gap_pp
from track_rates
group by min_per_kind
order by min_per_kind;
