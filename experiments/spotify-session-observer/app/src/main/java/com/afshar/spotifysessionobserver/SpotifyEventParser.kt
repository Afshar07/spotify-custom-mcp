package com.afshar.spotifysessionobserver

/**
 * Pure parser for the extras documented at
 * https://developer.spotify.com/documentation/android/tutorials/android-media-notifications
 *
 * Kept free of Android imports so the parsing rules are covered by plain JVM
 * unit tests.
 */
object SpotifyEventParser {

    fun parse(
        action: String?,
        extras: Map<String, Any?>,
        receivedAtMs: Long,
    ): SpotifyEvent {
        val type = SpotifyEventType.fromAction(action)
        val timeSentMs = extras.long("timeSent")?.takeIf { it > 0L }

        val fields = when (type) {
            SpotifyEventType.METADATA_CHANGED -> listOf(
                SpotifyEvent.Field("id", extras.string("id")),
                SpotifyEvent.Field("artist", extras.string("artist")),
                SpotifyEvent.Field("album", extras.string("album")),
                SpotifyEvent.Field("track", extras.string("track")),
                // The linked docs say seconds, but Spotify Android sends ms.
                SpotifyEvent.Field("length", extras.long("length")?.toString()),
            )

            SpotifyEventType.PLAYBACK_STATE_CHANGED -> listOf(
                SpotifyEvent.Field("playing", extras.boolean("playing")?.toString()),
                SpotifyEvent.Field("playbackPosition", extras.long("playbackPosition")?.toString()),
            )

            SpotifyEventType.QUEUE_CHANGED,
            SpotifyEventType.UNKNOWN,
            -> emptyList()
        }

        return SpotifyEvent(
            action = action.orEmpty(),
            type = type,
            receivedAtMs = receivedAtMs,
            timeSentMs = timeSentMs,
            deliveryLatencyMs = timeSentMs?.let { receivedAtMs - it },
            fields = fields,
            track = extras.trackSnapshot(type),
            playback = if (type == SpotifyEventType.PLAYBACK_STATE_CHANGED) {
                PlaybackSnapshot(
                    isPlaying = extras.boolean("playing"),
                    positionMs = extras.long("playbackPosition"),
                )
            } else {
                null
            },
            rawExtras = extras.asStringMap(),
        )
    }

    /**
     * Spotify 9.2.2 also puts full track metadata in `playbackstatechanged`, and
     * a session that starts mid-track has no `metadata_changed` at all. Taking
     * identity whenever a broadcast carries it means the first segment of a
     * session is attributable instead of unknown.
     *
     * A cleared state (empty strings, `length` 0) yields null rather than an
     * empty snapshot.
     */
    private fun Map<String, Any?>.trackSnapshot(type: SpotifyEventType): TrackSnapshot? {
        if (type != SpotifyEventType.METADATA_CHANGED &&
            type != SpotifyEventType.PLAYBACK_STATE_CHANGED
        ) {
            return null
        }

        return TrackSnapshot(
            uri = string("id"),
            name = string("track"),
            artist = string("artist"),
            album = string("album"),
            // 0 is what Spotify sends when it clears state, not a real duration.
            durationMs = long("length")?.takeIf { it > 0L },
        ).takeUnless { it.isEmpty }
    }

    private fun Map<String, Any?>.asStringMap(): Map<String, String> =
        buildMap {
            this@asStringMap.forEach { (key, value) ->
                if (value != null) put(key, value.toString())
            }
        }

    private fun Map<String, Any?>.string(key: String): String? =
        this[key]?.toString()?.takeIf { it.isNotBlank() }

    private fun Map<String, Any?>.long(key: String): Long? = when (val value = this[key]) {
        is Number -> value.toLong()
        is String -> value.trim().toLongOrNull()
        else -> null
    }

    private fun Map<String, Any?>.boolean(key: String): Boolean? = when (val value = this[key]) {
        is Boolean -> value
        is String -> when (value.trim().lowercase()) {
            "true" -> true
            "false" -> false
            else -> null
        }

        else -> null
    }
}
