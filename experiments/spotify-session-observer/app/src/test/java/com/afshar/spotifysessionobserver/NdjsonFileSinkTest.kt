package com.afshar.spotifysessionobserver

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class NdjsonFileSinkTest {

    @get:Rule
    val temporaryFolder = TemporaryFolder()

    @Test
    fun `each record is written on its own terminated line`() {
        val file = temporaryFolder.newFile("session.ndjson")

        NdjsonFileSink(file).apply {
            write("""{"seq":1}""")
            write("""{"seq":2}""")
            close()
        }

        assertEquals("{\"seq\":1}\n{\"seq\":2}\n", file.readText())
    }

    @Test
    fun `reopening in append mode continues the same file`() {
        val file = temporaryFolder.newFile("session.ndjson")

        NdjsonFileSink(file).apply {
            write("""{"seq":1}""")
            close()
        }
        NdjsonFileSink(file, append = true).apply {
            write("""{"seq":2}""")
            close()
        }

        assertEquals(listOf("""{"seq":1}""", """{"seq":2}"""), file.readLines())
    }

    @Test
    fun `missing parent directories are created`() {
        val nested = File(temporaryFolder.root, "sessions/nested/session.ndjson")

        NdjsonFileSink(nested).apply {
            write("""{"seq":1}""")
            close()
        }

        assertTrue(nested.exists())
    }

    @Test
    fun `non-ascii metadata survives the utf-8 round trip`() {
        val file = temporaryFolder.newFile("session.ndjson")
        val line = """{"track":{"name":"Jóga","artist":"Björk"}}"""

        NdjsonFileSink(file).apply {
            write(line)
            close()
        }

        assertEquals(listOf(line), file.readLines())
    }

    @Test
    fun `opening a new file leaves it empty until the first record`() {
        val file = File(temporaryFolder.root, "fresh.ndjson")

        NdjsonFileSink(file).close()

        assertTrue(file.exists())
        assertEquals("", file.readText())
    }
}
