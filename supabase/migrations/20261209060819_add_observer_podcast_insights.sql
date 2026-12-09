begin;

alter table listening_analytics.insights_snapshot
  add column podcasts jsonb;

create function listening_analytics.build_observer_podcast_insights(src bigint)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with podcast_rows as (
    select
      ended_at,
      extract(year from ended_at at time zone 'UTC')::integer as year,
      listened_ms,
      case when spotify_uri ~ '^spotify:episode:[A-Za-z0-9]+$' then spotify_uri end as episode,
      nullif(btrim(collection_name), '') collate "C" as show
    from listening_analytics.spotify_history
    where source_id = src and content_type = 'podcast'
  ), totals as (
    select max(ended_at) as cutoff, count(*) as records,
      coalesce(sum(listened_ms), 0) as listened_ms,
      count(distinct episode) as episodes, count(distinct show) as shows
    from podcast_rows
  ), years as (
    select year, count(*) as records, sum(listened_ms) as listened_ms,
      count(distinct episode) as episodes
    from podcast_rows
    group by year
  ), top_shows as (
    select show, count(*) as records, sum(listened_ms) as listened_ms,
      count(distinct episode) as episodes
    from podcast_rows
    where show is not null
    group by show
    order by listened_ms desc, records desc, show collate "C"
    limit 10
  )
  select jsonb_build_object(
    'mode', 'podcasts',
    'archiveCutoff', totals.cutoff,
    'podcastRecords', totals.records,
    'listenedMs', totals.listened_ms,
    'episodes', totals.episodes,
    'shows', totals.shows,
    'years', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'year', year, 'records', records, 'listenedMs', listened_ms, 'episodes', episodes
      ) order by year), '[]'::jsonb)
      from years
    ),
    'topShows', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'show', show, 'records', records, 'listenedMs', listened_ms, 'episodes', episodes
      ) order by listened_ms desc, records desc, show collate "C"), '[]'::jsonb)
      from top_shows
    )
  )
  from totals;
$$;

revoke all on function listening_analytics.build_observer_podcast_insights(bigint)
  from public, anon, authenticated, service_role;

create function listening_analytics.populate_observer_podcast_insights()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update listening_analytics.insights_snapshot
  set podcasts = listening_analytics.build_observer_podcast_insights(new.source_id)
  where source_id = new.source_id;
  return null;
end $$;

revoke all on function listening_analytics.populate_observer_podcast_insights()
  from public, anon, authenticated, service_role;

-- The existing refresh upserts computed_at. Fill the new payload once after
-- either path, in the same transaction. The podcasts-only update does not recurse.
create trigger insights_snapshot_populate_podcasts
after insert or update of computed_at on listening_analytics.insights_snapshot
for each row execute function listening_analytics.populate_observer_podcast_insights();

-- Backfill the existing snapshot without changing the existing modes or timestamps.
update listening_analytics.insights_snapshot
set podcasts = listening_analytics.build_observer_podcast_insights(source_id);

create or replace function public.observer_insights(p_mode text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  mode text := lower(coalesce(p_mode, ''));
  computed timestamptz;
  result jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from listening_analytics.insights_readers where user_id = auth.uid()
  ) then
    raise exception 'Insights not enabled for this account' using errcode = '42501';
  end if;

  if mode not in ('overview', 'forgotten_favorites', 'podcasts') then
    raise exception 'Unknown insights mode' using errcode = '22023';
  end if;

  select s.computed_at, case mode
    when 'overview' then s.overview
    when 'forgotten_favorites' then s.favorites
    when 'podcasts' then s.podcasts
  end into computed, result
  from listening_analytics.insights_snapshot s
  join (
    select source_id
    from listening_analytics.archive_imports
    where completed_at is not null
    order by completed_at desc, source_id desc
    limit 1
  ) latest using (source_id);

  if result is null then
    return jsonb_build_object('mode', mode, 'ready', false);
  end if;

  return result || jsonb_build_object('ready', true, 'computedAt', computed);
end $$;

revoke all on function public.observer_insights(text) from public, anon, authenticated, service_role;
grant execute on function public.observer_insights(text) to authenticated;
comment on function public.observer_insights(text) is
  'Owner-gated music and podcast insights from the latest finalized private archive snapshot. Requires an explicit insights_readers entry.';

notify pgrst, 'reload schema';
commit;
