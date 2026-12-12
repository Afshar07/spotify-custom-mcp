begin;

-- Correct the music overview and forgotten-favorites metrics, then rebuild the
-- existing snapshot. Replaces only refresh_observer_insights; the function's
-- grants, the podcast populate trigger, and public.observer_insights (including
-- its `ready` flag and existing fields) are preserved.
--
-- Overview corrections:
--   * familiarity is the first *positive* record (listened_ms > 0) per valid
--     track, deterministic by ended_at then play_id;
--   * zero-time rows (listened_ms = 0) are unknown/unclassified and never
--     establish familiarity;
--   * all records still count toward totals, and distinct track counts use
--     valid URIs with positive time only;
--   * empty inputs yield 0 durations and null (unavailable) percentages, never
--     a fabricated zero share.
--
-- Forgotten-favorites corrections: eligibility needs >=5 sustained records
-- across >=3 UTC days and >=2 distinct UTC weeks, and >=180 days since the
-- last positive listen (zero-time rows do not reset dormancy). Ranking is
-- last sustained record desc, then sustained weeks, days, the Laplace-smoothed
-- sustained fraction of positive records, then URI.

create or replace function listening_analytics.refresh_observer_insights()
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  src bigint;
  overview jsonb;
  favorites jsonb;
  computed timestamptz := clock_timestamp();
