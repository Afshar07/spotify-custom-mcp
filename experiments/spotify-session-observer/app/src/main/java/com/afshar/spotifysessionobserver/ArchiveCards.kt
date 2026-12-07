package com.afshar.spotifysessionobserver

import java.time.Duration
import java.time.Instant
import java.time.format.DateTimeParseException

internal const val BRIEF_ARCHIVE_PLAY_MS = 5_000L
private val ARCHIVE_GROUP_WINDOW = Duration.ofMinutes(5)

internal data class HistoryCard(
    val row: HistoryRow,
    val groupSize: Int = 1,
    val child: Boolean = false,
)

/** Present chronological archive rows without changing their identity or pagination. */
internal fun archiveCards(
    rows: List<HistoryRow>,
    hideBrief: Boolean,
    expanded: Set<String>,
): List<HistoryCard> {
    val visible = if (hideBrief) rows.filter { it.listenedMs >= BRIEF_ARCHIVE_PLAY_MS } else rows
    return buildList {
        var index = 0
        while (index < visible.size) {
            val head = visible[index]
            var end = index + 1
            if (!head.uri.isNullOrBlank()) {
                while (end < visible.size && canGroup(head, visible[end])) end++
            }
            val count = end - index
            add(HistoryCard(head, groupSize = count))
            if (count > 1 && head.key in expanded) {
                for (i in index until end) add(HistoryCard(visible[i], child = true))
            }
            index = end
        }
    }
}

private fun canGroup(newest: HistoryRow, older: HistoryRow): Boolean {
    if (newest.uri != older.uri || newest.kind != older.kind) return false
    val gap = try {
        Duration.between(Instant.parse(older.at), Instant.parse(newest.at))
    } catch (_: DateTimeParseException) {
        return false
    }
    return !gap.isNegative && gap <= ARCHIVE_GROUP_WINDOW
}
