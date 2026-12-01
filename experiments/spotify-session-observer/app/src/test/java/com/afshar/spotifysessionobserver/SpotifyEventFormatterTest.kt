package com.afshar.spotifysessionobserver

import java.time.ZoneId
import org.junit.Assert.assertTrue
import org.junit.Test

class SpotifyEventFormatterTest {

    @Test
    fun `length is shown as milliseconds plus a readable duration`() {
        val text = format(SpotifyEvent.Field("length", "232146"))

        assertTrue(text.contains("length: 232146 ms (3:52)"))
    }

    @Test
    fun `playback position is shown as milliseconds plus a readable duration`() {
        val text = format(SpotifyEvent.Field("playbackPosition", "46706"))

        assertTrue(text.contains("playbackPosition: 46706 ms (0:46)"))
    }

    @Test
    fun `long durations include an hours component`() {
        val text = format(SpotifyEvent.Field("length", "3600000"))

        assertTrue(text.contains("length: 3600000 ms (1:00:00)"))
    }

    @Test
    fun `missing length is still marked missing`() {
        val text = format(SpotifyEvent.Field("length", null))

        assertTrue(text.contains("length: (missing)"))
    }

    @Test
    fun `non-numeric length is shown raw instead of crashing`() {
        val text = format(SpotifyEvent.Field("length", "unknown"))

        assertTrue(text.contains("length: unknown"))
    }

    private fun format(field: SpotifyEvent.Field): String =
        SpotifyEventFormatter.format(
            1,
            SpotifyEvent(
                action = SpotifyActions.METADATA_CHANGED,
                type = SpotifyEventType.METADATA_CHANGED,
                receivedAtMs = 1_700_000_000_500L,
                timeSentMs = 1_700_000_000_450L,
                deliveryLatencyMs = 50L,
                fields = listOf(field),
            ),
            ZoneId.of("UTC"),
        )
}
