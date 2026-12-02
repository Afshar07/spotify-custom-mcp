package com.afshar.spotifysessionobserver

import java.io.File
import org.junit.Rule
import org.junit.Test
import org.junit.Assert.*
import org.junit.rules.TemporaryFolder

class CaptureBackupTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun closedAndInterruptedCapturesRoundTripAfterRetry() {
        val source = temp.newFolder()
        for (name in listOf("closed.ndjson", "interrupted.ndjson")) {
            javaClass.getResourceAsStream("/backup/$name")!!.use { input ->
                source.resolve(name).outputStream().use { output -> input.copyTo(output) }
            }
        }
        BackupRoundTrip.main(arrayOf(source.path, temp.newFolder().path))
    }

    @Test fun protectsUnconfirmedFilesAcrossBothRetentionLimits() {
        val folder = temp.newFolder()
        val pending = File(folder, "pending.ndjson").apply { writeText("pending"); setLastModified(1) }
        val confirmed = File(folder, "confirmed.ndjson").apply { writeText("confirmed") }
        assertEquals(1, SessionRetention.prune(folder, System.currentTimeMillis(), maxTotalBytes = 1) { it == confirmed })
        assertTrue(pending.exists())
        assertFalse(confirmed.exists())
    }
}
