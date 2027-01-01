## Observer 0.7.7

- Session Flow now uses the current on-device capture when available, not just Spotify's recently-played list. Recent skips and completed listens inform session-only ranking.
- The picker indicates whether it is using local Observer context or Spotify history as a fallback.
- In the foreground, an untouched batch refreshes after a track transition (debounced, at most once per 30 seconds). Edited selections, queued tracks, and queue rechecks stay intact; Refresh gets a new list.
- No new polling, background service, database, or raw capture upload. Existing recording and backup behavior remains unchanged.
