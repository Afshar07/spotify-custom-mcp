package com.afshar.spotifysessionobserver

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class LiveSessionSnapshotTest {
    private val now = 1_800_000_000_000L
    private fun row(seq: Int, at: Long) = JSONObject()
        .put("kind", "playback_event").put("session_id", "fixture").put("seq", seq)
        .put("received_at_ms", at).put("type", "playback_state_changed")
        .put("track", JSONObject().put("uri", "spotify:track:" + "a".repeat(22)).put("name", "Fixture").put("artist", "Artist"))
        .put("playback", JSONObject().put("is_playing", true).put("position_ms", 500))
        .put("raw", JSONObject().put("source", "android_media_session").put("position_observed_at_ms", at-10)
            .put("token", "do-not-send"))

    @Test fun snapshotBoundsAndStripsUnrelatedRawFields() {
        val file = File.createTempFile("observer-live", ".ndjson")
        try {
            file.writeText((1..80).joinToString("\n") { row(it, now-2000+it).toString() } + "\n" + "{in flight")
            val snapshot = LiveSessionSnapshot.read(file, now)!!
            val events = snapshot.getJSONArray("events")
            assertEquals(64, events.length())
            assertEquals(17, events.getJSONObject(0).getInt("seq"))
            assertEquals(80, events.getJSONObject(63).getInt("seq"))
            assertEquals("media_session",events.getJSONObject(0).getString("source"))
            assertFalse(snapshot.toString().contains("do-not-send"))
            assertFalse(events.getJSONObject(0).has("session_id"))
            file.appendText("\n" + JSONObject().put("kind","session_end").toString() + "\n")
            assertNull(LiveSessionSnapshot.read(file, now))
        } finally { file.delete() }
    }

    @Test fun neverReadsAClosedOrInactiveCaptureThroughActiveAccessor() {
        val file = File.createTempFile("observer-inactive", ".ndjson")
        val previous = BackupWorker.activeFile
        try {
            file.writeText(row(1, now-1000).toString()+"\n")
            BackupWorker.activeFile = null
            assertNull(LiveSessionSnapshot.active(now))
            BackupWorker.activeFile = file
            assertNotNull(LiveSessionSnapshot.active(now))
        } finally { BackupWorker.activeFile = previous; file.delete() }
    }
}
