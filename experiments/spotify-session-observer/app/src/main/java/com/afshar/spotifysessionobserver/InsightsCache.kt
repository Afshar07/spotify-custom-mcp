package com.afshar.spotifysessionobserver

internal data class InsightsSnapshot(val overview: InsightsOverview, val favorites: InsightsFavorites)

/** Holds one private snapshot in process memory. All accesses are on the UI thread. */
internal class InsightsCache(private val elapsedMillis: () -> Long) {
    private data class Entry(
        val owner: BackupIdentity,
        val snapshot: InsightsSnapshot,
        val fetchedAt: Long,
    )

    private var entry: Entry? = null

    fun fresh(owner: BackupIdentity): InsightsSnapshot? {
        retain(owner)
        val cached = entry ?: return null
        if (elapsedMillis() - cached.fetchedAt !in 0L until TTL_MILLIS) {
            entry = null
            return null
        }
        return cached.snapshot
    }

    fun store(owner: BackupIdentity, snapshot: InsightsSnapshot) {
        entry = Entry(owner, snapshot, elapsedMillis())
    }

    fun retain(owner: BackupIdentity?) {
        if (entry?.owner != owner) entry = null
    }

    fun invalidate(owner: BackupIdentity?) {
        if (entry?.owner == owner) entry = null
    }

    companion object {
        private const val TTL_MILLIS = 60 * 60 * 1000L
    }
}
