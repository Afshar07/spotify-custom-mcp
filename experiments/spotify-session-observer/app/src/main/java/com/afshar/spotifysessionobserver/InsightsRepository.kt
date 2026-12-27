package com.afshar.spotifysessionobserver

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException

internal class InsightsAccessExpired : IOException()
internal class InsightsAccessDenied : IOException()

internal data class InsightShare(
    val records: Long, val sustainedRecords: Long, val minutes: Double,
    val recordPct: Double, val sustainedPct: Double, val durationPct: Double,
)

internal data class InsightYear(
    val year: Int, val firstRecords: Long, val previousRecords: Long,
    val unknownRecords: Long, val firstDurationPct: Double?,
    val listenedMs: Long = 0, val positiveRecords: Long = 0,
)

internal data class InsightsOverview(
    val archiveCutoff: String?, val computedAt: String?,
    val musicRecords: Long, val musicHours: Double, val tracks: Int,
    val cohorts: Map<String, InsightShare>, val years: List<InsightYear>,
    val metricVersion: Int = 1,
    val coverageStart: String? = null,
    val positiveRecords: Long = 0,
    val zeroRecords: Long = 0,
    val listenedMs: Long = 0,
)

internal data class InsightTrack(
    val uri: String, val title: String?, val artist: String?,
    val sustainedDays: Int, val sustainedRecords: Int, val sustainedMinutes: Long,
    val lastRecordAt: String, val dormantDays: Int,
    val sustainedWeeks: Int = 0, val positiveRecords: Long = 0,
)

internal data class InsightsFavorites(
    val archiveCutoff: String?, val computedAt: String?, val tracks: List<InsightTrack>,
)

/**
 * Post-cutoff music observations from synced Observer captures. Produced by
 * `SyncedPodcastReader.fetchMusic` (implemented in SyncedPodcasts.kt, paired
 * change) with the same arguments as `fetch`. Values are observation evidence,
 * not listening time, and never modify the Spotify archive.
 */
internal data class SyncedMusic(
    val captures: Int,
    val lastSeenByUri: Map<String, Long>,
    val incomplete: Boolean,
)

internal fun insightsPayload(mode: String): JSONObject = JSONObject().put("p_mode", mode)

internal fun parseInsightShare(value: JSONObject): InsightShare = InsightShare(
    records = value.optLong("records"),
    sustainedRecords = value.optLong("sustainedRecords"),
    minutes = value.optDouble("minutes", 0.0),
    recordPct = value.optDouble("recordPct", 0.0),
    sustainedPct = value.optDouble("sustainedPct", 0.0),
    durationPct = value.optDouble("durationPct", 0.0),
)

internal fun parseInsightsOverview(body: String): InsightsOverview {
    val root = JSONObject(body)
    if (!root.optBoolean("ready")) throw InsightsNotReady()
    val cohorts = mutableMapOf<String, InsightShare>()
    val raw = root.optJSONObject("cohorts") ?: JSONObject()
    for (key in raw.keys()) cohorts[key] = parseInsightShare(raw.getJSONObject(key))
    val years = root.optJSONArray("years") ?: JSONArray()
    return InsightsOverview(
        archiveCutoff = root.text("archiveCutoff"),
        computedAt = root.text("computedAt"),
        musicRecords = root.optLong("musicRecords"),
        musicHours = root.optDouble("musicHours", 0.0),
        tracks = root.optInt("tracks"),
        cohorts = cohorts,
        years = List(years.length()) { i ->
            val y = years.getJSONObject(i)
            InsightYear(
                year = y.optInt("yr"),
                firstRecords = y.optLong("first_records"),
                previousRecords = y.optLong("previous_records"),
                unknownRecords = y.optLong("unknown_records"),
                firstDurationPct = if (y.isNull("first_duration_pct")) null else y.getDouble("first_duration_pct"),
                listenedMs = y.optLong("listened_ms"),
                positiveRecords = y.optLong("positive_records"),
            )
        },
        metricVersion = root.optInt("metricVersion", 1),
        coverageStart = root.text("coverageStart"),
        positiveRecords = root.optLong("positiveRecords"),
        zeroRecords = root.optLong("zeroRecords"),
        listenedMs = root.optLong("listenedMs"),
    )
}

/** True when the overview and favorites came from the same computed snapshot. */
internal fun insightsSnapshotMatches(overview: InsightsOverview, favorites: InsightsFavorites): Boolean =
    overview.archiveCutoff == favorites.archiveCutoff && overview.computedAt == favorites.computedAt

/** Returns the tracks not observed after the cutoff, paired with the number hidden. */
internal fun filterObservedTracks(tracks: List<InsightTrack>, observedUris: Set<String>): Pair<List<InsightTrack>, Int> {
    val visible = tracks.filter { it.uri !in observedUris }
    return visible to (tracks.size - visible.size)
}

