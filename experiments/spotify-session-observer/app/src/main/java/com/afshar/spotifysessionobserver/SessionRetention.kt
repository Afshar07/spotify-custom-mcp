package com.afshar.spotifysessionobserver

import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Keeps the sessions directory bounded.
 *
 * Records are real listening history, so this only deletes the app's own
 * exports, oldest first, and only when a limit is actually exceeded. Pruning
 * runs at startup, before a new session is created, so it can never touch the
 * file currently being written.
 */
object SessionRetention {

    const val MAX_AGE_DAYS = 90
    const val MAX_TOTAL_BYTES = 100L * 1024 * 1024

    /**
     * Deletes `.ndjson` sessions older than [maxAgeDays], then the oldest files
     * until the directory is under [maxTotalBytes]. Returns how many files were
     * deleted.
     */
    fun prune(
        directory: File,
        nowMs: Long,
        maxAgeDays: Int = MAX_AGE_DAYS,
        maxTotalBytes: Long = MAX_TOTAL_BYTES,
        canDelete: (File) -> Boolean = { true },
    ): Int {
        val sessions = directory.listFiles()
            ?.filter { it.isFile && it.name.endsWith(".ndjson") }
            ?.sortedBy { it.lastModified() }
            ?: return 0

        val maxAgeMs = TimeUnit.DAYS.toMillis(maxAgeDays.toLong())
        var removed = 0
        val remaining = mutableListOf<File>()

        for (file in sessions) {
            if (nowMs - file.lastModified() > maxAgeMs && canDelete(file) && file.delete()) {
                removed += 1
            } else {
                remaining += file
            }
        }

        var totalBytes = remaining.sumOf { it.length() }
        for (file in remaining) {
            if (totalBytes <= maxTotalBytes) break
            val size = file.length()
            if (canDelete(file) && file.delete()) {
                removed += 1
                totalBytes -= size
            }
        }

        return removed
    }
}
