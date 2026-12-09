package com.afshar.spotifysessionobserver

import java.io.ByteArrayInputStream
import java.time.Instant
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class SyncedPodcastsTest {
    private val reader = SyncedPodcastReader()
    private val owner = BackupIdentity("owner", "generation")
    private val time = Instant.parse("2026-12-01T00:00:00Z").toEpochMilli()

    private fun capture(id: String, uri: String, at: Long = time + 2_000, playing: Boolean = true): ByteArray =
        """
        {"kind":"session_header","schema":"spotify.playback-event","schema_version":1,"session_id":"$id","started_at_ms":$time}
        {"kind":"playback_event","session_id":"$id","type":"playback_state_changed","received_at_ms":$at,"raw":{"id":"$uri","playing":"$playing","track":"Episode title","album":"Example show"}}
        """.trimIndent().toByteArray()

    private fun entry(bytes: ByteArray, suffix: String = "abcd"): PodcastCaptureObject {
        val hash = CaptureBackup.sha256(ByteArrayInputStream(bytes))
        return PodcastCaptureObject("20261201T000000Z-$suffix-$hash.ndjson", bytes.size)
    }

    @Test fun onlyPlayingEpisodesFromTheCaptureAreRecognized() {
        assertTrue(parsePodcastCapture(capture("id", "spotify:episode:test", playing = false).decodeToString()).episodes.isEmpty())
        assertTrue(parsePodcastCapture(capture("id", "spotify:track:test").decodeToString()).episodes.isEmpty())
        assertTrue(parsePodcastCapture(capture("id", "spotify:episode:test", time - 3_000).decodeToString()).episodes.isEmpty())
        val episode = parsePodcastCapture(capture("id", "spotify:episode:test").decodeToString()).episodes.values.single()
        assertEquals("Episode title", episode.title)
        assertEquals("Example show", episode.show)
    }

    @Test fun cutoffDedupeAndNewlyUploadedCaptureOnRefresh() {
        val old = capture("old", "spotify:episode:old", time)
        val a = capture("first", "spotify:episode:a")
        val variant = capture("first", "spotify:episode:a", time + 3_000)
        val b = capture("second", "spotify:episode:b", time + 4_000)
        val contents = linkedMapOf(entry(old) to old, entry(a) to a, entry(a,"ef00") to a, entry(variant) to variant)
        var downloads = 0
        fun fetch(account: BackupIdentity = owner) = reader.fetch(account, Instant.ofEpochMilli(time).toString(),
            list = { offset, limit -> contents.keys.drop(offset).take(limit) },
            download = { key ->
                assertTrue(key.startsWith("${account.user}/"))
                downloads++
                contents.getValue(contents.keys.first { key.substringAfter('/') == it.name })
            }, active = { true })
        val first = fetch()
        assertEquals(1, first.captures)
        assertEquals(1, first.distinctEpisodes)
        assertEquals(time + 3_000, first.latest.single().lastSeenMs)
        assertEquals(3, downloads)
        contents[entry(b)] = b
        val second = fetch()
        assertEquals(2, second.captures)
        assertEquals(2, second.distinctEpisodes)
        assertEquals("spotify:episode:b", second.latest.first().episodes.single().uri)
        assertEquals(4, downloads)
        fetch(owner.copy(generation = "new-sign-in"))
        assertEquals(8, downloads)
    }

    @Test fun pagesAreBoundedAndCorruptFileDoesNotLookEmpty() {
        val a = capture("first", "spotify:episode:a")
        val b = capture("second", "spotify:episode:b")
        val valid = entry(a)
        val corrupt = entry(b)
        val folder = PodcastCaptureObject("../not-a-capture", 1)
        val offsets = mutableListOf<Int>()
        val actual = reader.fetch(owner, null, list = { offset, limit ->
            offsets += offset
            if (offset == 0) List(limit) { folder } else listOf(valid, corrupt)
        }, download = { a }, active = { true })
        assertEquals(listOf(0,40), offsets)
        assertEquals(1, actual.captures)
        assertTrue(actual.incomplete)
    }
}
