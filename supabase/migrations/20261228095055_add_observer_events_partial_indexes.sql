begin;

-- Partial composite index supporting URI-first lateral lookups in public.observer_dashboard.
create index observer_events_uri_received_idx
  on listening_analytics.observer_events (spotify_uri, received_at desc, seq desc)
  where spotify_uri is not null;

-- Partial composite index supporting capture-scoped URI lookups in public.observer_drive_profile.
create index observer_events_session_uri_received_idx
  on listening_analytics.observer_events (session_id, spotify_uri, received_at desc, seq desc)
  where spotify_uri is not null;

-- Composite index supporting max(received_at) lookups per capture for observed_through in public.observer_dashboard.
create index observer_events_session_received_idx
  on listening_analytics.observer_events (session_id, received_at desc);

commit;
