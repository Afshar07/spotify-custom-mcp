package com.afshar.spotifysessionobserver

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Formats one parsed event as a human-readable block for the on-screen log. */
object SpotifyEventFormatter {

    private val timeFormat = DateTimeFormatter.ofPattern("HH:mm:ss.SSS", Locale.US)

    fun format(index: Int, event: SpotifyEvent, zoneId: ZoneId = ZoneId.systemDefault()): String =
        buildString {
            append('#').append(index).append("  ").append(label(event))
            append("  latency ")
            append(event.deliveryLatencyMs?.let { "$it ms" } ?: "n/a")
            append('\n')

            append("    received: ").append(time(event.receivedAtMs, zoneId))
            append(" (").append(event.receivedAtMs).append(")\n")

            append("    timeSent: ")
            val timeSent = event.timeSentMs
            if (timeSent == null) {
                append("(missing)\n")
            } else {
                append(time(timeSent, zoneId)).append(" (").append(timeSent).append(")\n")
            }

            event.fields.forEach { field ->
                append("    ").append(field.name).append(": ")
                append(displayValue(field)).append('\n')
            }
        }

    private fun label(event: SpotifyEvent): String = when (event.type) {
        SpotifyEventType.METADATA_CHANGED -> "metadatachanged"
        SpotifyEventType.PLAYBACK_STATE_CHANGED -> "playbackstatechanged"
        SpotifyEventType.QUEUE_CHANGED -> "queuechanged"
        SpotifyEventType.UNKNOWN -> event.action.ifBlank { "unknown" }
    }

    private fun displayValue(field: SpotifyEvent.Field): String {
        val value = field.value ?: return "(missing)"
        val millis = value.toLongOrNull()?.takeIf { it >= 0L }
        return when (field.name) {
            // The linked Spotify page says length is seconds, but the Spotify
            // build tested here sends milliseconds (e.g. 232146 for a 3:52 track).
            "length" -> millis?.let { "$it ms (${formatDuration(it)})" } ?: value
            "playbackPosition" -> millis?.let { "$it ms (${formatDuration(it)})" } ?: value
            else -> value
        }
    }

    private fun formatDuration(ms: Long): String {
        val totalSeconds = ms / 1000
        val hours = totalSeconds / 3600
        val minutes = (totalSeconds % 3600) / 60
        val seconds = totalSeconds % 60
        return if (hours > 0) {
            String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
        } else {
            String.format(Locale.US, "%d:%02d", minutes, seconds)
        }
    }

    private fun time(epochMs: Long, zoneId: ZoneId): String =
        timeFormat.format(Instant.ofEpochMilli(epochMs).atZone(zoneId))
}
