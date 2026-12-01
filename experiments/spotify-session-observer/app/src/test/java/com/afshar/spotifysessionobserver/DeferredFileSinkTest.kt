package com.afshar.spotifysessionobserver

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DeferredFileSinkTest {

    @get:Rule
    val temporaryFolder = TemporaryFolder()

    @Test
    fun `no file is created before the first record`() {
        val file = File(temporaryFolder.root, "sessions/fresh.ndjson")

        DeferredFileSink(file).close()

        assertFalse(file.exists())
    }

    @Test
    fun `the first record creates the file and the parent directory`() {
        val file = File(temporaryFolder.root, "sessions/nested/fresh.ndjson")
        val sink = DeferredFileSink(file)

        sink.write("""{"seq":1}""")
        sink.write("""{"seq":2}""")
        sink.close()

        assertEquals("{\"seq\":1}\n{\"seq\":2}\n", file.readText())
    }

    @Test
    fun `writing after close reopens the file`() {
        val file = File(temporaryFolder.root, "fresh.ndjson")
        val sink = DeferredFileSink(file)

        sink.write("""{"seq":1}""")
        sink.close()
        sink.write("""{"seq":2}""")
        sink.close()

        assertEquals(listOf("""{"seq":1}""", """{"seq":2}"""), file.readLines())
    }
}
