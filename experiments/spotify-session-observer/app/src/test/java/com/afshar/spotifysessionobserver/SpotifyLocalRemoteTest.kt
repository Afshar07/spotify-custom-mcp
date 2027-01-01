package com.afshar.spotifysessionobserver

import org.junit.Assert.*
import org.junit.Test

class SpotifyLocalRemoteTest {
    private val now = 100L
    private val track = MusicTrack("spotify:track:" + "a".repeat(22), "Test", "Artist", "")
    private val original = MusicList("batch", "device", "Phone", listOf(track), "ready", expiresAt = 200L)

    @Test fun onlySameUnexpiredBatchDeviceAndEligibleTrackCanBeQueuedLocally() {
        assertTrue(validLocalQueueRecheck(original, original, track.uri, now))
        assertFalse(validLocalQueueRecheck(original, original.copy(id = "changed"), track.uri, now))
        assertFalse(validLocalQueueRecheck(original, original.copy(deviceId = "other"), track.uri, now))
        assertFalse(validLocalQueueRecheck(original, original.copy(deviceId = null), track.uri, now))
        assertFalse(validLocalQueueRecheck(original, original.copy(queueState = "unavailable"), track.uri, now))
        assertFalse(validLocalQueueRecheck(original, original.copy(tracks = emptyList()), track.uri, now))
        assertFalse(validLocalQueueRecheck(original, original.copy(expiresAt = now), track.uri, now))
        assertFalse(validLocalQueueRecheck(original.copy(expiresAt = now), original, track.uri, now))
        assertFalse(validLocalQueueRecheck(original.copy(tracks = emptyList()), original, track.uri, now))
    }
}
