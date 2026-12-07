begin;
alter table listening_analytics.observer_sessions
 add column started_at_source text,
 add column ended_at_source text;
alter table listening_analytics.observer_events
 add column received_at_source text,
 add column posted_at_source_ms bigint;
alter table listening_analytics.plays rename column media_kind to content_type;
alter table listening_analytics.plays
 add column reported_timestamp_source text,
 add column country_code text,
 add column offline boolean,
 add column offline_timestamp_raw bigint,
 add column private_session boolean,
 add column play_outcome text check (play_outcome in ('completed','skipped','unknown')),
 add column item_duration_ms bigint,
 add column start_position_ms bigint,
 add column end_position_ms bigint,
 add constraint plays_session_version_id_unique unique (session_id, analysis_version, play_id);
create table listening_analytics.observer_event_play_links (
 session_id text not null,
 seq integer not null,
 analysis_version text not null check (analysis_version <> ''),
 play_id bigint not null,
 primary key (session_id, seq, analysis_version),
 foreign key (session_id, seq) references listening_analytics.observer_events (session_id, seq),
 foreign key (session_id, analysis_version, play_id) references listening_analytics.plays (session_id, analysis_version, play_id)
);
create index observer_event_play_links_play_idx on listening_analytics.observer_event_play_links(play_id);
alter table listening_analytics.observer_event_play_links enable row level security;
revoke all on listening_analytics.observer_event_play_links from public, anon, authenticated, service_role;
create view listening_analytics.observer_events_with_play with (security_invoker = true) as
 select e.*, l.analysis_version, l.play_id
 from listening_analytics.observer_events e
 left join listening_analytics.observer_event_play_links l using (session_id, seq);
revoke all on listening_analytics.observer_events_with_play from public, anon, authenticated, service_role;

create function listening_analytics.reject_observer_event_mutation() returns trigger
 language plpgsql set search_path = '' as $$
 begin
   raise exception 'Observer events are append-only; reanalysis must use the versioned link table' using errcode = '55000';
 end $$;
revoke all on function listening_analytics.reject_observer_event_mutation() from public, anon, authenticated, service_role;
create trigger immutable_observer_events
 before update or delete or truncate on listening_analytics.observer_events
 for each statement execute function listening_analytics.reject_observer_event_mutation();

create or replace view listening_analytics.session_overview with (security_invoker = true) as
select s.session_id, s.started_at, s.ended_at, s.zone_id, s.start_offset_minutes, local.local_started_at,
       extract(hour from local.local_started_at)::integer as local_start_hour,
       case
         when local.local_started_at is null then 'unknown'
         when local.local_started_at::time < time '05:00' then 'night'
         when local.local_started_at::time < time '11:00' then 'morning'
         when local.local_started_at::time < time '14:00' then 'midday'
         when local.local_started_at::time < time '18:00' then 'afternoon'
         when local.local_started_at::time < time '22:00' then 'evening'
         else 'night'
       end as daypart,
       case when s.ended_at >= s.started_at
         then (extract(epoch from s.ended_at - s.started_at) * 1000)::bigint end as session_duration_ms,
       s.end_reason, s.declared_event_count
from listening_analytics.observer_sessions s
left join lateral (select n.name from pg_catalog.pg_timezone_names n where n.name = s.zone_id) zone on true
cross join lateral (select case
  when zone.name is not null then s.started_at at time zone zone.name
  else (s.started_at at time zone 'UTC') + (s.start_offset_minutes * interval '1 minute')
end as local_started_at) local;

comment on view listening_analytics.observer_events_with_play is 'Optional play_id; when comparing analysis versions, filter by analysis_version or join the links for the desired version.';
comment on column listening_analytics.plays.offline_timestamp_raw is 'Original Spotify numeric value; export includes seconds and milliseconds.';
comment on column listening_analytics.plays.play_outcome is 'Derived Observer outcome; distinct from the archive reported skipped flag.';
commit;
