package com.afshar.spotifysessionobserver

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset

private const val DASHBOARD_MAX_DAYS = 90
private const val DURATIONS_PER_DAY = 4
private const val DASHBOARD_MAX_DURATION_MS = Long.MAX_VALUE / (DASHBOARD_MAX_DAYS * DURATIONS_PER_DAY)
private const val DASHBOARD_MAX_TOP_TRACKS = 5
private val DASHBOARD_WINDOWS = setOf(7, 30, 90)

/**
 * One UTC day in the dashboard window. Reported values come from the Spotify
 * archive; estimated values come from Observer captures. Each value is a
 * nonnegative duration in milliseconds. Reported and estimated stay separate in
 * the underlying fields; the computed totals below sum them only for display.
 */
internal data class DashboardDay(
    val date: String,
    val musicReportedMs: Long,
    val musicEstimatedMs: Long,
    val podcastReportedMs: Long,
    val podcastEstimatedMs: Long,
) {
    val reportedMs: Long get() = musicReportedMs + podcastReportedMs
    val estimatedMs: Long get() = musicEstimatedMs + podcastEstimatedMs
    val musicMs: Long get() = musicReportedMs + musicEstimatedMs
    val podcastMs: Long get() = podcastReportedMs + podcastEstimatedMs
    val totalMs: Long get() = musicMs + podcastMs
}

/** A top music track for the window, ranked by positive music time. */
internal data class DashboardTrack(
    val uri: String,
    val title: String?,
    val artist: String?,
    val reportedMs: Long,
    val estimatedMs: Long,
)

/**
 * The private dashboard produced by `public.observer_dashboard`. `days` is the
 * requested window (7, 30 or 90); `daily` is dense, ascending UTC days ending
 * on `asOf`'s UTC date. `asOf` is when the snapshot was computed; `runAt` is
 * when the Observer run last completed and `observedThrough` the latest receipt
 * in that run. `musicCutoff` and `podcastCutoff` are the archive cutoffs.
 * Reported values come from the Spotify archive; estimated values come from
 * Observer captures and are kept in separate fields throughout.
 */
internal data class DashboardData(
    val days: Int,
    val asOf: String,
    val runAt: String?,
    val observedThrough: String?,
    val musicCutoff: String?,
    val podcastCutoff: String?,
    val daily: List<DashboardDay>,
    val topTracks: List<DashboardTrack>,
) {
    val reportedMs: Long get() = daily.sumOf { it.reportedMs }
    val estimatedMs: Long get() = daily.sumOf { it.estimatedMs }
    val musicMs: Long get() = daily.sumOf { it.musicMs }
    val podcastMs: Long get() = daily.sumOf { it.podcastMs }
    val totalMs: Long get() = musicMs + podcastMs
}

/**
 * Strictly decodes `public.observer_dashboard`. Fails closed on any malformed
 * field: `days` must be a supported window (7, 30 or 90) matching
 * `requestedDays`; `daily` must be exactly `days` consecutive UTC dates ending
 * on `asOf`; every timestamp must parse as an ISO instant; durations must be
 * nonnegative integral values bounded to keep aggregate sums from overflowing;
 * and `topTracks` must be at most five nonzero, unique rows. org.json coercion
 * is rejected by requiring exact value types.
 */
internal fun parseDashboard(body: String, requestedDays: Int): DashboardData {
    val root = JSONObject(body)
    val days = root.requiredInt("days")
    if (days != requestedDays) throw JSONException("Dashboard window mismatch")
    if (days !in DASHBOARD_WINDOWS) throw JSONException("Unsupported dashboard window")
    val asOfText = root.requiredString("asOf")
    val asOf = Instant.parse(asOfText)
    val runAtText = root.optionalString("runAt")
    runAtText?.let { Instant.parse(it) }
    val observedThroughText = root.optionalString("observedThrough")
    observedThroughText?.let { Instant.parse(it) }
    val musicCutoffText = root.optionalString("musicCutoff")
    musicCutoffText?.let { Instant.parse(it) }
    val podcastCutoffText = root.optionalString("podcastCutoff")
    podcastCutoffText?.let { Instant.parse(it) }
    val dailyRows = root.optJSONArray("daily") ?: throw JSONException("Missing dashboard days")
    if (dailyRows.length() != days) throw JSONException("Dashboard days not dense")
    val endDate = asOf.atOffset(ZoneOffset.UTC).toLocalDate()
    val daily = List(days) { i ->
        val row = dailyRows.getJSONObject(i)
        val dateText = row.requiredString("date")
        val date = LocalDate.parse(dateText)
        val expected = endDate.minusDays((days - 1 - i).toLong())
        if (date != expected) throw JSONException("Dashboard days not consecutive")
        DashboardDay(
            date = dateText,
            musicReportedMs = row.requiredDuration("musicReportedMs"),
            musicEstimatedMs = row.requiredDuration("musicEstimatedMs"),
            podcastReportedMs = row.requiredDuration("podcastReportedMs"),
            podcastEstimatedMs = row.requiredDuration("podcastEstimatedMs"),
        )
    }
    val trackRows = root.optJSONArray("topTracks") ?: JSONArray()
    if (trackRows.length() > DASHBOARD_MAX_TOP_TRACKS) throw JSONException("Oversized dashboard tracks")
    val seen = HashSet<String>()
    val topTracks = List(trackRows.length()) { i ->
        val row = trackRows.getJSONObject(i)
        val uri = row.requiredString("uri")
        if (!seen.add(uri)) throw JSONException("Duplicate dashboard track")
        val reportedMs = row.requiredDuration("reportedMs")
        val estimatedMs = row.requiredDuration("estimatedMs")
        if (reportedMs + estimatedMs <= 0L) throw JSONException("Non-positive dashboard track time")
        DashboardTrack(
            uri = uri,
            title = row.optionalString("title"),
            artist = row.optionalString("artist"),
            reportedMs = reportedMs,
            estimatedMs = estimatedMs,
        )
    }
    return DashboardData(
        days = days,
        asOf = asOfText,
        runAt = runAtText,
        observedThrough = observedThroughText,
        musicCutoff = musicCutoffText,
        podcastCutoff = podcastCutoffText,
        daily = daily,
        topTracks = topTracks,
    )
}

private fun JSONObject.requiredString(key: String): String =
    opt(key) as? String ?: throw JSONException("Expected string for $key")

private fun JSONObject.optionalString(key: String): String? {
    val value = opt(key)
    if (value == null || value === JSONObject.NULL) return null
    return value as? String ?: throw JSONException("Expected string or null for $key")
}

private fun JSONObject.requiredInt(key: String): Int = when (val value = opt(key)) {
    is Int -> value
    is Long -> {
        val int = value.toInt()
        if (int.toLong() != value) throw JSONException("Integer overflow for $key")
        int
    }
    else -> throw JSONException("Expected integer for $key")
}

private fun JSONObject.requiredDuration(key: String): Long {
    val value = when (val raw = opt(key)) {
        is Int -> raw.toLong()
        is Long -> raw
        else -> throw JSONException("Expected integer for $key")
    }
    if (value < 0L || value > DASHBOARD_MAX_DURATION_MS) {
        throw JSONException("Duration out of range for $key")
    }
    return value
}
