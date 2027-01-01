package com.afshar.spotifysessionobserver

import java.time.ZoneOffset

/**
 * Owns one exported session: writes the header on the first event, numbers
 * events, and closes the file with a summary record.
 *
 * The header is written lazily so that a session with no events leaves no file
 * at all. Once the first event arrives, the header is always the first line.
 *
 * Kept free of Android imports so the session lifecycle is covered by plain JVM
 * tests. Callers are expected to use it from a single thread (the activity's
 * main thread); the sink flushes each record so a later crash only loses the
 * event in flight.
 */
class PlaybackSessionRecorder(
    private val sink: PlaybackEventSink,
    private val header: SessionHeader,
    private val offset: ZoneOffset,
    private val clock: () -> Long = System::currentTimeMillis,
) {

    /** Null until a write fails; once set, the session stops accepting writes. */
    var failure: String? = null
        private set

    val isHealthy: Boolean get() = failure == null

    val sessionId: String get() = header.sessionId

    var eventCount: Int = 0
        private set

    private var ended = false
    private var headerWritten = false

    /**
     * Records one received broadcast. Returns the normalized record, or null when
     * the session has already ended or the sink failed.
     */
    fun record(event: SpotifyEvent): PlaybackEventRecord? {
        if (ended || !isHealthy) return null

        if (!headerWritten) {
            if (!write(PlaybackRecordJson.header(header, offset))) return null
            headerWritten = true
        }

        val record = PlaybackRecordNormalizer.normalize(
            event = event,
            sessionId = header.sessionId,
            seq = eventCount + 1,
        )
        if (!write(PlaybackRecordJson.event(record, offset))) return null

        eventCount += 1
        LiveSessionUpdates.publish(record)
        return record
    }

    /**
     * Appends the closing record exactly once. Returns true when this call wrote
     * it; false when the session had already ended, the sink failed, or no event
     * was ever recorded (in which case no file exists and nothing is written).
     */
    fun end(reason: String): Boolean {
        if (ended || !isHealthy) return false
        ended = true
        if (!headerWritten) return false

        return write(
            PlaybackRecordJson.sessionEnd(
                SessionEndRecord(
                    sessionId = header.sessionId,
                    endedAtMs = clock(),
                    eventCount = eventCount,
                    reason = reason,
                ),
                offset,
            ),
        )
    }

    fun close() {
        runCatching { sink.close() }
    }

    private fun write(line: String): Boolean {
        if (!isHealthy) return false
        return runCatching { sink.write(line) }
            .fold(
                onSuccess = { true },
                onFailure = { error ->
                    failure = error.javaClass.simpleName + ": " + (error.message ?: "write failed")
                    false
                },
            )
    }
}
