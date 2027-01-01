package com.afshar.spotifysessionobserver

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile

/** A bounded, normalized snapshot of the *active* capture, never a backup upload.
 * Read off the UI thread; the recorder flushes each complete NDJSON record.
 */
internal object LiveSessionSnapshot {
    private const val MAX_BYTES = 256 * 1024
    private const val MAX_WIRE_BYTES = 60 * 1024
    private const val MAX_EVENTS = 64
    private const val MAX_AGE_MS = 90 * 60_000L
    private const val MAX_POSITION_MS = 24 * 60 * 60_000L
    private val uri = Regex("spotify:(track|episode|chapter):[A-Za-z0-9]{22}")
    private val types = setOf("metadata_changed", "playback_state_changed", "queue_changed", "unknown_broadcast")

    fun active(now: Long = System.currentTimeMillis()): JSONObject? {
        val file = BackupWorker.activeFile ?: return null
        val snapshot = read(file, now)
        // Session stopped or changed during the read; never reuse closed history.
        return snapshot?.takeIf { BackupWorker.activeFile == file }
    }

    internal fun read(file: File, now: Long): JSONObject? {
        return runCatching {
            val lines = RandomAccessFile(file, "r").use { input ->
                val length = input.length()
                if (length <= 0L) return null
                val start = maxOf(0L, length - MAX_BYTES)
                input.seek(start)
                val data = ByteArray((length - start).toInt())
                input.readFully(data)
                val text = data.toString(Charsets.UTF_8)
                // The first line may be partial when sampling the tail. A final
                // incomplete line can be in flight; ignore it rather than guessing.
                text.split('\n').drop(if (start > 0) 1 else 0).dropLast(1).filter { it.isNotBlank() }
            }
            val normalized = ArrayDeque<JSONObject>()
            var session: String? = null
            var lastSeq = 0
            for (line in lines) {
                val row = runCatching { JSONObject(line) }.getOrNull() ?: return null
                if (row.optString("kind") == "session_end") return null
                if (row.optString("kind") != "playback_event") continue
                val sid = row.optString("session_id")
                if (sid.isEmpty() || (session != null && sid != session)) return null
                session = sid
                val seq = row.optInt("seq", 0)
                if (seq <= lastSeq) return null
                lastSeq = seq
                val received = row.optLong("received_at_ms", 0)
                val posted = row.optLong("posted_at_ms", 0).takeIf { it > 0 }
                val at = posted ?: received
                if (received <= 0 || at < now - MAX_AGE_MS || at > now + 30_000L) continue
                val type = row.optString("type")
                if (type !in types) continue
                val raw = row.optJSONObject("raw")
                val t = row.optJSONObject("track")
                val p = row.optJSONObject("playback")
                val out = JSONObject().put("seq", seq).put("type", type).put("received_at_ms", received)
                posted?.let { out.put("posted_at_ms", it) }
                if (raw?.optString("source") == "android_media_session") {
                    out.put("source", "media_session")
                    raw.optLong("position_observed_at_ms", 0)
                        .takeIf { it > 0 && it <= received }?.let { out.put("position_observed_at_ms", it) }
                }
                val cleanTrack = JSONObject()
                str(t, "uri", raw, "id")?.takeIf(uri::matches)?.let { cleanTrack.put("uri", it) }
                str(t, "name", raw, "track")?.let { cleanTrack.put("name", it) }
                str(t, "artist", raw, "artist")?.let { cleanTrack.put("artist", it) }
                str(t, "album", raw, "album")?.let { cleanTrack.put("album", it) }
                numeric(t, "duration_ms", raw, "length", "duration")?.let { cleanTrack.put("duration_ms", it) }
                if (cleanTrack.length() != 0) out.put("track", cleanTrack)
                val cleanPlayback = JSONObject()
                val playing = if (p?.has("is_playing") == true && !p.isNull("is_playing")) p.optBoolean("is_playing")
                    else listOf("playing", "playstate").firstNotNullOfOrNull { key ->
                        raw?.optString(key)?.toBooleanStrictOrNull()
                    }
                playing?.let { cleanPlayback.put("is_playing", it) }
                numeric(p, "position_ms", raw, "playbackPosition", "position")?.let { cleanPlayback.put("position_ms", it) }
                if (cleanPlayback.length() != 0) out.put("playback", cleanPlayback)
                normalized.addLast(out)
                if (normalized.size > MAX_EVENTS) normalized.removeFirst()
            }
            while (normalized.isNotEmpty()) {
                val value = JSONObject().put("version", 1).put("capturedAtMs", now)
                    .put("events", JSONArray(normalized.toList()))
                if (value.toString().toByteArray(Charsets.UTF_8).size <= MAX_WIRE_BYTES) return value
                normalized.removeFirst()
            }
            null
        }.getOrNull()
    }

    private fun str(obj: JSONObject?, k: String, raw: JSONObject?, fallback: String): String? =
        listOf(obj?.optString(k, ""), raw?.optString(fallback, "")).firstOrNull { !it.isNullOrBlank() && it != "null" }
            ?.takeIf { it.length <= 200 }

    private fun numeric(obj: JSONObject?, key: String, raw: JSONObject?, vararg keys: String): Long? =
        (listOf(obj?.optLong(key, -1L)) + keys.map { raw?.optLong(it, -1L) })
            .firstOrNull { it != null && it in 0..MAX_POSITION_MS }
}

/** In-process, foreground-only notification. No timers or network work in the recorder. */
internal object LiveSessionUpdates {
    private val listeners = linkedSetOf<() -> Unit>()
    private var identity: Pair<String, String>? = null
    private var revision = 0L

    @Synchronized fun currentRevision(): Long = revision

    @Synchronized fun subscribe(listener: () -> Unit) { listeners.add(listener) }
    @Synchronized fun unsubscribe(listener: () -> Unit) { listeners.remove(listener) }
    fun publish(record: PlaybackEventRecord) {
        val uri = record.track?.uri ?: return
        val callbacks = synchronized(this) {
            val next = record.sessionId to uri
            if (next == identity) return
            identity = next
            revision++
            listeners.toList()
        }
        callbacks.forEach { runCatching { it() } }
    }
}