begin
  -- Serialize concurrent refreshes (e.g. overlapping finish_archive calls) so
  -- the snapshot upsert plus delete stays atomic.
  perform pg_advisory_xact_lock(hashtext('listening_analytics.insights_snapshot')::bigint);

  select a.source_id into src
  from listening_analytics.archive_imports a
  where a.completed_at is not null
  order by a.completed_at desc, a.source_id desc
  limit 1;
  if src is null then
    return null;
  end if;

  overview := (
    with music as (
      select p.play_id, p.spotify_uri, p.ended_at, p.listened_ms
      from listening_analytics.spotify_history p
      where p.source_id = src and p.content_type = 'music'
    ), coverage as (
      select min(ended_at) as start, max(ended_at) as cutoff from music
    ), first_positive as (
      -- First positive listen per valid track, deterministic by ended_at then
      -- play_id. Zero-time and invalid-URI rows never qualify as first.
      select distinct on (spotify_uri) spotify_uri, ended_at as first_end, play_id as first_play_id
      from music
      where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$' and listened_ms > 0
      order by spotify_uri, ended_at, play_id
    ), classified as (
      select
        case
          when m.listened_ms = 0 then 'unknown'
          when m.spotify_uri is null or m.spotify_uri !~ '^spotify:track:[A-Za-z0-9]+$' then 'unknown'
          when m.ended_at = s.first_end and m.play_id = s.first_play_id then 'first'
          else 'previous'
        end as cohort,
        extract(year from m.ended_at at time zone 'UTC')::integer as yr,
        m.listened_ms
      from music m
      left join first_positive s on s.spotify_uri = m.spotify_uri
    ), totals as (
      select cohort, count(*) as records,
        count(*) filter (where listened_ms >= 30000) as sustained,
        sum(listened_ms) as ms
      from classified
      group by cohort
    ), all_totals as (
      select count(*) as records,
        count(*) filter (where listened_ms > 0) as positive,
        count(*) filter (where listened_ms = 0) as zero,
        count(distinct spotify_uri) filter (where listened_ms > 0 and spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$') as tracks,
        coalesce(sum(listened_ms), 0) as ms
      from music
    ), years as (
      select yr,
        count(*) filter (where cohort = 'first') as first_records,
        count(*) filter (where cohort = 'previous') as previous_records,
        count(*) filter (where cohort = 'unknown') as unknown_records,
        count(*) filter (where listened_ms > 0) as positive_records,
        sum(listened_ms) as listened_ms,
        round(100.0 * coalesce(sum(listened_ms) filter (where cohort = 'first'), 0)
          / nullif(sum(listened_ms), 0), 2) as first_duration_pct
      from classified
      group by yr
      order by yr
    )
    select jsonb_build_object(
      'metricVersion', 2,
      'mode', 'overview',
      'archiveCutoff', (select cutoff from coverage),
      'coverageStart', (select start from coverage),
      'musicRecords', (select records from all_totals),
      'positiveRecords', (select positive from all_totals),
      'zeroRecords', (select zero from all_totals),
      'listenedMs', (select ms from all_totals),
      'musicHours', round((select ms from all_totals) / 3600000.0, 1),
      'tracks', (select tracks from all_totals),
      'cohorts', (
        select coalesce(jsonb_object_agg(cohort, jsonb_build_object(
          'records', records,
          'sustainedRecords', sustained,
          'minutes', round(ms / 60000.0, 1),
          'recordPct', round(100.0 * records / nullif((select records from all_totals), 0), 2),
          'sustainedPct', round(100.0 * sustained / nullif((select sum(sustained) from totals), 0), 2),
          'durationPct', round(100.0 * ms / nullif((select ms from all_totals), 0), 2)
        )), '{}'::jsonb)
        from totals
      ),
      'years', (select coalesce(jsonb_agg(to_jsonb(y) order by y.yr), '[]'::jsonb) from years y)
    )
  );

  favorites := (
    with music as (
      select p.play_id, p.spotify_uri, p.item_name, p.creator_name, p.ended_at, p.listened_ms
      from listening_analytics.spotify_history p
      where p.source_id = src and p.content_type = 'music'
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
      select t.*, c.cutoff
      from track_history t
      cross join coverage c
      where t.sustained_records >= 5 and t.sustained_days >= 3 and t.sustained_weeks >= 2
        and t.last_positive <= c.cutoff - interval '4320 hours'
      order by t.last_sustained_record desc, t.sustained_weeks desc, t.sustained_days desc,
        t.sustained_fraction desc, t.spotify_uri
      limit 25
    ), labels as (
      select distinct on (m.spotify_uri) m.spotify_uri, m.item_name, m.creator_name
      from music m
      join shortlist s using (spotify_uri)
      order by m.spotify_uri, m.ended_at desc, m.play_id desc
    )
    select jsonb_build_object(
      'mode', 'forgotten_favorites',
      'archiveCutoff', (select cutoff from coverage),
      'tracks', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'uri', s.spotify_uri,
          'title', l.item_name,
          'artist', l.creator_name,
          'sustainedWeeks', s.sustained_weeks,
          'sustainedDays', s.sustained_days,
          'sustainedRecords', s.sustained_records,
          'positiveRecords', s.positive_records,
          'sustainedMinutes', round(s.sustained_ms / 60000.0, 1),
          'lastRecordAt', s.last_positive,
          'lastSustainedAt', s.last_sustained_record,
          'dormantDays', floor(extract(epoch from (s.cutoff - s.last_positive)) / 86400)::integer
        ) order by s.last_sustained_record desc, s.sustained_weeks desc, s.sustained_days desc,
          s.sustained_fraction desc, s.spotify_uri), '[]'::jsonb)
        from shortlist s
        join labels l using (spotify_uri)
      )
    )
  );

  insert into listening_analytics.insights_snapshot(source_id, computed_at, overview, favorites)
  values (src, computed, overview, favorites)
  on conflict (source_id) do update set
    computed_at = excluded.computed_at,
    overview = excluded.overview,
    favorites = excluded.favorites;
  delete from listening_analytics.insights_snapshot where source_id <> src;
  return computed;
end $$;

revoke all on function listening_analytics.refresh_observer_insights() from public, anon, authenticated;
grant execute on function listening_analytics.refresh_observer_insights() to service_role;

-- Rebuild the existing snapshot so the corrected metrics are present at once.
-- The computed_at bump also re-populates podcasts through the existing trigger.
select listening_analytics.refresh_observer_insights();

notify pgrst, 'reload schema';
commit;
