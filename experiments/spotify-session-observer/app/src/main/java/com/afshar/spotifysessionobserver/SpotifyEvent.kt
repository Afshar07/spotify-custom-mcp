package com.afshar.spotifysessionobserver

/**
 * One received Spotify broadcast.
 *
 * [timeSentMs] and [deliveryLatencyMs] are null when Spotify did not send the
 * documented `timeSent` extra. [fields] always contains the documented extras
 * for the action in the documented order; a null value means the extra was
 * absent or blank.
 *
 * [track] and [playback] are the typed view used by the exported session
 * contract; [rawExtras] keeps every extra exactly as received so undocumented
 * keys stay visible in real-session data.
 */
data class SpotifyEvent(
    val action: String,
    val type: SpotifyEventType,
    val receivedAtMs: Long,
    val timeSentMs: Long?,
    val deliveryLatencyMs: Long?,
    val fields: List<Field>,
    val track: TrackSnapshot? = null,
    val playback: PlaybackSnapshot? = null,
    val rawExtras: Map<String, String> = emptyMap(),
) {
    data class Field(val name: String, val value: String?)
}
