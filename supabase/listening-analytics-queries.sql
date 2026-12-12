-- Run in the existing Supabase project's SQL Editor, as the project owner.

-- Latest Observer snapshot per inactivity threshold (one row per threshold).
-- Choose one threshold for comparisons; do not sum across thresholds or
-- revisions: each threshold is a different interpretation of the same captures.
-- This excludes the two-capture restart pilot.
with latest_run as (
  select distinct on (inactivity_minutes) run_id, inactivity_minutes
  from listening_analytics.analysis_runs
  where analysis_scope = 'observer_snapshot'
  order by inactivity_minutes, completed_at desc, run_id desc
)
select o.inactivity_minutes, o.session_count, o.play_count,
       round(o.supported_ms / 60000.0, 1) as supported_minutes,
       round(o.uncertain_within_capture_ms / 60000.0, 1) as uncertain_minutes,
       round(o.excluded_capture_gap_ms / 60000.0, 1) as excluded_gap_minutes
from latest_run lr
join listening_analytics.reconstructed_run_overview o using (run_id)
order by o.inactivity_minutes;

-- Morning or afternoon listening, by media type, from the LATEST run at one
-- chosen inactivity threshold. The 15 here is an example, not the production
-- default; pick a single threshold and this uses its latest revision.
with chosen as (
  select run_id from listening_analytics.analysis_runs
  where analysis_scope = 'observer_snapshot' and inactivity_minutes = 15
  order by completed_at desc, run_id desc limit 1
)
select daypart, content_mix, count(*) as sessions,
       round(sum(music_ms) / 60000.0, 1) as music_minutes,
       round(sum(podcast_ms) / 60000.0, 1) as podcast_minutes
from listening_analytics.logical_session_history join chosen using (run_id)
group by daypart, content_mix order by daypart, content_mix;

-- Archive records from the LATEST finalized archive only, so overlapping
-- exports are not pooled. Archive records preserve Spotify's reported duration;
-- this is a separate signal from reconstructed Observer estimates. The archive
-- has UTC end timestamps but no original local timezone or measured start.
with latest_archive as (
  select source_id from listening_analytics.archive_imports
  where completed_at is not null
  order by completed_at desc, source_id desc limit 1
)
select p.content_type, count(*) as plays,
       round(sum(p.listened_ms) / 3600000.0, 2) as reported_hours,
       min(p.ended_at) as first_end_utc, max(p.ended_at) as last_end_utc
from listening_analytics.spotify_history p
join latest_archive la on p.source_id = la.source_id
group by p.content_type order by plays desc;

-- Audit a resume and trace both sides back to exact NDJSON source lines.
select run_id, stable_play_id, resumed_from_stable_play_id,
       capture_id, seq, source_line, posted_at, object_path
from listening_analytics.reconstructed_play_provenance
where resumed_from_stable_play_id is not null
order by run_id,stable_play_id,posted_at,seq;
