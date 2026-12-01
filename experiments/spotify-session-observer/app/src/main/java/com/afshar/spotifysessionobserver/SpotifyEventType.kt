package com.afshar.spotifysessionobserver

enum class SpotifyEventType {
    METADATA_CHANGED,
    PLAYBACK_STATE_CHANGED,
    QUEUE_CHANGED,
    UNKNOWN;

    companion object {
        fun fromAction(action: String?): SpotifyEventType = when (action) {
            SpotifyActions.METADATA_CHANGED -> METADATA_CHANGED
            SpotifyActions.PLAYBACK_STATE_CHANGED -> PLAYBACK_STATE_CHANGED
            SpotifyActions.QUEUE_CHANGED -> QUEUE_CHANGED
            else -> UNKNOWN
        }
    }
}
