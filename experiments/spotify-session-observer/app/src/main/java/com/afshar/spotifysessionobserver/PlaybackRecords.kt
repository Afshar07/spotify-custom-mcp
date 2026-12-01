package com.afshar.spotifysessionobserver

import java.time.ZoneOffset

/**
 * Records of the exported session file. Field names on the wire are snake_case
 * and documented in `README.md`; these classes are the typed Kotlin view.
 *
 * Times are wall-clock epoch milliseconds. The matching ISO-8601 string is
 * written next to every instant so a consumer does not need the device timezone
 * to read the file, and so clock skew stays visible rather than being normalized
 * away.
 */
data class SessionHeader(
    val sessionId: String,
    val startedAtMs: Long,
    val zoneId: String,
    val app: AppInfo,
    val device: DeviceInfo,
    val spotifyApp: SpotifyAppInfo?,
) {
    data class AppInfo(val versionName: String, val versionCode: Int)

    data class DeviceInfo(
        val manufacturer: String,
        val model: String,
        val androidRelease: String,
        val sdkInt: Int,
    )

    data class SpotifyAppInfo(val versionName: String, val versionCode: Long)
}

/**
 * One received Spotify broadcast, normalized.
 *
 * [track] is present only for `metadata_changed` and [playback] only for
 * `playback_state_changed`, matching which extras Spotify documents per action.
 * [raw] carries every extra exactly as received, including keys this build does
 * not parse, so undocumented field drift stays visible in real-session data.
 */
data class PlaybackEventRecord(
    val sessionId: String,
    val seq: Int,
    val type: String,
    val receivedAtMs: Long,
    val postedAtMs: Long?,
    val deliveryLatencyMs: Long?,
    val track: TrackSnapshot?,
    val playback: PlaybackSnapshot?,
    val raw: Map<String, String>,
)

/** Track metadata as it appeared in a `metadatachanged` broadcast. */
data class TrackSnapshot(
    val uri: String?,
    val name: String?,
    val artist: String?,
    val album: String?,
    val durationMs: Long?,
) {
    val isEmpty: Boolean
        get() = uri == null && name == null && artist == null && album == null && durationMs == null
}

/** Playback state as it appeared in a `playbackstatechanged` broadcast. */
data class PlaybackSnapshot(
    val isPlaying: Boolean?,
    val positionMs: Long?,
) {
    val isEmpty: Boolean get() = isPlaying == null && positionMs == null
}

/** Closing record; absent when the process died before the session was closed. */
data class SessionEndRecord(
    val sessionId: String,
    val endedAtMs: Long,
    val eventCount: Int,
    val reason: String,
)

/** Maps a parsed broadcast to the exported contract. Pure, no Android imports. */
object PlaybackRecordNormalizer {

    fun typeOf(type: SpotifyEventType): String = when (type) {
        SpotifyEventType.METADATA_CHANGED -> PlaybackEventContract.TYPE_METADATA_CHANGED
        SpotifyEventType.PLAYBACK_STATE_CHANGED -> PlaybackEventContract.TYPE_PLAYBACK_STATE_CHANGED
        SpotifyEventType.QUEUE_CHANGED -> PlaybackEventContract.TYPE_QUEUE_CHANGED
        SpotifyEventType.UNKNOWN -> PlaybackEventContract.TYPE_UNKNOWN_BROADCAST
    }

    fun normalize(event: SpotifyEvent, sessionId: String, seq: Int): PlaybackEventRecord =
        PlaybackEventRecord(
            sessionId = sessionId,
            seq = seq,
            type = typeOf(event.type),
            receivedAtMs = event.receivedAtMs,
            postedAtMs = event.timeSentMs,
            deliveryLatencyMs = event.deliveryLatencyMs,
            track = event.track?.takeUnless { it.isEmpty },
            playback = event.playback?.takeUnless { it.isEmpty },
            raw = event.rawExtras,
        )
}

/**
 * Serializes records to one-line JSON. Key order is fixed here and asserted by
 * tests, so two runs over the same events produce byte-identical output.
 */
