begin;
alter table listening_analytics.observer_sessions
  add constraint observer_sessions_id_source_unique unique (session_id, source_id);
alter table listening_analytics.plays
  add constraint observer_plays_match_session_source
  foreign key (session_id, source_id) references listening_analytics.observer_sessions (session_id, source_id);
commit;
