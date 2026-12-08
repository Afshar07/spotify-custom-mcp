begin;
create table listening_analytics.insights_snapshot (
  source_id bigint primary key references listening_analytics.source_files,
  computed_at timestamptz not null default now(),
  overview jsonb not null,
  favorites jsonb not null
);
alter table listening_analytics.insights_snapshot enable row level security;
revoke all on listening_analytics.insights_snapshot from public, anon, authenticated, service_role;
comment on table listening_analytics.insights_snapshot is
  'Private precomputed Insights payloads for the latest finalized archive. Refreshed by finish_archive; no direct client access.';

create function listening_analytics.refresh_observer_insights()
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
      select max(ended_at) as cutoff from music
    ), seen as (
      select spotify_uri, min(ended_at) as first_end
      from music
      where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
      group by spotify_uri
    ), classified as (
      select
        case
          when m.spotify_uri is null or m.spotify_uri !~ '^spotify:track:[A-Za-z0-9]+$' then 'unknown'
          when m.ended_at = s.first_end then 'first'
          else 'previous'
        end as cohort,
        extract(year from m.ended_at at time zone 'UTC')::integer as yr,
        m.listened_ms
      from music m
      left join seen s using (spotify_uri)
    ), totals as (
      select cohort, count(*) as records,
        count(*) filter (where listened_ms >= 30000) as sustained,
        sum(listened_ms) as ms
      from classified
      group by cohort
    ), all_totals as (
      select count(*) as records,
        count(distinct spotify_uri) filter (where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$') as tracks,
        sum(listened_ms) as ms
      from music
    ), years as (
      select yr,
        count(*) filter (where cohort = 'first') as first_records,
        count(*) filter (where cohort = 'previous') as previous_records,
        count(*) filter (where cohort = 'unknown') as unknown_records,
        round(100.0 * sum(listened_ms) filter (where cohort = 'first') / nullif(sum(listened_ms), 0), 2) as first_duration_pct
      from classified
      group by yr
      order by yr
    )
    select jsonb_build_object(
      'mode', 'overview',
      'archiveCutoff', (select cutoff from coverage),
      'musicRecords', (select records from all_totals),
      'musicHours', round((select ms from all_totals) / 3600000.0, 1),
      'tracks', (select tracks from all_totals),
      'cohorts', (
        select jsonb_object_agg(cohort, jsonb_build_object(
          'records', records,
          'sustainedRecords', sustained,
          'minutes', round(ms / 60000.0, 1),
          'recordPct', round(100.0 * records / nullif((select records from all_totals), 0), 2),
          'sustainedPct', round(100.0 * sustained / nullif((select sum(sustained) from totals), 0), 2),
          'durationPct', round(100.0 * ms / nullif((select ms from all_totals), 0), 2)
        ))
        from totals
      ),
      'years', (select coalesce(jsonb_agg(to_jsonb(y)), '[]'::jsonb) from years y)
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
      select spotify_uri,
        max(ended_at) as last_record,
        max(ended_at) filter (where listened_ms >= 30000) as last_sustained_record,
        count(*) filter (where listened_ms >= 30000) as sustained_records,
        count(distinct (ended_at at time zone 'UTC')::date)
          filter (where listened_ms >= 30000) as sustained_days,
        sum(listened_ms) filter (where listened_ms >= 30000) as sustained_ms
      from music
      where spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
      group by spotify_uri
    ), shortlist as (
      select t.*, c.cutoff
      from track_history t
      cross join coverage c
      where t.sustained_records >= 5 and t.sustained_days >= 3
        and t.last_record <= c.cutoff - interval '4320 hours'
      order by t.sustained_days desc, t.sustained_ms desc, t.spotify_uri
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
          'sustainedDays', s.sustained_days,
          'sustainedRecords', s.sustained_records,
          'sustainedMinutes', round(s.sustained_ms / 60000.0, 1),
          'lastRecordAt', s.last_record,
          'lastSustainedAt', s.last_sustained_record,
          'dormantDays', floor(extract(epoch from (s.cutoff - s.last_record)) / 86400)::integer
        ) order by s.sustained_days desc, s.sustained_ms desc, s.spotify_uri), '[]'::jsonb)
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

create or replace function public.observer_insights(p_mode text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  mode text := lower(coalesce(p_mode, ''));
  src bigint;
  computed timestamptz;
  result jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from listening_analytics.insights_readers where user_id = auth.uid()
  ) then
    raise exception 'Insights not enabled for this account' using errcode = '42501';
  end if;

  if mode not in ('overview', 'forgotten_favorites') then
    raise exception 'Unknown insights mode' using errcode = '22023';
  end if;

  select s.source_id, s.computed_at into src, computed
  from listening_analytics.insights_snapshot s
  join (
    select source_id
    from listening_analytics.archive_imports
    where completed_at is not null
    order by completed_at desc, source_id desc
    limit 1
  ) latest using (source_id)
  limit 1;

  if src is null then
    return jsonb_build_object('mode', mode, 'ready', false);
  end if;

  select case mode when 'overview' then overview else favorites end into result
  from listening_analytics.insights_snapshot
  where source_id = src;

  return result || jsonb_build_object('ready', true, 'computedAt', computed);
end $$;

revoke all on function public.observer_insights(text) from public, anon, authenticated, service_role;
grant execute on function public.observer_insights(text) to authenticated;
comment on function public.observer_insights(text) is
  'Read-only owner-gated listening insights from the private snapshot. Requires an explicit insights_readers entry; separate from History access.';

create or replace function listening_analytics.finish_archive(src bigint) returns bigint
language plpgsql set search_path='' as $$
declare manifest jsonb; total bigint;
begin
 select expected_members into strict manifest from listening_analytics.archive_imports where source_id=src for update;
 if exists(
   select 1 from jsonb_each_text(manifest) m
   full join (select source_member,count(*) as n,min(source_record_number) as first,max(source_record_number) as last
     from listening_analytics.plays where source_id=src and source_format='spotify_extended_history' group by source_member) p
     on p.source_member=m.key
   where m.key is null or p.source_member is null or p.n<>m.value::integer or p.first<>1 or p.last<>m.value::integer
 ) then raise exception 'Archive is not complete'; end if;
 select sum(value::bigint) into total from jsonb_each_text(manifest);
 update listening_analytics.archive_imports set completed_at=coalesce(completed_at,now()) where source_id=src;
 perform listening_analytics.refresh_observer_insights();
 return total;
end $$;

revoke all on function listening_analytics.finish_archive(bigint) from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';
commit;
