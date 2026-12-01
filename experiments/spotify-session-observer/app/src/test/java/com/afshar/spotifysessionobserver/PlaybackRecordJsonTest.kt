package com.afshar.spotifysessionobserver

import java.time.ZoneOffset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackRecordJsonTest {

    private val utc = ZoneOffset.UTC
    private val sessionId = "20261201T101500Z-4f2a"

    @Test
    fun `header carries schema, environment and unit assumptions`() {
        val header = SessionHeader(
            sessionId = sessionId,
            startedAtMs = 1_700_000_000_500L,
            zoneId = "Europe/Berlin",
            app = SessionHeader.AppInfo(versionName = "0.2.0", versionCode = 3),
            device = SessionHeader.DeviceInfo(
                manufacturer = "Google",
                model = "Pixel 7",
                androidRelease = "14",
                sdkInt = 34,
            ),
            spotifyApp = SessionHeader.SpotifyAppInfo(versionName = "8.9.1", versionCode = 123456789L),
        )

        assertEquals(
            "{" +
                "\"kind\":\"session_header\"," +
                "\"schema\":\"spotify.playback-event\"," +
                "\"schema_version\":1," +
                "\"session_id\":\"$sessionId\"," +
                "\"started_at\":\"2023-11-14T23:13:20.500+01:00\"," +
                "\"started_at_ms\":1700000000500," +
                "\"zone_id\":\"Europe/Berlin\"," +
                "\"app\":{\"version_name\":\"0.2.0\",\"version_code\":3}," +
                "\"device\":{\"manufacturer\":\"Google\",\"model\":\"Pixel 7\"," +
                "\"android_release\":\"14\",\"sdk_int\":34}," +
                "\"spotify\":{\"version_name\":\"8.9.1\",\"version_code\":123456789}," +
                "\"assumptions\":{\"track_duration_unit\":\"ms\",\"playback_position_unit\":\"ms\"}" +
                "}",
            PlaybackRecordJson.header(header, ZoneOffset.ofHours(1)),
        )
    }

    @Test
    fun `header omits the spotify block when the package is not visible`() {
        val header = SessionHeader(
            sessionId = sessionId,
            startedAtMs = 1_700_000_000_500L,
            zoneId = "UTC",
            app = SessionHeader.AppInfo(versionName = "0.2.0", versionCode = 3),
            device = SessionHeader.DeviceInfo("Google", "Pixel 7", "14", 34),
            spotifyApp = null,
        )

        val json = PlaybackRecordJson.header(header, utc)

        assertFalse(json.contains("\"spotify\""))
        assertTrue(json.contains("\"started_at\":\"2023-11-14T22:13:20.500Z\""))
    }

    @Test
    fun `metadata event writes canonical keys, units and sorted raw extras`() {
        val record = PlaybackEventRecord(
            sessionId = sessionId,
            seq = 7,
            type = PlaybackEventContract.TYPE_METADATA_CHANGED,
            receivedAtMs = 1_700_000_000_500L,
            postedAtMs = 1_700_000_000_450L,
            deliveryLatencyMs = 50L,
            track = TrackSnapshot(
                uri = "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
                name = "Something In The Way",
                artist = "Nirvana",
                album = "Nevermind",
                durationMs = 232_146L,
            ),
            playback = null,
            raw = mapOf(
                "track" to "Something In The Way",
                "id" to "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
                "length" to "232146",
                "timeSent" to "1700000000450",
            ),
        )

        assertEquals(
            "{" +
                "\"kind\":\"playback_event\"," +
                "\"schema\":\"spotify.playback-event\"," +
                "\"schema_version\":1," +
                "\"session_id\":\"$sessionId\"," +
                "\"seq\":7," +
                "\"type\":\"metadata_changed\"," +
                "\"received_at\":\"2023-11-14T22:13:20.500Z\"," +
                "\"received_at_ms\":1700000000500," +
                "\"posted_at_ms\":1700000000450," +
                "\"delivery_latency_ms\":50," +
                "\"track\":{\"uri\":\"spotify:track:4uLU6hMCjMI75M1A2tKUQC\"," +
                "\"name\":\"Something In The Way\",\"artist\":\"Nirvana\"," +
                "\"album\":\"Nevermind\",\"duration_ms\":232146}," +
                "\"raw\":{\"id\":\"spotify:track:4uLU6hMCjMI75M1A2tKUQC\",\"length\":\"232146\"," +
                "\"timeSent\":\"1700000000450\",\"track\":\"Something In The Way\"}" +
                "}",
            PlaybackRecordJson.event(record, utc),
        )
    }

    @Test
    fun `playback event keeps false and zero values`() {
        val record = PlaybackEventRecord(
            sessionId = sessionId,
            seq = 1,
            type = PlaybackEventContract.TYPE_PLAYBACK_STATE_CHANGED,
            receivedAtMs = 1_700_000_000_500L,
            postedAtMs = null,
            deliveryLatencyMs = null,
            track = null,
            playback = PlaybackSnapshot(isPlaying = false, positionMs = 0L),
            raw = mapOf("playing" to "false", "playbackPosition" to "0"),
        )

        val json = PlaybackRecordJson.event(record, utc)

        assertTrue(json.contains("\"playback\":{\"is_playing\":false,\"position_ms\":0}"))
        assertFalse(json.contains("\"track\""))
        // Missing timeSent is absent rather than null.
        assertFalse(json.contains("posted_at_ms"))
        assertFalse(json.contains("delivery_latency_ms"))
    }

    @Test
    fun `queue event has no track or playback block`() {
        val record = PlaybackEventRecord(
            sessionId = sessionId,
            seq = 2,
            type = PlaybackEventContract.TYPE_QUEUE_CHANGED,
            receivedAtMs = 1_700_000_000_500L,
            postedAtMs = 1_700_000_000_450L,
            deliveryLatencyMs = 50L,
            track = null,
            playback = null,
            raw = emptyMap(),
        )

        val json = PlaybackRecordJson.event(record, utc)

        assertFalse(json.contains("\"track\""))
        assertFalse(json.contains("\"playback\""))
        assertFalse(json.contains("\"raw\""))
        assertTrue(json.contains("\"type\":\"queue_changed\""))
    }

    @Test
    fun `negative latency is written unchanged`() {
        val record = PlaybackEventRecord(
            sessionId = sessionId,
            seq = 3,
            type = PlaybackEventContract.TYPE_QUEUE_CHANGED,
            receivedAtMs = 1_700_000_000_500L,
            postedAtMs = 1_700_000_000_525L,
            deliveryLatencyMs = -25L,
            track = null,
            playback = null,
            raw = emptyMap(),
        )

        assertTrue(PlaybackRecordJson.event(record, utc).contains("\"delivery_latency_ms\":-25"))
    }

    @Test
    fun `strings are escaped so one record stays on one line`() {
        val record = PlaybackEventRecord(
            sessionId = sessionId,
            seq = 4,
            type = PlaybackEventContract.TYPE_METADATA_CHANGED,
            receivedAtMs = 1_700_000_000_500L,
            postedAtMs = null,
            deliveryLatencyMs = null,
            track = TrackSnapshot(
                uri = null,
                name = "Line\nbreak \"quoted\" \\ slash",
                artist = null,
                album = null,
                durationMs = null,
            ),
            playback = null,
            raw = mapOf("track" to "Line\nbreak \"quoted\" \\ slash"),
        )

        val json = PlaybackRecordJson.event(record, utc)

        assertFalse(json.contains("\n"))
        assertTrue(json.contains("""Line\nbreak \"quoted\" \\ slash"""))
    }

    @Test
    fun `control characters are escaped as unicode`() {
        val record = PlaybackEventRecord(
            sessionId = sessionId,
            seq = 5,
            type = PlaybackEventContract.TYPE_METADATA_CHANGED,
            receivedAtMs = 1_700_000_000_500L,
            postedAtMs = null,
            deliveryLatencyMs = null,
            track = TrackSnapshot("uri", "bell\u0007", null, null, null),
            playback = null,
            raw = emptyMap(),
        )

        assertTrue(PlaybackRecordJson.event(record, utc).contains("bell\\u0007"))
    }

    @Test
    fun `session end records the event count and reason`() {
        val record = SessionEndRecord(
            sessionId = sessionId,
            endedAtMs = 1_700_000_060_000L,
            eventCount = 12,
            reason = PlaybackEventContract.REASON_USER_CLEAR,
        )

        assertEquals(
            "{" +
                "\"kind\":\"session_end\"," +
                "\"schema\":\"spotify.playback-event\"," +
                "\"schema_version\":1," +
                "\"session_id\":\"$sessionId\"," +
                "\"ended_at\":\"2023-11-14T22:14:20.000Z\"," +
                "\"ended_at_ms\":1700000060000," +
                "\"event_count\":12," +
                "\"reason\":\"user_clear\"" +
                "}",
            PlaybackRecordJson.sessionEnd(record, utc),
        )
    }
}
