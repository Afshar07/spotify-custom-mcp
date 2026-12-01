package com.afshar.spotifysessionobserver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpotifyEventParserTest {

    private val receivedAt = 1_700_000_000_500L
    private val sentAt = 1_700_000_000_450L

    @Test
    fun `metadata event parses every documented extra`() {
        val event = parse(
            SpotifyActions.METADATA_CHANGED,
            mapOf(
                "id" to "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
                "artist" to "Artist",
                "album" to "Album",
                "track" to "Track",
                "length" to 213,
                "timeSent" to sentAt,
            ),
        )

        assertEquals(SpotifyEventType.METADATA_CHANGED, event.type)
        assertEquals(SpotifyActions.METADATA_CHANGED, event.action)
        assertEquals(receivedAt, event.receivedAtMs)
        assertEquals(sentAt, event.timeSentMs)
        assertEquals(50L, event.deliveryLatencyMs)
        assertEquals(
            listOf(
                SpotifyEvent.Field("id", "spotify:track:4uLU6hMCjMI75M1A2tKUQC"),
                SpotifyEvent.Field("artist", "Artist"),
                SpotifyEvent.Field("album", "Album"),
                SpotifyEvent.Field("track", "Track"),
                SpotifyEvent.Field("length", "213"),
            ),
            event.fields,
        )
    }

    @Test
    fun `metadata event keeps documented field order and marks absent extras`() {
        val event = parse(
            SpotifyActions.METADATA_CHANGED,
            mapOf("track" to "Only Track", "timeSent" to sentAt),
        )

        assertEquals(
            listOf(
                SpotifyEvent.Field("id", null),
                SpotifyEvent.Field("artist", null),
                SpotifyEvent.Field("album", null),
                SpotifyEvent.Field("track", "Only Track"),
                SpotifyEvent.Field("length", null),
            ),
            event.fields,
        )
    }

    @Test
    fun `numeric extras accept Long and string representations`() {
        val event = parse(
            SpotifyActions.METADATA_CHANGED,
            mapOf("length" to 213L, "timeSent" to sentAt.toString()),
        )

        val fields = event.fields.associate { it.name to it.value }
        assertEquals("213", fields["length"])
        assertEquals(sentAt, event.timeSentMs)
    }

    @Test
    fun `playback event keeps false and zero values`() {
        val event = parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf("playing" to false, "playbackPosition" to 0, "timeSent" to sentAt),
        )

        assertEquals(
            listOf(
                SpotifyEvent.Field("playing", "false"),
                SpotifyEvent.Field("playbackPosition", "0"),
            ),
            event.fields,
        )
        assertEquals(50L, event.deliveryLatencyMs)
    }

    @Test
    fun `playback event accepts string boolean`() {
        val event = parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf("playing" to "true", "playbackPosition" to "1234"),
        )

        val fields = event.fields.associate { it.name to it.value }
        assertEquals("true", fields["playing"])
        assertEquals("1234", fields["playbackPosition"])
    }

    @Test
    fun `queue event has no action-specific extras but records latency`() {
        val event = parse(SpotifyActions.QUEUE_CHANGED, mapOf("timeSent" to sentAt))

        assertEquals(SpotifyEventType.QUEUE_CHANGED, event.type)
        assertTrue(event.fields.isEmpty())
        assertEquals(sentAt, event.timeSentMs)
        assertEquals(50L, event.deliveryLatencyMs)
    }

    @Test
    fun `missing timeSent leaves event time and latency unknown`() {
        val event = parse(SpotifyActions.METADATA_CHANGED, mapOf("track" to "Track"))

        assertNull(event.timeSentMs)
        assertNull(event.deliveryLatencyMs)
    }

    @Test
    fun `zero timeSent is treated as missing`() {
        val event = parse(SpotifyActions.QUEUE_CHANGED, mapOf("timeSent" to 0L))

        assertNull(event.timeSentMs)
        assertNull(event.deliveryLatencyMs)
    }

    @Test
    fun `blank string extras are treated as missing`() {
        val event = parse(
            SpotifyActions.METADATA_CHANGED,
            mapOf("artist" to "   ", "track" to "", "album" to "Album"),
        )

        val fields = event.fields.associate { it.name to it.value }
        assertNull(fields["artist"])
        assertNull(fields["track"])
        assertEquals("Album", fields["album"])
    }

    @Test
    fun `unknown action is recorded without action-specific extras`() {
        val event = parse("com.example.other", mapOf("foo" to "bar"))

        assertEquals(SpotifyEventType.UNKNOWN, event.type)
        assertEquals("com.example.other", event.action)
        assertTrue(event.fields.isEmpty())
    }

    @Test
    fun `future timeSent produces negative latency instead of being clamped`() {
        val event = parse(SpotifyActions.QUEUE_CHANGED, mapOf("timeSent" to receivedAt + 25))

        assertEquals(-25L, event.deliveryLatencyMs)
    }

    @Test
    fun `metadata event exposes a typed track snapshot`() {
        val event = parse(
            SpotifyActions.METADATA_CHANGED,
            mapOf(
                "id" to "spotify:track:1",
                "artist" to "Artist",
                "album" to "Album",
                "track" to "Track",
                "length" to 232_146,
            ),
        )

        assertEquals(
            TrackSnapshot(
                uri = "spotify:track:1",
                name = "Track",
                artist = "Artist",
                album = "Album",
                durationMs = 232_146L,
            ),
            event.track,
        )
        assertNull(event.playback)
    }

    @Test
    fun `playback event exposes a typed snapshot without losing false and zero`() {
        val event = parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf("playing" to false, "playbackPosition" to 0),
        )

        assertEquals(PlaybackSnapshot(isPlaying = false, positionMs = 0L), event.playback)
        assertNull(event.track)
    }

    @Test
    fun `playback event exposes track identity when Spotify includes it`() {
        val event = parse(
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
        )

        assertEquals(
            TrackSnapshot(
                uri = "spotify:track:1",
                name = "Track",
                artist = "Artist",
                album = "Album",
                durationMs = 232_146L,
            ),
            event.track,
        )
        assertEquals(PlaybackSnapshot(isPlaying = true, positionMs = 0L), event.playback)
    }

    @Test
    fun `cleared playback state has no track identity`() {
        val event = parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf(
                "id" to "",
                "track" to "",
                "artist" to "",
                "album" to "",
                "length" to 0,
                "playing" to false,
                "playbackPosition" to 0,
            ),
        )

        assertNull(event.track)
        assertEquals(PlaybackSnapshot(isPlaying = false, positionMs = 0L), event.playback)
    }

    @Test
    fun `raw extras keep every received key including undocumented ones`() {
        val event = parse(
            SpotifyActions.PLAYBACK_STATE_CHANGED,
            mapOf("playing" to true, "undocumentedExtra" to "value"),
        )

        assertEquals("true", event.rawExtras["playing"])
        assertEquals("value", event.rawExtras["undocumentedExtra"])
    }

    private fun parse(action: String?, extras: Map<String, Any?>): SpotifyEvent =
        SpotifyEventParser.parse(action, extras, receivedAt)
}
