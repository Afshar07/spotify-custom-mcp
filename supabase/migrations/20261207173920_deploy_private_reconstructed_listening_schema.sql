begin;
create table listening_analytics.analysis_runs (
 run_id text primary key check (run_id ~ '^[0-9a-f]{64}$'),
 algorithm_version text not null,
 analysis_scope text not null check (analysis_scope in ('restart_pilot','observer_snapshot')),
 inactivity_minutes integer not null check (inactivity_minutes in (5,15,30)),
 source_hashes text[] not null check (cardinality(source_hashes)>0),
 completed_at timestamptz not null default now()
);
create table listening_analytics.listening_sessions (
 run_id text not null references listening_analytics.analysis_runs,
 listening_session_id text not null check (listening_session_id ~ '^[0-9a-f]{64}$'),
 started_at timestamptz not null,
 last_active_at timestamptz not null check (last_active_at>=started_at),
 timezone_id text,
 primary key(run_id,listening_session_id)
);
create table listening_analytics.listening_session_captures (
 run_id text not null,
 listening_session_id text not null,
 capture_id text not null references listening_analytics.observer_sessions,
 primary key(run_id,listening_session_id,capture_id),
 foreign key(run_id,listening_session_id) references listening_analytics.listening_sessions
);
alter table listening_analytics.plays
 alter column source_id drop not null,
 add column reconstruction_run_id text,
 add column listening_session_id text,
 add column stable_play_id text check (stable_play_id ~ '^[0-9a-f]{64}$'),
 add column net_position_change_ms bigint,
 add column resumed_from_stable_play_id text,
 add column uncertain_previous_stable_play_id text,
 add constraint plays_run_session_fk foreign key(reconstruction_run_id,listening_session_id)
  references listening_analytics.listening_sessions(run_id,listening_session_id),
 add constraint plays_run_stable_unique unique(reconstruction_run_id,stable_play_id),
 add constraint plays_run_numeric_unique unique(reconstruction_run_id,play_id),
 drop constraint plays_check2,
 add constraint plays_source_shape check(
 (source_format='observer_ndjson' and analysis_version<>'' and started_at is not null and ended_at is not null
  and duration_basis='observer_estimate' and
   ((source_id is not null and session_id is not null and reconstruction_run_id is null
       and listening_session_id is null and stable_play_id is null)
    or (source_id is null and session_id is null and reconstruction_run_id is not null
       and listening_session_id is not null and stable_play_id is not null and net_position_change_ms is not null
       and first_event_seq is null and last_event_seq is null)))
 or
 (source_format='spotify_extended_history' and source_id is not null and session_id is null and analysis_version=''
  and source_member<>'' and first_event_seq is null and last_event_seq is null and ended_at is not null
  and duration_basis='spotify_reported' and reconstruction_run_id is null and listening_session_id is null and stable_play_id is null)
 );
alter table listening_analytics.plays
 add constraint plays_resume_fk foreign key (reconstruction_run_id,resumed_from_stable_play_id)
 references listening_analytics.plays(reconstruction_run_id,stable_play_id) deferrable initially deferred,
 add constraint plays_uncertain_previous_fk foreign key(reconstruction_run_id,uncertain_previous_stable_play_id)
 references listening_analytics.plays(reconstruction_run_id,stable_play_id) deferrable initially deferred;
create index plays_logical_session_idx on listening_analytics.plays(reconstruction_run_id,listening_session_id);

