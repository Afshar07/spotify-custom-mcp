package com.afshar.spotifysessionobserver

/** Only a confirmed play opens a capture; pauses never extend an existing deadline. */
internal class AutoCaptureWindow(private val idleMs: Long = 15 * 60 * 1000L) {
    var open = false
        private set
    var idleDeadline: Long? = null
        private set

    fun expired(now: Long): Boolean = idleDeadline?.let { now >= it } ?: false

    /** Returns whether the current update belongs in a capture. */
    fun accept(playing: Boolean?, now: Long): Boolean {
        if (expired(now)) reset()
        if (playing == true) {
            open = true
            idleDeadline = null
        } else if (open && idleDeadline == null) {
            idleDeadline = now + idleMs
        }
        return open
    }

    fun reset() {
        open = false
        idleDeadline = null
    }
}

internal fun spotifyItemUri(candidate: String?): String? {
    candidate ?: return null
    val uri = Regex("^spotify:(track|episode):([A-Za-z0-9]{22})$").matchEntire(candidate)
    if (uri != null) return candidate
    val link = Regex("^https://open\\.spotify\\.com/(track|episode)/([A-Za-z0-9]{22})(?:[?#].*)?$")
        .matchEntire(candidate) ?: return null
    return "spotify:${link.groupValues[1]}:${link.groupValues[2]}"
}
