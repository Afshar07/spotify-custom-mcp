package com.afshar.spotifysessionobserver

import java.io.File
import java.time.ZoneOffset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * End-to-end check of the export path: real file sink + real recorder, read back
 * the way a consumer would.
 */
class SessionExportTest {

    @get:Rule
    val temporaryFolder = TemporaryFolder()

    @Test
    fun `a session file is one terminated json object per line`() {
        val file = File(temporaryFolder.root, "sessions/20261201T101500Z-4f2a.ndjson")
        val sessionId = "20261201T101500Z-4f2a"

        val recorder = PlaybackSessionRecorder(
            sink = NdjsonFileSink(file),
            header = SessionHeader(
                sessionId = sessionId,
                startedAtMs = 1_700_000_000_500L,
                zoneId = "UTC",
                app = SessionHeader.AppInfo("0.2.0", 3),
                device = SessionHeader.DeviceInfo("Google", "Pixel 7", "14", 34),
                spotifyApp = SessionHeader.SpotifyAppInfo("8.9.1", 1L),
            ),
            offset = ZoneOffset.UTC,
            clock = { 1_700_000_060_000L },
        )

        recorder.record(
            SpotifyEventParser.parse(
                SpotifyActions.METADATA_CHANGED,
                mapOf(
                    "id" to "spotify:track:1",
                    "track" to "Track",
                    "length" to 232_146,
                    "timeSent" to 1_700_000_000_450L,
                ),
                receivedAtMs = 1_700_000_000_500L,
            ),
        )
        recorder.record(
            SpotifyEventParser.parse(
                SpotifyActions.PLAYBACK_STATE_CHANGED,
                mapOf("playing" to true, "playbackPosition" to 0),
                receivedAtMs = 1_700_000_000_505L,
            ),
        )
        recorder.end(PlaybackEventContract.REASON_ACTIVITY_DESTROYED)
        recorder.close()

        val lines = file.readLines()

        assertEquals(4, lines.size)
        lines.forEach { line ->
            assertTrue(line.startsWith("{"))
            assertTrue(line.endsWith("}"))
            assertTrue(line.contains("\"schema\":\"spotify.playback-event\""))
            assertTrue(line.contains("\"schema_version\":1"))
            assertTrue(line.contains("\"session_id\":\"$sessionId\""))
        }

        assertTrue(lines[0].startsWith("""{"kind":"session_header""""))
        assertTrue(lines[1].contains("\"seq\":1"))
        assertTrue(lines[2].contains("\"seq\":2"))
        assertTrue(lines[3].contains("\"event_count\":2"))
        assertTrue(lines[3].contains("\"reason\":\"activity_destroyed\""))
    }

    @Test
    fun `a session with no events leaves no file behind`() {
        val file = File(temporaryFolder.root, "sessions/empty.ndjson")
        val recorder = PlaybackSessionRecorder(
            sink = DeferredFileSink(file),
            header = SessionHeader(
                sessionId = "20261201T101500Z-4f2a",
                startedAtMs = 1_700_000_000_500L,
                zoneId = "UTC",
                app = SessionHeader.AppInfo("0.2.0", 3),
                device = SessionHeader.DeviceInfo("Google", "Pixel 7", "14", 34),
                spotifyApp = SessionHeader.SpotifyAppInfo("8.9.1", 1L),
            ),
            offset = ZoneOffset.UTC,
            clock = { 1_700_000_060_000L },
        )

        assertFalse(recorder.end(PlaybackEventContract.REASON_ACTIVITY_DESTROYED))
        recorder.close()

        assertFalse(file.exists())
    }
}
