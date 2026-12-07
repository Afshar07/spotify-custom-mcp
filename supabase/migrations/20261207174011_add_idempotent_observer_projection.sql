begin;
create function listening_analytics.ingest_capture(c jsonb) returns integer
language plpgsql set search_path = '' as $$
declare src bigint; cap text:=c->'session'->>'session_id'; expected integer:=jsonb_array_length(c->'events');
begin
 if cap is null or expected is null then raise exception 'Missing Observer capture'; end if;
 insert into listening_analytics.source_files(source_format,bucket,object_path,sha256)
 values ('observer_ndjson','observer-captures',c->>'path',c->>'sha')
 on conflict(source_format,sha256) do nothing;
 select source_id into strict src from listening_analytics.source_files where source_format='observer_ndjson' and sha256=c->>'sha' and object_path=c->>'path';
 insert into listening_analytics.observer_sessions
 (session_id,source_id,contract_version,started_at,ended_at,zone_id,start_offset_minutes,started_at_source,ended_at_source,
  end_reason,declared_event_count,observer_version,observer_build,spotify_version,spotify_build,
  device_manufacturer,device_model,android_release,android_sdk,duration_unit,position_unit)
 select x.session_id,src,x.contract_version,x.started_at,x.ended_at,x.zone_id,x.start_offset_minutes,x.started_at_source,x.ended_at_source,
  x.end_reason,x.declared_event_count,x.observer_version,x.observer_build,x.spotify_version,x.spotify_build,
  x.device_manufacturer,x.device_model,x.android_release,x.android_sdk,x.duration_unit,x.position_unit
 from jsonb_populate_record(null::listening_analytics.observer_sessions,c->'session') x
 on conflict(session_id) do nothing;
 if not exists(select 1 from listening_analytics.observer_sessions s where s.session_id=cap and s.source_id=src
 and (s.declared_event_count is null or s.declared_event_count=expected)) then raise exception 'Capture provenance mismatch'; end if;
 insert into listening_analytics.observer_events 
 (session_id,seq,source_line,event_type,received_at,posted_at,delivery_latency_ms,spotify_uri,item_name,creator_name,collection_name,
  album_uri,item_duration_ms,is_playing,position_ms,received_at_source,posted_at_source_ms)
 select cap,e.seq,e.source_line,e.event_type,e.received_at,e.posted_at,e.delivery_latency_ms,e.spotify_uri,e.item_name,e.creator_name,
  e.collection_name,e.album_uri,e.item_duration_ms,e.is_playing,e.position_ms,e.received_at_source,e.posted_at_source_ms
 from jsonb_populate_recordset(null::listening_analytics.observer_events,c->'events') e
 on conflict(session_id,seq) do nothing;
 if expected<>(select count(*) from listening_analytics.observer_events where session_id=cap) or exists (
  select 1 from jsonb_populate_recordset(null::listening_analytics.observer_events,c->'events') x
  left join listening_analytics.observer_events e on e.session_id=cap and e.seq=x.seq
  where e.seq is null or (to_jsonb(e)-'session_id') is distinct from (to_jsonb(x)-'session_id')
 ) then raise exception 'Observer event parity failed'; end if;
 return expected;
end $$;

