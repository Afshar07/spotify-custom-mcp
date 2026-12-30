create table listening_analytics.recording_metadata_backfill (
  spotify_uri text primary key check (spotify_uri ~ '^spotify:track:[A-Za-z0-9]{22}$'),
  priority bigint not null check (priority >= 0),
  outcome text not null default 'pending' check (outcome in ('pending','verified','unavailable','no_isrc','relinked')),
  checked_at timestamptz
);
create index recording_metadata_backfill_pending_idx on listening_analytics.recording_metadata_backfill (priority desc, spotify_uri) where outcome='pending';
alter table listening_analytics.recording_metadata_backfill enable row level security;
revoke all on table listening_analytics.recording_metadata_backfill from public, anon, authenticated;
comment on table listening_analytics.recording_metadata_backfill is 'Bounded one-time verification backlog for duplicate catalog entries. Never infer a verified ISRC from names.';
