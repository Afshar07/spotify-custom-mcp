-- Run in the Supabase SQL Editor as the project owner. Aggregate SELECT only.
-- Rediscovery-order backtest over 8 consecutive 90-day (2160-hour) cutoffs
-- before the latest finalized archive's music end.
--
-- Two arms are compared with their exact eligibility, not a shared one:
--   * original: >=5 sustained (>=30s) records across >=3 UTC days, dormant when
--     the last ANY record (including zero-time) is >=180 days old, ranked by
--     sustained days then sustained minutes then URI;
--   * new: >=5 sustained across >=3 UTC days and >=2 UTC weeks, dormant when the
--     last positive listen (listened_ms > 0) is >=180 days old, ranked by last
--     sustained record then weeks, days, the smoothed sustained fraction, URI.
--
-- Each cutoff picks the top 25 by its arm's order, then each picked URI is
-- checked for any >=30s record in the next 2160 hours (90 days). Returns are
-- computed only for the limited picks, via a join (no per-row correlated scan
-- over the eligible set). Output is aggregate counts only: no track URIs,
-- timestamps, or other live data.
with chosen_archive as (
  select source_id
  from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc
  limit 1
), music as (
  select spotify_uri, ended_at, listened_ms
  from listening_analytics.spotify_history
  join chosen_archive using (source_id)
  where content_type = 'music'
), latest_end as (
  select max(ended_at) as latest from music
), cutoffs as (
  select latest - (s.idx * interval '2160 hours') as cutoff_at
  from latest_end
  cross join generate_series(1, 8) as s(idx)
), old_track_history as (
  select c.cutoff_at, m.spotify_uri,
         max(m.ended_at) as last_record,
         count(*) filter (where m.listened_ms >= 30000) as sustained_records,
         count(distinct (m.ended_at at time zone 'UTC')::date)
           filter (where m.listened_ms >= 30000) as sustained_days,
         sum(m.listened_ms) filter (where m.listened_ms >= 30000) as sustained_ms
  from cutoffs c
  join music m on m.ended_at <= c.cutoff_at
  where m.spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
  group by c.cutoff_at, m.spotify_uri
), old_eligible as (
  select *
  from old_track_history
  where sustained_records >= 5 and sustained_days >= 3
    and last_record <= cutoff_at - interval '4320 hours'
), old_picks as (
  select cutoff_at, spotify_uri
  from (
    select e.*, row_number() over (partition by cutoff_at
      order by sustained_days desc, sustained_ms desc, spotify_uri) as rn
    from old_eligible e
  ) x
  where rn <= 25
), new_track_history as (
  select c.cutoff_at, m.spotify_uri,
         max(m.ended_at) filter (where m.listened_ms > 0) as last_positive,
         max(m.ended_at) filter (where m.listened_ms >= 30000) as last_sustained_record,
         count(*) filter (where m.listened_ms > 0) as positive_records,
         count(*) filter (where m.listened_ms >= 30000) as sustained_records,
         count(distinct (m.ended_at at time zone 'UTC')::date)
           filter (where m.listened_ms >= 30000) as sustained_days,
         count(distinct date_trunc('week', m.ended_at at time zone 'UTC')::date)
           filter (where m.listened_ms >= 30000) as sustained_weeks,
         sum(m.listened_ms) filter (where m.listened_ms >= 30000) as sustained_ms
  from cutoffs c
  join music m on m.ended_at <= c.cutoff_at
  where m.spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
  group by c.cutoff_at, m.spotify_uri
), new_eligible as (
  select *,
         (sustained_records + 1.0) / (positive_records + 2.0) as sustained_fraction
  from new_track_history
  where sustained_records >= 5 and sustained_days >= 3 and sustained_weeks >= 2
    and last_positive <= cutoff_at - interval '4320 hours'
), new_picks as (
  select cutoff_at, spotify_uri
  from (
    select e.*, row_number() over (partition by cutoff_at
      order by last_sustained_record desc, sustained_weeks desc, sustained_days desc,
               sustained_fraction desc, spotify_uri) as rn
    from new_eligible e
  ) x
  where rn <= 25
), picks_all as (
  select 'original' as ordering, cutoff_at, spotify_uri from old_picks
  union all
  select 'new' as ordering, cutoff_at, spotify_uri from new_picks
), returns as (
  select p.ordering, p.cutoff_at, p.spotify_uri,
         bool_or(m.ended_at > p.cutoff_at
                 and m.ended_at <= p.cutoff_at + interval '2160 hours') as hit
  from picks_all p
  left join music m on m.spotify_uri = p.spotify_uri and m.listened_ms >= 30000
  group by p.ordering, p.cutoff_at, p.spotify_uri
)
select ordering,
       count(*) as pick_count,
       count(distinct spotify_uri) as distinct_uri_count,
       count(*) filter (where hit) as hit_count
from returns
group by ordering
order by ordering;
