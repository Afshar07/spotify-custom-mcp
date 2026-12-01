package com.afshar.spotifysessionobserver

/**
 * Versioned, language-neutral shape of the exported session file.
 *
 * The file is NDJSON: one JSON object per line, `\n` terminated, UTF-8. The
 * first line is a session header, every received broadcast adds one event line,
 * and a session end line is appended when the session is closed. See
 * `README.md` for the field reference; the constants here and the serializer are
 * the single source of truth for this build.
 *
 * Bump [VERSION] only for a breaking change to existing keys or units. Adding a
 * new optional key or a new event `type` value is backward compatible and does
 * not need a version bump, because consumers must ignore unknown keys.
 */
object PlaybackEventContract {

    const val SCHEMA = "spotify.playback-event"
    const val VERSION = 1

    const val KIND_SESSION_HEADER = "session_header"
    const val KIND_PLAYBACK_EVENT = "playback_event"
    const val KIND_SESSION_END = "session_end"

    /**
     * Event types describe the received broadcast, not an interpretation of it.
     * Skip/completion/replay classification belongs to analysis (Phase 2) and is
     * deliberately absent here: a missing event cannot be distinguished from a
     * coalesced or undelivered one.
     */
    const val TYPE_METADATA_CHANGED = "metadata_changed"
    const val TYPE_PLAYBACK_STATE_CHANGED = "playback_state_changed"
    const val TYPE_QUEUE_CHANGED = "queue_changed"
    const val TYPE_UNKNOWN_BROADCAST = "unknown_broadcast"

    /** Session end reasons. */
    const val REASON_USER_CLEAR = "user_clear"
    const val REASON_ACTIVITY_DESTROYED = "activity_destroyed"
    const val REASON_SERVICE_STOPPED = "service_stopped"

    /**
     * Parsing assumptions, recorded in every session header.
     *
     * Spotify's documentation describes `length` as seconds while the Android
     * build observed here sends milliseconds. The parser keeps the raw value and
     * this build treats it as milliseconds. Recording the assumption per session
     * keeps the interpretation auditable instead of silently baked in.
     */
    const val ASSUMED_TRACK_DURATION_UNIT = "ms"
    const val ASSUMED_PLAYBACK_POSITION_UNIT = "ms"
}