internal fun parseInsightsFavorites(body: String): InsightsFavorites {
    val root = JSONObject(body)
    if (!root.optBoolean("ready")) throw InsightsNotReady()
    val rows = root.optJSONArray("tracks") ?: JSONArray()
    if (rows.length() > 25) throw JSONException("Oversized favorites list")
    return InsightsFavorites(
        archiveCutoff = root.text("archiveCutoff"),
        computedAt = root.text("computedAt"),
        tracks = List(rows.length()) { i ->
            val row = rows.getJSONObject(i)
            val minutes = row.optDouble("sustainedMinutes", 0.0)
            InsightTrack(
                uri = row.getString("uri"),
                title = row.text("title"),
                artist = row.text("artist"),
                sustainedDays = row.optInt("sustainedDays"),
                sustainedRecords = row.optInt("sustainedRecords"),
                sustainedMinutes = Math.round(minutes),
                lastRecordAt = row.getString("lastRecordAt"),
                dormantDays = row.optInt("dormantDays"),
                sustainedWeeks = row.optInt("sustainedWeeks"),
                positiveRecords = row.optLong("positiveRecords"),
            )
        },
    )
}

internal class InsightsNotReady : IOException()

internal class InsightsRepository(private val state: BackupState) {
    private val syncedPodcasts = SyncedPodcastReader()
    private var cachedIdentity: BackupIdentity? = null
    private var cachedSession: AuthSession? = null

    /** Invoked from the Insights screen's serial background executor. */
    fun snapshot(identity: BackupIdentity, active: () -> Boolean): InsightsSnapshot {
        val overview = parseInsightsOverview(call(identity, "overview", active))
        val favorites = parseInsightsFavorites(call(identity, "forgotten_favorites", active))
        if (!insightsSnapshotMatches(overview, favorites)) {
            throw IOException("The Insights snapshot changed during the request")
        }
        return InsightsSnapshot(overview, favorites)
    }

    fun wrapped(identity: BackupIdentity, active: () -> Boolean): String =
        authenticated(identity, active) { SupabaseStorage.wrapped(it) }

    /** The private dashboard produced by `public.observer_dashboard`. */
    fun dashboard(identity: BackupIdentity, active: () -> Boolean, days: Int): DashboardData =
        parseDashboard(authenticated(identity, active) { SupabaseStorage.dashboard(it, days) }, days)

    /**
     * Post-cutoff music observations from synced Observer captures, checked on demand.
     * These are observations, not archive listening time; the archive is never modified.
     */
    fun music(identity: BackupIdentity, active: () -> Boolean, cutoff: String?): SyncedMusic =
        syncedPodcasts.fetchMusic(identity, cutoff,
            list = { offset, limit ->
                authenticated(identity, active) { SupabaseStorage.listPodcastCaptures(it, identity.user, offset, limit) }
            },
            download = { key ->
                authenticated(identity, active) { SupabaseStorage.podcastCapture(it, key) }
            },
            active = { active() && identity.matches(state) })

    fun podcasts(identity: BackupIdentity, active: () -> Boolean): PodcastInsights {
        val archive = parsePodcastInsights(call(identity, "podcasts", active))
        val recent = try {
            syncedPodcasts.fetch(identity, archive.archiveCutoff,
                list = { offset, limit ->
                    authenticated(identity, active) { SupabaseStorage.listPodcastCaptures(it, identity.user, offset, limit) }
                },
                download = { key ->
                    authenticated(identity, active) { SupabaseStorage.podcastCapture(it, key) }
                },
                active = { active() && identity.matches(state) })
        } catch (_: JSONException) {
            null
        } catch (e: IOException) {
            if (e is HistoryAccountChanged || e is InsightsAccessExpired ||
                (e is SyncFailure && e.action == SyncFailure.Action.SIGN_IN)) throw e
            null // Keep the separately authenticated archive useful when Storage is unavailable.
        }
        return archive.copy(synced = recent)
    }

    private fun call(identity: BackupIdentity, mode: String, active: () -> Boolean): String =
        authenticated(identity, active) { SupabaseStorage.insights(it, mode) }

    private fun <T> authenticated(identity: BackupIdentity, active: () -> Boolean, request: (String) -> T): T {
        fun current() = active() && identity.matches(state)
        if (!current()) throw HistoryAccountChanged()
        if (cachedIdentity != identity) {
            cachedIdentity = identity
            cachedSession = null
        }
        fun fresh(): AuthSession =
            BackupSessions.refresh(state, identity, ::current) ?: throw HistoryAccountChanged()
        val token = cachedSession ?: fresh().also { cachedSession = it }
        val result = try {
            request(token.access)
        } catch (_: InsightsAccessExpired) {
            cachedSession = null
            val renewed = fresh().also { cachedSession = it }
            request(renewed.access)
        }
        if (!current()) throw HistoryAccountChanged()
        return result
    }
}

private fun JSONObject.text(key: String): String? = if (isNull(key)) null else getString(key)