create function listening_analytics.publish_observer_run(doc jsonb) returns bigint
language plpgsql set search_path = '' as $$
declare r text:=doc->>'runId'; ver text:=doc->>'version'; hashes text[]:=array(select jsonb_array_elements_text(doc->'hashes'));
begin
 if cardinality(hashes)<>(select count(*) from listening_analytics.source_files where source_format='observer_ndjson' and sha256=any(hashes))
 then raise exception 'Run sources have not been ingested'; end if;
 insert into listening_analytics.analysis_runs(run_id,algorithm_version,analysis_scope,inactivity_minutes,source_hashes)
 values(r,ver,doc->>'scope',(doc->>'minutes')::integer,hashes)
 on conflict(run_id) do nothing;
 if not exists(select 1 from listening_analytics.analysis_runs a where a.run_id=r and a.algorithm_version=ver
 and a.source_hashes=hashes and a.analysis_scope=doc->>'scope' and a.inactivity_minutes=(doc->>'minutes')::integer)
 then raise exception 'Run metadata mismatch'; end if;
 insert into listening_analytics.listening_sessions(run_id,listening_session_id,started_at,last_active_at,timezone_id)
 select r,s.listening_session_id,s.started_at,s.last_active_at,s.timezone_id
 from jsonb_populate_recordset(null::listening_analytics.listening_sessions,doc->'sessions') s
 on conflict(run_id,listening_session_id) do nothing;
 insert into listening_analytics.listening_session_captures(run_id,listening_session_id,capture_id)
 select r,m.listening_session_id,m.capture_id
 from jsonb_populate_recordset(null::listening_analytics.listening_session_captures,doc->'members') m
 on conflict(run_id,listening_session_id,capture_id) do nothing;
 insert into listening_analytics.plays
 (source_format,source_record_number,analysis_version,started_at,ended_at,listened_ms,duration_basis,content_type,
  spotify_uri,reconstruction_run_id,listening_session_id,stable_play_id,net_position_change_ms,
  resumed_from_stable_play_id,uncertain_previous_stable_play_id)
 select 'observer_ndjson',p.source_record_number,ver,p.started_at,p.ended_at,p.listened_ms,'observer_estimate',
  p.content_type,p.spotify_uri,r,p.listening_session_id,p.stable_play_id,p.net_position_change_ms,
  p.resumed_from_stable_play_id,p.uncertain_previous_stable_play_id
 from jsonb_populate_recordset(null::listening_analytics.plays,doc->'plays') p
 on conflict(reconstruction_run_id,stable_play_id) do nothing;
 insert into listening_analytics.reconstructed_play_events(run_id,play_id,capture_id,seq)
 select r,p.play_id,x.capture_id,x.seq
 from jsonb_to_recordset(doc->'links') x(stable_play_id text,capture_id text,seq integer)
 join listening_analytics.plays p on p.reconstruction_run_id=r and p.stable_play_id=x.stable_play_id
 on conflict(run_id,capture_id,seq) do nothing;
 insert into listening_analytics.supported_play_intervals(run_id,play_id,capture_id,from_seq,to_seq,estimated_ms)
 select r,p.play_id,x.capture_id,x.from_seq,x.to_seq,x.estimated_ms
 from jsonb_to_recordset(doc->'supported') x(stable_play_id text,capture_id text,from_seq integer,to_seq integer,estimated_ms bigint)
 join listening_analytics.plays p on p.reconstruction_run_id=r and p.stable_play_id=x.stable_play_id
 on conflict(run_id,capture_id,from_seq,to_seq) do nothing;
 insert into listening_analytics.uncertain_playback_intervals(run_id,from_capture_id,from_seq,to_capture_id,to_seq,wall_ms,reason)
 select r,x.from_capture_id,x.from_seq,x.to_capture_id,x.to_seq,x.wall_ms,x.reason
 from jsonb_populate_recordset(null::listening_analytics.uncertain_playback_intervals,doc->'uncertain') x
 on conflict(run_id,from_capture_id,from_seq,to_capture_id,to_seq) do nothing;
 if jsonb_array_length(doc->'sessions')<>(select count(*) from listening_analytics.listening_sessions where run_id=r)
 or jsonb_array_length(doc->'members')<>(select count(*) from listening_analytics.listening_session_captures where run_id=r)
 or jsonb_array_length(doc->'plays')<>(select count(*) from listening_analytics.plays where reconstruction_run_id=r)
 or jsonb_array_length(doc->'links')<>(select count(*) from listening_analytics.reconstructed_play_events where run_id=r)
 or jsonb_array_length(doc->'supported')<>(select count(*) from listening_analytics.supported_play_intervals where run_id=r)
 or jsonb_array_length(doc->'uncertain')<>(select count(*) from listening_analytics.uncertain_playback_intervals where run_id=r)
 or exists (
  select 1 from listening_analytics.plays p
  where p.reconstruction_run_id=r and p.listened_ms<>coalesce(
   (select sum(s.estimated_ms) from listening_analytics.supported_play_intervals s where s.run_id=r and s.play_id=p.play_id),0)
 )
 or exists (
  select 1 from listening_analytics.reconstructed_play_events e join listening_analytics.plays p on p.play_id=e.play_id
  left join listening_analytics.listening_session_captures c on c.run_id=r and c.listening_session_id=p.listening_session_id and c.capture_id=e.capture_id
  where e.run_id=r and c.capture_id is null
 )
 or exists (
  select 1 from jsonb_to_recordset(doc->'links') x(stable_play_id text,capture_id text,seq integer)
  left join listening_analytics.reconstructed_play_events e on e.run_id=r and e.capture_id=x.capture_id and e.seq=x.seq
  left join listening_analytics.plays p on p.play_id=e.play_id
  where p.stable_play_id is distinct from x.stable_play_id
 )
 then raise exception 'Run projection or provenance mismatch'; end if;
 return (select count(*) from listening_analytics.plays where reconstruction_run_id=r);
end $$;

revoke all on function listening_analytics.ingest_capture(jsonb) from public,anon,authenticated,service_role;
revoke all on function listening_analytics.publish_observer_run(jsonb) from public,anon,authenticated,service_role;
commit;
