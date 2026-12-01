package com.afshar.spotifysessionobserver

/** Broadcast actions documented by Spotify for Android media notifications. */
object SpotifyActions {
    const val METADATA_CHANGED = "com.spotify.music.metadatachanged"
    const val PLAYBACK_STATE_CHANGED = "com.spotify.music.playbackstatechanged"
    const val QUEUE_CHANGED = "com.spotify.music.queuechanged"

    val ALL = listOf(METADATA_CHANGED, PLAYBACK_STATE_CHANGED, QUEUE_CHANGED)
}
