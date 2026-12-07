-- Run in the existing Supabase project's SQL Editor, as the project owner.

-- Compare the current Observer snapshot at every candidate threshold. Do not
-- sum across inactivity settings: they are different interpretations of the
-- same captures. This excludes the two-capture restart pilot.
select inactivity_minutes, session_count, play_count,
       round(supported_ms / 60000.0, 1) as supported_minutes,
       round(uncertain_within_capture_ms / 60000.0, 1) as uncertain_minutes,
       round(excluded_capture_gap_ms / 60000.0, 1) as excluded_gap_minutes
from listening_analytics.reconstructed_run_overview
where analysis_scope = 'observer_snapshot'
order by completed_at desc, inactivity_minutes;

-- Morning or afternoon listening, by media type. Choose one threshold and
-- one revision. The 15 here is an example, not the production default.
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

-- Archive records preserve Spotify's reported duration; this is a separate
-- signal from reconstructed Observer estimates. The archive has UTC end
-- timestamps but no original local timezone or measured start.
select content_type, count(*) as plays,
       round(sum(listened_ms) / 3600000.0, 2) as reported_hours,
       min(ended_at) as first_end_utc, max(ended_at) as last_end_utc
from listening_analytics.spotify_history
group by content_type order by plays desc;

-- Audit a resume and trace both sides back to exact NDJSON source lines.
select run_id, stable_play_id, resumed_from_stable_play_id,
       capture_id, seq, source_line, posted_at, object_path
from listening_analytics.reconstructed_play_provenance
where resumed_from_stable_play_id is not null
order by run_id,stable_play_id,posted_at,seq;