create table listening_analytics.reconstructed_play_events (
 run_id text not null,
 play_id bigint not null,
 capture_id text not null,
 seq integer not null,
 primary key(run_id,capture_id,seq),
 foreign key(run_id,play_id) references listening_analytics.plays(reconstruction_run_id,play_id),
 foreign key(capture_id,seq) references listening_analytics.observer_events(session_id,seq)
);
create index reconstructed_play_events_play on listening_analytics.reconstructed_play_events(play_id);
create table listening_analytics.supported_play_intervals (
 run_id text not null,
 play_id bigint not null,
 capture_id text not null,
 from_seq integer not null,
 to_seq integer not null,
 estimated_ms bigint not null check(estimated_ms>0),
 primary key(run_id,capture_id,from_seq,to_seq),
 foreign key(run_id,play_id) references listening_analytics.plays(reconstruction_run_id,play_id),
 foreign key(capture_id,from_seq) references listening_analytics.observer_events(session_id,seq),
 foreign key(capture_id,to_seq) references listening_analytics.observer_events(session_id,seq)
);
create index supported_play_intervals_play on listening_analytics.supported_play_intervals(play_id);
create table listening_analytics.uncertain_playback_intervals (
 run_id text not null references listening_analytics.analysis_runs,
 from_capture_id text not null, from_seq integer not null,
 to_capture_id text not null, to_seq integer not null,
 wall_ms bigint not null check(wall_ms>0),
 reason text not null check(reason in ('capture-gap','interrupted-evidence','receipt-clock','item-change','missing-position','position-clock-mismatch')),
 check ((reason='capture-gap') = (from_capture_id<>to_capture_id)),
 primary key(run_id,from_capture_id,from_seq,to_capture_id,to_seq),
 foreign key(from_capture_id,from_seq) references listening_analytics.observer_events(session_id,seq),
 foreign key(to_capture_id,to_seq) references listening_analytics.observer_events(session_id,seq)
);
create table listening_analytics.archive_imports (
 source_id bigint primary key references listening_analytics.source_files,
 expected_members jsonb not null check(jsonb_typeof(expected_members)='object'),
 completed_at timestamptz
);
do $$ declare t text; begin
 foreach t in array array['analysis_runs','listening_sessions','listening_session_captures','reconstructed_play_events','supported_play_intervals','uncertain_playback_intervals','archive_imports'] loop
  execute format('alter table listening_analytics.%I enable row level security',t);
 end loop;
end $$;

create view listening_analytics.spotify_history with (security_invoker=true) as
 select p.* from listening_analytics.plays p
 join listening_analytics.archive_imports a using(source_id)
 where p.source_format='spotify_extended_history' and a.completed_at is not null;
create view listening_analytics.reconstructed_session_overview with (security_invoker=true) as
 select s.*,r.analysis_scope,r.inactivity_minutes,r.algorithm_version,c.capture_count,
   (extract(epoch from s.last_active_at-s.started_at)*1000)::bigint as elapsed_ms,
   p.play_count,p.supported_ms,p.music_ms,p.podcast_ms,p.other_ms,
   p.podcast_net_position_ms
 from listening_analytics.listening_sessions s join listening_analytics.analysis_runs r using(run_id)
 cross join lateral (select count(*) as capture_count from listening_analytics.listening_session_captures c
    where c.run_id=s.run_id and c.listening_session_id=s.listening_session_id) c
 cross join lateral (select count(*) as play_count,coalesce(sum(listened_ms),0)::bigint as supported_ms,
   coalesce(sum(listened_ms) filter(where content_type='music'),0)::bigint as music_ms,
   coalesce(sum(listened_ms) filter(where content_type='podcast'),0)::bigint as podcast_ms,
   coalesce(sum(listened_ms) filter(where content_type not in ('music','podcast')),0)::bigint as other_ms,
   coalesce(sum(net_position_change_ms) filter(where content_type='podcast'),0)::bigint as podcast_net_position_ms
   from listening_analytics.plays p where p.reconstruction_run_id=s.run_id and p.listening_session_id=s.listening_session_id) p;
create view listening_analytics.reconstructed_run_overview with (security_invoker=true) as
 select r.*,s.session_count,s.play_count,s.supported_ms,s.podcast_net_position_ms,
   u.uncertain_within_capture_ms,u.excluded_capture_gap_ms
 from listening_analytics.analysis_runs r
 cross join lateral (select count(*) as session_count,coalesce(sum(play_count),0)::bigint as play_count,
   coalesce(sum(supported_ms),0)::bigint as supported_ms,coalesce(sum(podcast_net_position_ms),0)::bigint as podcast_net_position_ms
   from listening_analytics.reconstructed_session_overview s where s.run_id=r.run_id) s
 cross join lateral (select
   coalesce(sum(wall_ms) filter(where reason<>'capture-gap'),0)::bigint as uncertain_within_capture_ms,
   coalesce(sum(wall_ms) filter(where reason='capture-gap'),0)::bigint as excluded_capture_gap_ms
   from listening_analytics.uncertain_playback_intervals u where u.run_id=r.run_id) u;
revoke all on all tables in schema listening_analytics from public,anon,authenticated,service_role;
revoke all on all sequences in schema listening_analytics from public,anon,authenticated,service_role;
commit;
