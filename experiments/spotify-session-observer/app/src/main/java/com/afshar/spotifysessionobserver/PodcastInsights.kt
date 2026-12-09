package com.afshar.spotifysessionobserver

import org.json.JSONObject

internal data class PodcastInsights(
    val archiveCutoff: String?,
    val listenedMs: Long,
    val records: Long,
    val episodes: Long,
    val shows: Long,
    val years: List<PodcastYear>,
    val topShows: List<PodcastShow>,
    val synced: SyncedPodcasts? = null,
)

internal data class PodcastYear(val year: Int, val listenedMs: Long)
internal data class PodcastShow(val title: String, val listenedMs: Long, val episodes: Long)

internal fun parsePodcastInsights(body: String): PodcastInsights {
    val root = JSONObject(body)
    if (!root.optBoolean("ready")) throw InsightsNotReady()
    val years = root.getJSONArray("years")
    val shows = root.getJSONArray("topShows")
    return PodcastInsights(
        archiveCutoff = root.optString("archiveCutoff").takeUnless { root.isNull("archiveCutoff") || it.isBlank() },
        listenedMs = root.getLong("listenedMs"),
        records = root.getLong("podcastRecords"),
        episodes = root.getLong("episodes"),
        shows = root.getLong("shows"),
        years = List(years.length()) { i ->
            years.getJSONObject(i).let { PodcastYear(it.getInt("year"), it.getLong("listenedMs")) }
        },
        topShows = List(shows.length()) { i ->
            shows.getJSONObject(i).let { PodcastShow(it.getString("show"), it.getLong("listenedMs"), it.getLong("episodes")) }
        },
    )
}
