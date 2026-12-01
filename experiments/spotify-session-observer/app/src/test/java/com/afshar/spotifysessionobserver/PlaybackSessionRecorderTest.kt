package com.afshar.spotifysessionobserver

import java.time.ZoneOffset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackSessionRecorderTest {

    private val sink = MemoryEventSink()
    private val header = SessionHeader(
        sessionId = "20261201T101500Z-4f2a",
        startedAtMs = 1_700_000_000_500L,
        zoneId = "UTC",
        app = SessionHeader.AppInfo(versionName = "0.2.0", versionCode = 3),
        device = SessionHeader.DeviceInfo("Google", "Pixel 7", "14", 34),
        spotifyApp = SessionHeader.SpotifyAppInfo("8.9.1", 1L),
    )

    private fun recorder(sink: PlaybackEventSink = this.sink) = PlaybackSessionRecorder(
        sink = sink,
        header = header,
        offset = ZoneOffset.UTC,
        clock = { 1_700_000_060_000L },
    )

    @Test
    fun `nothing is written before the first event`() {
        recorder()

        assertTrue(sink.lines.isEmpty())
    }

    @Test
    fun `the header is the first line once an event arrives`() {
        val recorder = recorder()

        recorder.record(event())

        assertEquals(2, sink.lines.size)
        assertTrue(sink.lines.first().startsWith("""{"kind":"session_header""""))
        assertTrue(sink.lines[1].startsWith("""{"kind":"playback_event""""))
    }

    @Test
    fun `events are numbered from one and counted`() {
        val recorder = recorder()

        val first = recorder.record(event())
        val second = recorder.record(event())

        assertEquals(1, first?.seq)
        assertEquals(2, second?.seq)
        assertEquals(2, recorder.eventCount)
        assertEquals(3, sink.lines.size)
    }

    @Test
    fun `session end writes the count and reason once`() {
        val recorder = recorder()
        recorder.record(event())

        assertTrue(recorder.end(PlaybackEventContract.REASON_USER_CLEAR))

        val end = sink.lines.last()
        assertTrue(end.startsWith("""{"kind":"session_end""""))
        assertTrue(end.contains("\"event_count\":1"))
        assertTrue(end.contains("\"reason\":\"user_clear\""))
        assertTrue(end.contains("\"ended_at_ms\":1700000060000"))
        assertFalse(recorder.end(PlaybackEventContract.REASON_ACTIVITY_DESTROYED))
        assertEquals(3, sink.lines.size)
    }

    @Test
    fun `an empty session writes no end record`() {
        val recorder = recorder()

        assertFalse(recorder.end(PlaybackEventContract.REASON_ACTIVITY_DESTROYED))

        assertTrue(sink.lines.isEmpty())
    }

    @Test
    fun `events after the session ends are rejected`() {
        val recorder = recorder()
        recorder.record(event())
        recorder.end(PlaybackEventContract.REASON_USER_CLEAR)

        assertNull(recorder.record(event()))
        assertEquals(1, recorder.eventCount)
    }

    @Test
    fun `a failing sink stops the session instead of crashing the caller`() {
        var writes = 0
        val failing = object : PlaybackEventSink {
            override fun write(line: String) {
                writes += 1
                throw IllegalStateException("disk full")
            }

            override fun close() = Unit
        }

        val recorder = recorder(failing)

        assertTrue(recorder.isHealthy)
        assertNull(recorder.record(event()))
        assertFalse(recorder.isHealthy)
        assertEquals("IllegalStateException: disk full", recorder.failure)
        assertFalse(recorder.end(PlaybackEventContract.REASON_USER_CLEAR))
        assertEquals(1, writes)
    }

    private fun event(): SpotifyEvent = SpotifyEventParser.parse(
        SpotifyActions.METADATA_CHANGED,
        mapOf("id" to "spotify:track:1", "track" to "Track", "timeSent" to 1_700_000_000_450L),
        receivedAtMs = 1_700_000_000_500L,
    )
}