object PlaybackRecordJson {

    fun header(header: SessionHeader, offset: ZoneOffset): String =
        JsonObjectBuilder()
            .string("kind", PlaybackEventContract.KIND_SESSION_HEADER)
            .string("schema", PlaybackEventContract.SCHEMA)
            .int("schema_version", PlaybackEventContract.VERSION)
            .string("session_id", header.sessionId)
            .string("started_at", Timestamps.iso(header.startedAtMs, offset))
            .long("started_at_ms", header.startedAtMs)
            .string("zone_id", header.zoneId)
            .nested(
                "app",
                JsonObjectBuilder()
                    .string("version_name", header.app.versionName)
                    .int("version_code", header.app.versionCode),
            )
            .nested(
                "device",
                JsonObjectBuilder()
                    .string("manufacturer", header.device.manufacturer)
                    .string("model", header.device.model)
                    .string("android_release", header.device.androidRelease)
                    .int("sdk_int", header.device.sdkInt),
            )
            .nested(
                "spotify",
                header.spotifyApp?.let {
                    JsonObjectBuilder()
                        .string("version_name", it.versionName)
                        .long("version_code", it.versionCode)
                },
            )
            .nested(
                "assumptions",
                JsonObjectBuilder()
                    .string(
                        "track_duration_unit",
                        PlaybackEventContract.ASSUMED_TRACK_DURATION_UNIT,
                    )
                    .string(
                        "playback_position_unit",
                        PlaybackEventContract.ASSUMED_PLAYBACK_POSITION_UNIT,
                    ),
            )
            .toJson()

    fun event(record: PlaybackEventRecord, offset: ZoneOffset): String =
        JsonObjectBuilder()
            .string("kind", PlaybackEventContract.KIND_PLAYBACK_EVENT)
            .string("schema", PlaybackEventContract.SCHEMA)
            .int("schema_version", PlaybackEventContract.VERSION)
            .string("session_id", record.sessionId)
            .int("seq", record.seq)
            .string("type", record.type)
            .string("received_at", Timestamps.iso(record.receivedAtMs, offset))
            .long("received_at_ms", record.receivedAtMs)
            .long("posted_at_ms", record.postedAtMs)
            .long("delivery_latency_ms", record.deliveryLatencyMs)
            .nested(
                "track",
                record.track?.let {
                    JsonObjectBuilder()
                        .string("uri", it.uri)
                        .string("name", it.name)
                        .string("artist", it.artist)
                        .string("album", it.album)
                        .long("duration_ms", it.durationMs)
                },
            )
            .nested(
                "playback",
                record.playback?.let {
                    JsonObjectBuilder()
                        .boolean("is_playing", it.isPlaying)
                        .long("position_ms", it.positionMs)
                },
            )
            .stringMap("raw", record.raw)
            .toJson()

    fun sessionEnd(record: SessionEndRecord, offset: ZoneOffset): String =
        JsonObjectBuilder()
            .string("kind", PlaybackEventContract.KIND_SESSION_END)
            .string("schema", PlaybackEventContract.SCHEMA)
            .int("schema_version", PlaybackEventContract.VERSION)
            .string("session_id", record.sessionId)
            .string("ended_at", Timestamps.iso(record.endedAtMs, offset))
            .long("ended_at_ms", record.endedAtMs)
            .int("event_count", record.eventCount)
            .string("reason", record.reason)
            .toJson()
}

/** ISO-8601 with offset and millisecond precision, e.g. `2026-12-01T10:15:00.500+01:00`. */
object Timestamps {

    /**
     * Fixed three-digit milliseconds. The JDK's `ISO_OFFSET_DATE_TIME` drops
     * trailing zeros (`.500` becomes `.5`), which is valid but makes exports
     * visually inconsistent and harder to diff.
     */
    private val format = java.time.format.DateTimeFormatter.ofPattern(
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
        java.util.Locale.US,
    )

    fun iso(epochMs: Long, offset: ZoneOffset): String =
        java.time.Instant.ofEpochMilli(epochMs).atOffset(offset).format(format)
}
