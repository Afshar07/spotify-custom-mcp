create table listening_analytics.recording_metadata (
  spotify_uri text primary key check (spotify_uri ~ '^spotify:track:[A-Za-z0-9]{22}$'),
  isrc text not null check (isrc ~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$'),
  duration_ms integer not null check (duration_ms > 0),
  verified_at timestamptz not null default now()
);
alter table listening_analytics.recording_metadata enable row level security;
revoke all on table listening_analytics.recording_metadata from public, anon, authenticated;
comment on table listening_analytics.recording_metadata is 'Exact, independently verified Spotify catalog recording metadata. Never stores inferred ISRC values or rewrites listening events.';
