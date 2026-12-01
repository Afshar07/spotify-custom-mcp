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
 * Defers opening the file until the first record.
 *
 * A session that never sees an event should leave nothing behind: launching the
 * app used to create a header-and-footer-only file, and one file per launch
 * adds up to thousands of empty files a year. Closing an unused sink is a
 * no-op.
 */
class DeferredFileSink(
    private val file: File,
    private val append: Boolean = false,
    private val open: (File, Boolean) -> PlaybackEventSink = { target, appendMode ->
        NdjsonFileSink(target, appendMode)
    },
) : PlaybackEventSink {

    private var delegate: PlaybackEventSink? = null
    private var opened = false

    override fun write(line: String) {
        // Reopening after close must append, never truncate what was already
        // written.
        val sink = delegate ?: open(file, append || opened).also {
            delegate = it
            opened = true
        }
        sink.write(line)
    }

    override fun close() {
        delegate?.close()
        delegate = null
    }
}

/**
 * In-memory sink used by tests and as a safe fallback when no file sink is
 * available.
 */
class MemoryEventSink : PlaybackEventSink {

    val lines: MutableList<String> = mutableListOf()

    override fun write(line: String) {
        lines += line
    }

    override fun close() = Unit
}
