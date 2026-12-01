package com.afshar.spotifysessionobserver

import java.io.File
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SessionRetentionTest {

    @get:Rule
    val temporaryFolder = TemporaryFolder()

    private val now = 1_700_000_000_000L

    @Test
    fun `files older than the age limit are deleted`() {
        val old = session("old.ndjson", ageDays = 91)
        val recent = session("recent.ndjson", ageDays = 89)

        val removed = SessionRetention.prune(temporaryFolder.root, now, maxAgeDays = 90)

        assertEquals(1, removed)
        assertFalse(old.exists())
        assertTrue(recent.exists())
    }

    @Test
    fun `oldest files are deleted until the size budget is met`() {
        val oldest = session("a.ndjson", ageDays = 3, bytes = 100)
        val middle = session("b.ndjson", ageDays = 2, bytes = 100)
        val newest = session("c.ndjson", ageDays = 1, bytes = 100)

        val removed = SessionRetention.prune(
            temporaryFolder.root,
            now,
            maxAgeDays = 90,
            maxTotalBytes = 150,
        )

        assertEquals(2, removed)
        assertFalse(oldest.exists())
        assertFalse(middle.exists())
        assertTrue(newest.exists())
    }

    @Test
    fun `nothing is deleted while the directory is inside the budget`() {
        val a = session("a.ndjson", ageDays = 1)
        val b = session("b.ndjson", ageDays = 2)

        val removed = SessionRetention.prune(temporaryFolder.root, now)

        assertEquals(0, removed)
        assertTrue(a.exists())
        assertTrue(b.exists())
    }

    @Test
    fun `non-session files are ignored`() {
        val other = File(temporaryFolder.root, "notes.txt").apply {
            writeText("keep me")
            setLastModified(now - TimeUnit.DAYS.toMillis(400))
        }

        val removed = SessionRetention.prune(temporaryFolder.root, now)

        assertEquals(0, removed)
        assertTrue(other.exists())
    }

    @Test
    fun `a missing directory is a no-op`() {
        val missing = File(temporaryFolder.root, "nope")

        assertEquals(0, SessionRetention.prune(missing, now))
    }

    private fun session(name: String, ageDays: Int, bytes: Int = 32): File =
        File(temporaryFolder.root, name).apply {
            writeText("x".repeat(bytes))
            setLastModified(now - TimeUnit.DAYS.toMillis(ageDays.toLong()))
        }
}
