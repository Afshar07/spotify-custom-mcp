package com.afshar.spotifysessionobserver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlaybackRecordNormalizerTest {

    private val sessionId = "20261201T101500Z-4f2a"

    @Test
    fun `every broadcast type maps to its contract value`() {
        assertEquals(
            PlaybackEventContract.TYPE_METADATA_CHANGED,
            PlaybackRecordNormalizer.typeOf(SpotifyEventType.METADATA_CHANGED),
        )
        assertEquals(
            PlaybackEventContract.TYPE_PLAYBACK_STATE_CHANGED,
            PlaybackRecordNormalizer.typeOf(SpotifyEventType.PLAYBACK_STATE_CHANGED),
        )
        assertEquals(
            PlaybackEventContract.TYPE_QUEUE_CHANGED,
            PlaybackRecordNormalizer.typeOf(SpotifyEventType.QUEUE_CHANGED),
        )
        assertEquals(
            PlaybackEventContract.TYPE_UNKNOWN_BROADCAST,
            PlaybackRecordNormalizer.typeOf(SpotifyEventType.UNKNOWN),
        )
    }

    @Test
    fun `metadata event keeps track snapshot, timings and raw extras`() {
        val record = PlaybackRecordNormalizer.normalize(
            event = metadataEvent(),
            sessionId = sessionId,
            seq = 4,
        )

        assertEquals(sessionId, record.sessionId)
        assertEquals(4, record.seq)
        assertEquals(PlaybackEventContract.TYPE_METADATA_CHANGED, record.type)
        assertEquals(1_700_000_000_500L, record.receivedAtMs)
        assertEquals(1_700_000_000_450L, record.postedAtMs)
        assertEquals(50L, record.deliveryLatencyMs)
        assertEquals(
            TrackSnapshot(
                uri = "spotify:track:1",
                name = "Track",
                artist = "Artist",
                album = "Album",
                durationMs = 232_146L,
            ),
            record.track,
        )
        assertNull(record.playback)
        assertEquals("232146", record.raw["length"])
        assertEquals("1700000000450", record.raw["timeSent"])
    }

    @Test
    fun `metadata event with no usable extras drops the empty track block`() {
        val event = SpotifyEventParser.parse(
            SpotifyActions.METADATA_CHANGED,
            mapOf("artist" to "   "),
            receivedAtMs = 1_700_000_000_500L,
        )

        val record = PlaybackRecordNormalizer.normalize(event, sessionId, seq = 1)

        assertNull(record.track)
        // The typed view drops the blank value, but raw keeps what was received.
        assertEquals("   ", record.raw["artist"])
    }

    @Test
    fun `playback event keeps false and zero and drops no track block`() {
        val event = SpotifyEventParser.parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf("playing" to false, "playbackPosition" to 0),
            receivedAtMs = 1_700_000_000_500L,
        )

        val record = PlaybackRecordNormalizer.normalize(event, sessionId, seq = 2)

        assertEquals(PlaybackSnapshot(isPlaying = false, positionMs = 0L), record.playback)
        assertNull(record.track)
        assertNull(record.postedAtMs)
        assertNull(record.deliveryLatencyMs)
    }

    @Test
    fun `playback event keeps track identity when Spotify includes it`() {
        val event = SpotifyEventParser.parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf(
                "id" to "spotify:track:1",
                "track" to "Track",
                "artist" to "Artist",
                "album" to "Album",
                "length" to 232_146,
                "playing" to true,
                "playbackPosition" to 0,
            ),
            receivedAtMs = 1_700_000_000_500L,
        )

        val record = PlaybackRecordNormalizer.normalize(event, sessionId, seq = 5)

        assertEquals("spotify:track:1", record.track?.uri)
        assertEquals("Artist", record.track?.artist)
        assertEquals(PlaybackSnapshot(isPlaying = true, positionMs = 0L), record.playback)
    }

    @Test
    fun `unknown broadcast is recorded with its extras and no snapshot`() {
        val event = SpotifyEventParser.parse(
            "com.example.other",
            mapOf("foo" to "bar"),
            receivedAtMs = 1_700_000_000_500L,
        )

        val record = PlaybackRecordNormalizer.normalize(event, sessionId, seq = 3)

        assertEquals(PlaybackEventContract.TYPE_UNKNOWN_BROADCAST, record.type)
        assertNull(record.track)
        assertNull(record.playback)
        assertEquals("bar", record.raw["foo"])
    }

    private fun metadataEvent(): SpotifyEvent = SpotifyEventParser.parse(
        SpotifyActions.METADATA_CHANGED,
        mapOf(
            "id" to "spotify:track:1",
            "artist" to "Artist",
            "album" to "Album",
            "track" to "Track",
            "length" to 232_146,
            "timeSent" to 1_700_000_000_450L,
        ),
        receivedAtMs = 1_700_000_000_500L,
    )
}
