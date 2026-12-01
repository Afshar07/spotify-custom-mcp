package com.afshar.spotifysessionobserver

import java.io.Closeable
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter

/**
 * Destination for exported session records. Implementations receive complete
 * JSON lines, without the trailing newline; framing is the sink's job.
 */
interface PlaybackEventSink {
    fun write(line: String)
    fun close()
}

/**
 * Appends NDJSON lines to a file, flushing after every record.
 *
 * Flushing per line is deliberate: the interesting failure mode for real
 * sessions is the process being killed by the OS, and an unflushed buffer would
 * lose exactly the events adjacent to the kill. The cost is one write syscall
 * per broadcast (a few per minute), which is irrelevant here.
 *
 * Only `java.io` is used, so the framing and restart behavior are covered by
 * plain JVM tests.
 */
class NdjsonFileSink(
    val file: File,
    append: Boolean = false,
) : PlaybackEventSink, Closeable {

    private val writer: OutputStreamWriter

    init {
        file.parentFile?.mkdirs()
        writer = OutputStreamWriter(FileOutputStream(file, append), Charsets.UTF_8)
    }

    override fun write(line: String) {
        writer.write(line)
        writer.write("\n")
        writer.flush()
    }

    override fun close() {
        writer.close()
    }
}

/**
 * In-memory sink used by tests and as a safe fallback when the sessions
 * directory cannot be created (for example no external storage).
 */
class MemoryEventSink : PlaybackEventSink {

    val lines: MutableList<String> = mutableListOf()

    override fun write(line: String) {
        lines += line
    }

    override fun close() = Unit
}
