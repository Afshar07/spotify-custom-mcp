package com.afshar.spotifysessionobserver

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.time.Instant

internal const val PODCAST_CAPTURE_LIMIT = 120
private const val PODCAST_CAPTURE_PAGE_SIZE = 40
internal const val MAX_PODCAST_CAPTURE_BYTES = 2 * 1024 * 1024
private const val MAX_DOWNLOAD_BYTES = 12L * 1024 * 1024
internal const val MAX_MUSIC_URIS_PER_CAPTURE = 200
private val captureName = Regex("^([0-9]{8}T[0-9]{6}Z-[a-f0-9]+)-([a-f0-9]{64})[.]ndjson$")
private val episodeUri = Regex("^spotify:episode:[A-Za-z0-9]{1,64}$")
private val trackUri = Regex("^spotify:track:[A-Za-z0-9]{1,64}$")

internal data class PodcastCaptureObject(val name: String, val size: Int)
internal data class PodcastCapture(val id: String, val episodes: Map<String, ObservedEpisode>)
internal data class ObservedEpisode(val uri: String, val title: String?, val show: String?, val atMs: Long)
internal data class SyncedPodcastSession(val lastSeenMs: Long, val episodes: List<ObservedEpisode>)
internal data class SyncedPodcasts(
    val captures: Int,
    val distinctEpisodes: Int,
    val latest: List<SyncedPodcastSession>,
    val incomplete: Boolean,
)

/** Combined per-capture parse: podcast episodes plus positive music observations. */
private data class ParsedCapture(
    val id: String,
    val episodes: Map<String, ObservedEpisode>,
    val tracks: Map<String, Long>,
    val tracksTruncated: Boolean,
)

internal fun parsePodcastCaptureObjects(body: String): List<PodcastCaptureObject> {
    val rows = JSONArray(body)
    if (rows.length() > PODCAST_CAPTURE_PAGE_SIZE) throw IOException("Oversized capture listing")
    return List(rows.length()) { i ->
        val row = rows.getJSONObject(i)
        PodcastCaptureObject(row.getString("name"), row.optJSONObject("metadata")?.optInt("size", -1) ?: -1)
    }
}

/** App-local cache of compact results only. Called on the Insights loader's serial executor. */
internal class SyncedPodcastReader {
    private val cache = mutableMapOf<String, ParsedCapture>()
    private var owner: BackupIdentity? = null

    fun fetch(
        identity: BackupIdentity,
        cutoff: String?,
        list: (offset: Int, limit: Int) -> List<PodcastCaptureObject>,
        download: (key: String) -> ByteArray,
        active: () -> Boolean,
    ): SyncedPodcasts {
        if (owner != identity) {
            cache.clear()
            owner = identity
        }
        try {
            return readPodcasts(identity.user, cutoff, list, download, active)
        } finally {
            if (!active()) {
                cache.clear()
                owner = null
            }
        }
    }

    fun fetchMusic(
        identity: BackupIdentity,
        cutoff: String?,
        list: (offset: Int, limit: Int) -> List<PodcastCaptureObject>,
        download: (key: String) -> ByteArray,
        active: () -> Boolean,
    ): SyncedMusic {
        if (owner != identity) {
            cache.clear()
            owner = identity
        }
        try {
            return readMusic(identity.user, cutoff, list, download, active)
        } finally {
            if (!active()) {
                cache.clear()
                owner = null
            }
        }
    }

    /** Lists, downloads, verifies and parses captures once, sharing the parsed cache. */
    private fun load(
        user: String,
        list: (offset: Int, limit: Int) -> List<PodcastCaptureObject>,
        download: (key: String) -> ByteArray,
        active: () -> Boolean,
    ): Pair<List<ParsedCapture>, Boolean> {
        val listed = ArrayList<PodcastCaptureObject>()
        var incomplete = false
        for (offset in 0..PODCAST_CAPTURE_LIMIT step PODCAST_CAPTURE_PAGE_SIZE) {
            if (!active()) throw HistoryAccountChanged()
            val page = list(offset, PODCAST_CAPTURE_PAGE_SIZE)
            if (offset == PODCAST_CAPTURE_LIMIT) {
                incomplete = page.isNotEmpty()
                break
            }
            listed.addAll(page)
            if (page.size < PODCAST_CAPTURE_PAGE_SIZE) break
        }
        val candidates = listed.mapNotNull { item ->
            captureName.matchEntire(item.name)?.let { item to it.groupValues[2] }
        }.distinctBy { it.second }
        cache.keys.retainAll(candidates.mapTo(HashSet()) { it.second })
        var remaining = MAX_DOWNLOAD_BYTES
        val captures = ArrayList<ParsedCapture>()
        for ((item, hash) in candidates) {
            if (!active()) throw HistoryAccountChanged()
            var capture = cache[hash]
            if (capture == null) {
                if (item.size !in 1..MAX_PODCAST_CAPTURE_BYTES || item.size > remaining) {
                    incomplete = true
                    continue
                }
                remaining -= item.size
                capture = try {
                    val bytes = download("$user/${item.name}")
                    if (bytes.size != item.size || CaptureBackup.sha256(ByteArrayInputStream(bytes)) != hash) {
                        throw IOException("Capture could not be verified")
                    }
                    parseCapture(bytes.toString(Charsets.UTF_8)).also { cache[hash] = it }
                } catch (_: JSONException) {
                    incomplete = true
                    continue
                } catch (e: IOException) {
                    if (e is InsightsAccessExpired || e is InsightsAccessDenied || e is HistoryAccountChanged) throw e
                    incomplete = true
                    continue
                }
            }
            captures += capture
        }
        if (!active()) throw HistoryAccountChanged()
        return captures to incomplete
    }

