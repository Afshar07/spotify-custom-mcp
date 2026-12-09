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
    val unknownRecords: Long, val firstDurationPct: Double,
)

internal data class InsightsOverview(
    val archiveCutoff: String?, val computedAt: String?,
    val musicRecords: Long, val musicHours: Double, val tracks: Int,
    val cohorts: Map<String, InsightShare>, val years: List<InsightYear>,
)

internal data class InsightTrack(
    val uri: String, val title: String?, val artist: String?,
    val sustainedDays: Int, val sustainedRecords: Int, val sustainedMinutes: Long,
    val lastRecordAt: String, val dormantDays: Int,
)

internal data class InsightsFavorites(
    val archiveCutoff: String?, val computedAt: String?, val tracks: List<InsightTrack>,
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
                firstDurationPct = y.optDouble("first_duration_pct", 0.0),
            )
        },
    )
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
        if (overview.archiveCutoff != favorites.archiveCutoff || overview.computedAt != favorites.computedAt) {
            throw IOException("The Insights snapshot changed during the request")
        }
        return InsightsSnapshot(overview, favorites)
    }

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
