begin;

create or replace function public.observer_history_page(
  p_mode text, p_limit integer default 30, p_before_at timestamptz default null,
  p_before_key text default null, p_minutes integer default null,
  p_run text default null, p_session text default null
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  n integer := least(greatest(coalesce(p_limit,30),1),40);
  selected_run text;
  selected_source bigint;
  numeric_key bigint;
  result jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from listening_analytics.history_readers where user_id=auth.uid()
  ) then raise exception 'History not enabled for this account' using errcode='42501'; end if;

  if (p_before_at is null) <> (p_before_key is null) then
    raise exception 'Invalid history cursor' using errcode='22023';
  end if;
  if p_mode in ('archive','music','podcast','session_plays') and p_before_key is not null then
    if p_before_key !~ '^[0-9]{1,18}$' then raise exception 'Invalid history cursor' using errcode='22023'; end if;
    numeric_key := p_before_key::bigint;
  end if;

  if p_mode in ('archive','music','podcast') then
    -- Read a single finalized archive instead of pooling overlapping exports.
    -- A first page reads the latest finalized source; a continuation pins to the
    -- source identified by the cursor so a newly published archive cannot cross
    -- into (or double) this page.
    if p_before_key is null then
      select a.source_id into selected_source
      from listening_analytics.archive_imports a
      where a.completed_at is not null
      order by a.completed_at desc,a.source_id desc limit 1;
    else
      select p.source_id into selected_source
      from listening_analytics.plays p
      join listening_analytics.archive_imports a on a.source_id=p.source_id and a.completed_at is not null
      where p.play_id=numeric_key and p.source_format='spotify_extended_history' and p.ended_at=p_before_at;
      if selected_source is null then raise exception 'Invalid history cursor' using errcode='22023'; end if;
    end if;
    select coalesce(jsonb_agg(to_jsonb(x) order by x.at desc,x.numeric_order desc),'[]'::jsonb) into result from (
      select p.play_id as numeric_order,p.play_id::text as key,p.ended_at as at,
        p.item_name as title,coalesce(p.creator_name,p.collection_name) as subtitle,
        p.content_type as kind,p.spotify_uri as uri,p.listened_ms as listened_ms
      from listening_analytics.spotify_history p
      where p.source_id=selected_source
        and (p_mode='archive' or p.content_type=p_mode)
        and (p_before_at is null or (p.ended_at,p.play_id)<(p_before_at,numeric_key))
      order by p.ended_at desc,p.play_id desc limit n
    ) x;
  elsif p_mode='sessions' then
    if p_minutes is null or p_minutes not in (5,15,30) then
      raise exception 'Choose an inactivity threshold' using errcode='22023';
    end if;
    if p_before_key is not null and (p_before_key !~ '^[a-f0-9]{64}$' or p_run is null) then
      raise exception 'Invalid session cursor' using errcode='22023';
    end if;
    select r.run_id into selected_run
    from listening_analytics.analysis_runs r where analysis_scope='observer_snapshot'
      and inactivity_minutes=p_minutes and (p_run is null or r.run_id=p_run)
    order by r.completed_at desc,r.run_id desc limit 1;
    select coalesce(jsonb_agg(to_jsonb(x) order by x.at desc,x.key desc),'[]'::jsonb) into result from (
      select s.listening_session_id as key,s.started_at as at,s.daypart as title,
        s.content_mix as kind,null::text as subtitle,null::text as uri,s.supported_ms as listened_ms,
        s.run_id as run,s.listening_session_id as session,s.elapsed_ms,s.play_count,
        s.timezone_id as timezone,
        p.spotify_uri as featured_uri,
        coalesce(nullif(btrim(p.item_name),''),o.item_name,h.item_name) as featured_title,
        coalesce(nullif(btrim(o.creator_name),''),nullif(btrim(h.creator_name),''),
                 nullif(btrim(o.collection_name),''),nullif(btrim(h.collection_name),'')) as featured_subtitle
      from (
        select logical.*
        from listening_analytics.logical_session_history logical
        where logical.run_id=selected_run
          and (p_before_at is null or (logical.started_at,logical.listening_session_id)<(p_before_at,p_before_key))
        order by logical.started_at desc,logical.listening_session_id desc limit n
      ) s
      -- Pick one real play per displayed session without adding client requests.
      left join lateral (
        select pp.play_id,pp.item_name,pp.spotify_uri
        from listening_analytics.plays pp
        where pp.reconstruction_run_id=s.run_id and pp.listening_session_id=s.listening_session_id
          and ((pp.content_type='music' and pp.spotify_uri ~ '^spotify:track:[A-Za-z0-9]{22}$')
            or (pp.content_type='podcast' and pp.spotify_uri ~ '^spotify:episode:[A-Za-z0-9]{22}$'))
        order by pp.listened_ms desc,pp.started_at desc,pp.play_id desc limit 1
      ) p on true
      left join lateral (
        select ob.item_name,ob.creator_name,ob.collection_name
        from listening_analytics.reconstructed_play_events e
        join listening_analytics.observer_events ob on ob.session_id=e.capture_id and ob.seq=e.seq
        where e.play_id=p.play_id and ob.spotify_uri=p.spotify_uri
          and nullif(btrim(ob.item_name),'') is not null
        order by ob.received_at,e.capture_id,e.seq limit 1
      ) o on true
      left join lateral (
        select hp.item_name,hp.creator_name,hp.collection_name
        from listening_analytics.spotify_history hp
        where hp.spotify_uri=p.spotify_uri and nullif(btrim(hp.item_name),'') is not null
        order by hp.ended_at desc,hp.play_id desc limit 1
      ) h on coalesce(nullif(btrim(o.creator_name),''),nullif(btrim(o.collection_name),'')) is null
    ) x;
  elsif p_mode='session_plays' then
    if p_run is null or p_session is null or p_run !~ '^[a-f0-9]{64}$' or p_session !~ '^[a-f0-9]{64}$' then
      raise exception 'Invalid session' using errcode='22023';
    end if;
    select coalesce(jsonb_agg(to_jsonb(x) order by x.at desc,x.numeric_order desc),'[]'::jsonb) into result from (
      select p.play_id as numeric_order,p.play_id::text as key,p.started_at as at,
        coalesce(p.item_name,o.item_name,h.item_name) as title,
        coalesce(o.creator_name,h.creator_name,o.collection_name,h.collection_name) as subtitle,
        p.content_type as kind,p.spotify_uri as uri,p.listened_ms,
        (p.resumed_from_stable_play_id is not null) as resumed
      from (
        select pp.* from listening_analytics.plays pp
        join listening_analytics.analysis_runs r on r.run_id=pp.reconstruction_run_id and r.analysis_scope='observer_snapshot'
        where pp.reconstruction_run_id=p_run and pp.listening_session_id=p_session
          and (p_before_at is null or (pp.started_at,pp.play_id)<(p_before_at,numeric_key))
        order by pp.started_at desc,pp.play_id desc limit n
      ) p
      left join lateral (
        select ob.item_name,ob.creator_name,ob.collection_name
        from listening_analytics.reconstructed_play_events e
        join listening_analytics.observer_events ob on ob.session_id=e.capture_id and ob.seq=e.seq
        where e.play_id=p.play_id and ob.item_name is not null and ob.spotify_uri is not distinct from p.spotify_uri
        order by ob.received_at,e.capture_id,e.seq limit 1
      ) o on true
      left join lateral (
        select hp.item_name,hp.creator_name,hp.collection_name from listening_analytics.spotify_history hp
        where hp.spotify_uri=p.spotify_uri and hp.item_name is not null
        order by hp.ended_at desc,hp.play_id desc limit 1
      ) h on o.item_name is null
    ) x;
  else
    raise exception 'Unknown history mode' using errcode='22023';
  end if;
  return result;
end $$;

revoke all on function public.observer_history_page(text,integer,timestamptz,text,integer,text,text) from public,anon,authenticated,service_role;
grant execute on function public.observer_history_page(text,integer,timestamptz,text,integer,text,text) to authenticated;
comment on function public.observer_history_page(text,integer,timestamptz,text,integer,text,text) is
  'Read-only, bounded Observer History pages. Archive/music/podcast pages read only the latest finalized archive and pin continuations to the cursor source. Session rows may contain optional featured media. Requires a Supabase JWT and explicit owner allowlist membership.';
notify pgrst, 'reload schema';
commit;