    private fun readPodcasts(
        user: String,
        cutoff: String?,
        list: (offset: Int, limit: Int) -> List<PodcastCaptureObject>,
        download: (key: String) -> ByteArray,
        active: () -> Boolean,
    ): SyncedPodcasts {
        val (captures, incomplete) = load(user, list, download, active)
        val cutoffMs = cutoff?.let { Instant.parse(it).toEpochMilli() } ?: Long.MIN_VALUE
        val recent = captures.flatMap { capture ->
            capture.episodes.values.filter { it.atMs > cutoffMs }.map { capture.id to it }
        }
        val order = compareByDescending<ObservedEpisode> { it.atMs }.thenBy { it.uri }
            .thenBy { it.title == null }.thenBy { it.title }.thenBy { it.show }
        val sessions = recent.groupBy({ it.first }, { it.second }).entries.sortedBy { it.key }.map { (_, rows) ->
            val episodes = rows.sortedWith(order).distinctBy { it.uri }
            SyncedPodcastSession(episodes.first().atMs, episodes)
        }.sortedByDescending { it.lastSeenMs }
        return SyncedPodcasts(sessions.size, recent.map { it.second.uri }.distinct().size, sessions.take(5), incomplete)
    }

    private fun readMusic(
        user: String,
        cutoff: String?,
        list: (offset: Int, limit: Int) -> List<PodcastCaptureObject>,
        download: (key: String) -> ByteArray,
        active: () -> Boolean,
    ): SyncedMusic {
        val (captures, incomplete) = load(user, list, download, active)
        val cutoffMs = cutoff?.let { Instant.parse(it).toEpochMilli() } ?: Long.MIN_VALUE
        val lastSeenByUri = mutableMapOf<String, Long>()
        val contributing = HashSet<String>()
        var truncated = false
        for (capture in captures) {
            if (capture.tracksTruncated) truncated = true
            var contributed = false
            for ((uri, posted) in capture.tracks) {
                // Stale evidence: only keep clocks strictly after the archive cutoff.
                if (posted > cutoffMs) {
                    contributed = true
                    val previous = lastSeenByUri[uri]
                    if (previous == null || posted > previous) lastSeenByUri[uri] = posted
                }
            }
            if (contributed) contributing.add(capture.id)
        }
        return SyncedMusic(contributing.size, lastSeenByUri, incomplete || truncated)
    }
}

internal fun parsePodcastCapture(body: String): PodcastCapture =
    parseCapture(body).let { PodcastCapture(it.id, it.episodes) }

internal fun parseMusicCapture(body: String): Map<String, Long> = parseCapture(body).tracks

private fun parseCapture(body: String): ParsedCapture {
    val lines = body.lineSequence().filter { it.isNotBlank() }.iterator()
    if (!lines.hasNext()) throw IOException("Empty capture")
    val header = JSONObject(lines.next())
    val id = header.getString("session_id")
    val start = header.getLong("started_at_ms")
    if (header.optString("kind") != PlaybackEventContract.KIND_SESSION_HEADER ||
        header.optString("schema") != PlaybackEventContract.SCHEMA ||
        header.optInt("schema_version") != PlaybackEventContract.VERSION ||
        id.isBlank() || start <= 0L) throw IOException("Invalid capture header")

    val episodes = mutableMapOf<String, ObservedEpisode>()
    val tracks = mutableMapOf<String, Long>()
    var tracksTruncated = false
    while (lines.hasNext()) {
        val row = JSONObject(lines.next())
        if (row.optString("kind") != PlaybackEventContract.KIND_PLAYBACK_EVENT ||
            row.optString("session_id") != id ||
            row.optString("type") != PlaybackEventContract.TYPE_PLAYBACK_STATE_CHANGED) continue
        val raw = row.optJSONObject("raw")
        val typed = row.optJSONObject("track")
        val playback = row.optJSONObject("playback")
        val playing = playback?.opt("is_playing") as? Boolean
            ?: (raw.cleanText("playing") ?: raw.cleanText("playstate"))?.toBooleanStrictOrNull()
        if (playing != true) continue
        val uri = typed.cleanText("uri") ?: raw.cleanText("id") ?: continue
        if (episodeUri.matches(uri)) {
            val posted = row.optLong("posted_at_ms", 0)
            val at = if (posted > 0) posted else row.optLong("received_at_ms", 0)
            // Reject stale broadcasts replayed into a later capture.
            if (at < start - 2_000L || at <= 0L) continue
            val previous = episodes[uri]
            if (previous != null && previous.atMs > at) continue
            episodes[uri] = ObservedEpisode(uri,
                typed.cleanText("name") ?: raw.cleanText("track") ?: previous?.title,
                typed.cleanText("album") ?: raw.cleanText("album") ?: previous?.show,
                at)
        } else if (trackUri.matches(uri)) {
            // Music observations key on Spotify's posted clock only. A missing
            // clock is never back-filled from receipt time, so listening time is
            // not inferred from delivery.
            val posted = row.optLong("posted_at_ms", 0)
            if (posted <= 0L) continue
            // Contradictory: a posted clock before the session header is a replay
            // of a stale broadcast into a later capture.
            if (posted < start - 2_000L) continue
            val previous = tracks[uri]
            if (previous != null && previous >= posted) continue
            if (tracks.size >= MAX_MUSIC_URIS_PER_CAPTURE && !tracks.containsKey(uri)) {
                tracksTruncated = true
                continue
            }
            tracks[uri] = posted
        }
    }
    return ParsedCapture(id, episodes, tracks, tracksTruncated)
}

private fun JSONObject?.cleanText(name: String): String? =
    (this?.opt(name) as? String)?.trim()?.takeIf { it.isNotEmpty() }?.take(256)
