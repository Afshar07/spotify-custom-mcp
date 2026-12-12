begin;

-- Partial index backing the latest per-media cutoff scan and the windowed
-- reported-row scan over a single finalized archive.
create index plays_archive_cutoff_idx on listening_analytics.plays(source_id, content_type, ended_at desc)
  where source_format = 'spotify_extended_history';

create function public.observer_dashboard(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  days integer := coalesce(p_days, 30);
  range_end timestamptz := now();
  range_start_date date;
  range_start timestamptz;
  arch_src bigint;
  music_cutoff timestamptz;
  podcast_cutoff timestamptz;
  sel_run text;
  run_at timestamptz;
  observed_through timestamptz;
  result jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from listening_analytics.insights_readers where user_id = auth.uid()
  ) then
    raise exception 'Insights not enabled for this account' using errcode = '42501';
  end if;

  if days not in (7, 30, 90) then
    raise exception 'Unsupported dashboard window' using errcode = '22023';
  end if;

  -- UTC calendar window: days-1 full days back plus today, up to now.
  range_start_date := (range_end at time zone 'UTC')::date - (days - 1);
  range_start := range_start_date::timestamp at time zone 'UTC';

  -- Latest finalized archive, selected once for both media cutoffs and reported rows.
  select a.source_id into arch_src
  from listening_analytics.archive_imports a
  where a.completed_at is not null
  order by a.completed_at desc, a.source_id desc
  limit 1;

  if arch_src is not null then
    select max(p.ended_at) into music_cutoff
    from listening_analytics.spotify_history p
    where p.source_id = arch_src and p.content_type = 'music';
    select max(p.ended_at) into podcast_cutoff
    from listening_analytics.spotify_history p
    where p.source_id = arch_src and p.content_type = 'podcast';
  end if;

  -- One latest observer_snapshot run at the 15-minute inactivity threshold.
  select r.run_id, r.completed_at into sel_run, run_at
  from listening_analytics.analysis_runs r
  where r.analysis_scope = 'observer_snapshot' and r.inactivity_minutes = 15
  order by r.completed_at desc, r.run_id desc
  limit 1;

  if sel_run is not null then
    -- Latest receipt across every capture the run was built from, including
    -- non-playing captures that never joined a listening session.
    select max(e.received_at) into observed_through
    from listening_analytics.analysis_runs r
    join listening_analytics.source_files sf
      on sf.source_format = 'observer_ndjson' and sf.sha256 = any(r.source_hashes)
    join listening_analytics.observer_sessions os on os.source_id = sf.source_id
    join listening_analytics.observer_events e on e.session_id = os.session_id
    where r.run_id = sel_run;
  end if;

  result := (
    with reported_daily as (
      -- Archive reported time, bucketed by the UTC playback end date.
      select (p.ended_at at time zone 'UTC')::date as day,
        coalesce(sum(p.listened_ms) filter (where p.content_type = 'music'), 0) as music_reported,
        coalesce(sum(p.listened_ms) filter (where p.content_type = 'podcast'), 0) as podcast_reported
      from listening_analytics.spotify_history p
      where p.source_id = arch_src
        and p.content_type in ('music', 'podcast')
        and p.ended_at >= range_start and p.ended_at <= range_end
      group by 1
    ), intervals as (
      -- Observer supported intervals. The wall clock is the client-posted time of
      -- both endpoints only; an endpoint without a posted time drops the interval.
      select spi.capture_id, spi.from_seq, spi.to_seq,
        pl.content_type, pl.spotify_uri, spi.estimated_ms,
        fe.posted_at as start_wall,
        te.posted_at as end_wall
      from listening_analytics.supported_play_intervals spi
      join listening_analytics.plays pl
        on pl.reconstruction_run_id = spi.run_id and pl.play_id = spi.play_id
      join listening_analytics.observer_events fe
        on fe.session_id = spi.capture_id and fe.seq = spi.from_seq
      join listening_analytics.observer_events te
        on te.session_id = spi.capture_id and te.seq = spi.to_seq
      where spi.run_id = sel_run
        and pl.content_type in ('music', 'podcast')
        and fe.posted_at is not null and te.posted_at is not null
    ), qualified as (
      -- Only time beyond what the archive already reports for that media:
      -- a posted start strictly after the matching per-media cutoff (or any, when absent).
      select i.*
      from intervals i
      where (i.content_type = 'music' and (music_cutoff is null or i.start_wall > music_cutoff))
         or (i.content_type = 'podcast' and (podcast_cutoff is null or i.start_wall > podcast_cutoff))
    ), bounded as (
      select q.*
      from qualified q
      where q.end_wall > q.start_wall
        and q.end_wall <= range_end
        and q.estimated_ms <= (extract(epoch from (q.end_wall - q.start_wall)) * 1000)::bigint
        and q.start_wall >= range_start
    ), ordered as (
      -- One observer cannot play two things at once, so any media overlap is
      -- ambiguous. Detected in O(n log n) with a running max of prior ends and
      -- the next row's start, using a fully deterministic ordering.
      select b.*,
        max(b.end_wall) over (
          order by b.start_wall, b.end_wall, b.capture_id, b.from_seq, b.to_seq
          rows between unbounded preceding and 1 preceding
        ) as prior_max_end,
        lead(b.start_wall) over (
          order by b.start_wall, b.end_wall, b.capture_id, b.from_seq, b.to_seq
        ) as next_start
      from bounded b
    ), distinct_intervals as (
      select o.capture_id, o.from_seq, o.to_seq, o.content_type, o.spotify_uri, o.estimated_ms, o.start_wall, o.end_wall
      from ordered o
      where not (
        (o.prior_max_end is not null and o.start_wall < o.prior_max_end)
        or (o.next_start is not null and o.next_start < o.end_wall)
      )
    ), estimated_daily as (
      select (d.end_wall at time zone 'UTC')::date as day,
        coalesce(sum(d.estimated_ms) filter (where d.content_type = 'music'), 0) as music_estimated,
        coalesce(sum(d.estimated_ms) filter (where d.content_type = 'podcast'), 0) as podcast_estimated
      from distinct_intervals d
      group by 1
    ), daily as (
      select coalesce(jsonb_agg(jsonb_build_object(
        'date', to_char(gd.day, 'YYYY-MM-DD'),
        'musicReportedMs', coalesce(r.music_reported, 0),
        'musicEstimatedMs', coalesce(e.music_estimated, 0),
        'podcastReportedMs', coalesce(r.podcast_reported, 0),
        'podcastEstimatedMs', coalesce(e.podcast_estimated, 0)
      ) order by gd.day), '[]'::jsonb) as arr
      from generate_series(0, days - 1) g(n)
      cross join lateral (select range_start_date + g.n as day) gd
      left join reported_daily r on r.day = gd.day
      left join estimated_daily e on e.day = gd.day
    ), reported_tracks as (
      select p.spotify_uri as uri, sum(p.listened_ms) as reported_ms
      from listening_analytics.spotify_history p
      where p.source_id = arch_src and p.content_type = 'music'
        and p.spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
        and p.ended_at >= range_start and p.ended_at <= range_end
      group by 1
    ), estimated_tracks as (
      select d.spotify_uri as uri, sum(d.estimated_ms) as estimated_ms
      from distinct_intervals d
      where d.content_type = 'music' and d.spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'
      group by 1
    ), combined as (
      select coalesce(r.uri, e.uri) as uri,
        coalesce(r.reported_ms, 0) as reported_ms,
        coalesce(e.estimated_ms, 0) as estimated_ms
      from reported_tracks r
      full join estimated_tracks e using (uri)
    ), ranked as (
      select c.uri, c.reported_ms, c.estimated_ms
      from combined c
      where c.reported_ms + c.estimated_ms > 0
      order by (c.reported_ms + c.estimated_ms) desc, c.uri
      limit 5
    ), labeled as (
      -- Labels come from the selected archive or the run's observations.
      -- The archive lookup is scoped to the selected source; the album name is
      -- not the artist, so only creator_name (never collection_name) is used.
      select r.uri, r.reported_ms, r.estimated_ms,
        coalesce(nullif(btrim(a.item_name), ''), nullif(btrim(o.item_name), '')) as title,
        coalesce(nullif(btrim(a.creator_name), ''), nullif(btrim(o.creator_name), '')) as artist
      from ranked r
      left join lateral (
        select h.item_name, h.creator_name
        from listening_analytics.spotify_history h
        where h.source_id = arch_src and h.spotify_uri = r.uri and h.content_type = 'music'
          and (nullif(btrim(h.item_name), '') is not null
               or nullif(btrim(h.creator_name), '') is not null)
        order by h.ended_at desc, h.play_id desc
        limit 1
      ) a on true
      left join lateral (
        select e.item_name, e.creator_name
        from listening_analytics.listening_session_captures c
        join listening_analytics.observer_events e on e.session_id = c.capture_id
        where c.run_id = sel_run and e.spotify_uri = r.uri
          and (nullif(btrim(e.item_name), '') is not null
               or nullif(btrim(e.creator_name), '') is not null)
        order by e.received_at desc
        limit 1
      ) o on true
    ), top_tracks as (
      select coalesce(jsonb_agg(jsonb_build_object(
        'uri', l.uri,
        'title', l.title,
        'artist', l.artist,
        'reportedMs', l.reported_ms,
        'estimatedMs', l.estimated_ms
      ) order by (l.reported_ms + l.estimated_ms) desc, l.uri), '[]'::jsonb) as arr
      from labeled l
    )
    select jsonb_build_object(
      'days', days,
      'asOf', range_end,
      'runAt', run_at,
      'observedThrough', observed_through,
      'musicCutoff', music_cutoff,
      'podcastCutoff', podcast_cutoff,
      'daily', (select arr from daily),
      'topTracks', (select arr from top_tracks)
    )
  );

  return result;
end $$;

revoke all on function public.observer_dashboard(integer) from public, anon, authenticated, service_role;
grant execute on function public.observer_dashboard(integer) to authenticated;
comment on function public.observer_dashboard(integer) is
  'Read-only owner-gated listening dashboard over the latest finalized archive and the latest observer_snapshot run (15-minute inactivity). Reported time comes from archive rows; estimated time comes from posted-wall-clock-attributed supported intervals beyond the per-media archive cutoff, with any-media overlaps excluded. Requires an explicit insights_readers entry.';

notify pgrst, 'reload schema';
commit;
