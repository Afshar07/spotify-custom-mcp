begin;

create schema listening_analytics;
revoke all on schema listening_analytics from public, anon, authenticated, service_role;
alter default privileges in schema listening_analytics revoke all on tables from public, anon, authenticated, service_role;
alter default privileges in schema listening_analytics revoke all on sequences from public, anon, authenticated, service_role;

create table listening_analytics.source_files (
  source_id bigint generated always as identity primary key,
  source_format text not null check (source_format in ('observer_ndjson','spotify_extended_history')),
  bucket text not null,
  object_path text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  imported_at timestamptz not null default now(),
  unique (source_format, sha256),
  unique (source_id, source_format)
);

create table listening_analytics.observer_sessions (
  session_id text primary key,
  source_id bigint not null unique,
  source_format text generated always as ('observer_ndjson'::text) stored,
  foreign key (source_id, source_format) references listening_analytics.source_files (source_id, source_format),
  contract_version integer not null check (contract_version > 0),
  started_at timestamptz not null,
  zone_id text,
  start_offset_minutes smallint check (start_offset_minutes between -840 and 840),
  ended_at timestamptz,
  end_reason text,
  declared_event_count integer check (declared_event_count >= 0),
  observer_version text,
  observer_build integer,
  spotify_version text,
  spotify_build bigint,
  device_manufacturer text,
  device_model text,
  android_release text,
  android_sdk integer,
  duration_unit text,
  position_unit text,
  check (ended_at is not null or (end_reason is null and declared_event_count is null))
);

create table listening_analytics.observer_events (
  session_id text not null references listening_analytics.observer_sessions,
  seq integer not null check (seq > 0),
  source_line integer not null check (source_line > 1),
  event_type text not null check (event_type <> ''),
  received_at timestamptz not null,
  posted_at timestamptz,
  delivery_latency_ms bigint,
  spotify_uri text,
  item_name text,
  creator_name text,
  collection_name text,
  album_uri text,
  item_duration_ms bigint,
  is_playing boolean,
  position_ms bigint,
  primary key (session_id, seq),
  unique (session_id, source_line)
);
create index observer_events_type_time_idx on listening_analytics.observer_events (event_type, received_at desc);

create table listening_analytics.plays (
  play_id bigint generated always as identity primary key,
  source_id bigint not null,
  source_format text not null,
  foreign key (source_id, source_format) references listening_analytics.source_files (source_id, source_format),
  source_member text not null default '',
  source_record_number integer not null check (source_record_number > 0),
  analysis_version text not null default '',
  session_id text references listening_analytics.observer_sessions,
  first_event_seq integer,
  last_event_seq integer,
  foreign key (session_id, first_event_seq) references listening_analytics.observer_events (session_id, seq),
  foreign key (session_id, last_event_seq) references listening_analytics.observer_events (session_id, seq),
  started_at timestamptz,
  ended_at timestamptz,
  listened_ms bigint not null check (listened_ms >= 0),
  duration_basis text not null,
  media_kind text not null check (media_kind in ('music','podcast','audiobook','unknown')),
  spotify_uri text,
  item_name text,
  creator_name text,
  collection_name text,
  platform text,
  reason_start text,
  reason_end text,
  shuffle boolean,
  skipped boolean,
  unique (source_id, source_member, source_record_number, analysis_version),
  check (first_event_seq <= last_event_seq),
  check (started_at <= ended_at),
  check (
    (source_format = 'observer_ndjson' and session_id is not null and analysis_version <> ''
      and started_at is not null and ended_at is not null and duration_basis = 'observer_estimate')
    or
    (source_format = 'spotify_extended_history' and session_id is null and analysis_version = ''
      and source_member <> '' and first_event_seq is null and last_event_seq is null
      and ended_at is not null and duration_basis = 'spotify_reported')
  )
);
create index plays_kind_end_idx on listening_analytics.plays (media_kind, ended_at desc);
create index plays_uri_idx on listening_analytics.plays (spotify_uri, ended_at desc) where spotify_uri is not null;
create index plays_session_version_idx on listening_analytics.plays (session_id, analysis_version) where session_id is not null;
create index observer_sessions_started_idx on listening_analytics.observer_sessions (started_at desc);

create view listening_analytics.session_overview with (security_invoker = true) as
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
cross join lateral (select (s.started_at at time zone 'UTC') +
  (s.start_offset_minutes * interval '1 minute') as local_started_at) local;

create view listening_analytics.session_listening with (security_invoker = true) as
select session_id, analysis_version, count(*) as play_count,
       sum(listened_ms)::bigint as listened_ms,
       coalesce(sum(listened_ms) filter (where media_kind = 'music'),0)::bigint as music_ms,
       coalesce(sum(listened_ms) filter (where media_kind = 'podcast'),0)::bigint as podcast_ms,
       coalesce(sum(listened_ms) filter (where media_kind = 'audiobook'),0)::bigint as audiobook_ms,
       coalesce(sum(listened_ms) filter (where media_kind = 'unknown'),0)::bigint as unknown_ms,
       case
         when count(distinct media_kind) filter (where media_kind <> 'unknown') > 1 then 'mixed'
         else coalesce(min(media_kind) filter (where media_kind <> 'unknown'), 'unknown')
       end as observed_content_kind
from listening_analytics.plays
where source_format = 'observer_ndjson'
group by session_id, analysis_version;

alter table listening_analytics.source_files enable row level security;
alter table listening_analytics.observer_sessions enable row level security;
alter table listening_analytics.observer_events enable row level security;
alter table listening_analytics.plays enable row level security;
revoke all on all tables in schema listening_analytics from public, anon, authenticated, service_role;
revoke all on all sequences in schema listening_analytics from public, anon, authenticated, service_role;

comment on table listening_analytics.source_files is 'Private Storage provenance; source bytes remain in Storage.';
comment on table listening_analytics.observer_events is 'Observer broadcast evidence (not completed plays). Raw extra fields remain at the recorded Storage file and line.';
comment on column listening_analytics.observer_sessions.started_at is 'Start of Observer capture, not necessarily the start of music playback.';
comment on column listening_analytics.observer_sessions.start_offset_minutes is 'Offset from original started_at string at capture time; absent offsets stay unknown.';
comment on column listening_analytics.plays.source_record_number is 'Archive member record ordinal, or derived play ordinal within an Observer capture and analysis version.';
comment on view listening_analytics.session_listening is 'Derived listening duration, separate from elapsed capture time. Grouped per analysis version; do not sum across versions or combine with overlapping archive rows.';
commit;
