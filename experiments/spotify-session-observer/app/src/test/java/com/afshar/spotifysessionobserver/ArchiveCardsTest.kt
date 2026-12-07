package com.afshar.spotifysessionobserver

import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class ArchiveCardsTest {
    private val newest = Instant.parse("2026-01-02T03:04:05Z")

    private fun play(
        key: String, secondsEarlier: Long, ms: Long = 120_000L,
        uri: String? = "spotify:episode:test", kind: String = "podcast",
    ) = HistoryRow(
        key = key, at = newest.minusSeconds(secondsEarlier).toString(), kind = kind,
        title = "Episode", subtitle = null, uri = uri, listenedMs = ms, run = null,
        session = null, timezone = null, elapsedMs = null, playCount = null, resumed = false,
    )

    @Test fun nearbyPlaysExpandWithoutLosingOriginalTimestampsOrDurations() {
        val records = listOf(play("a", 0), play("b", 20, 2_500), play("c", 30, 70_000))
        assertEquals(HistoryCard(records.first(), groupSize = 3), archiveCards(records, false, emptySet()).single())
        val expanded = archiveCards(records, false, setOf("a"))
        assertEquals(records, expanded.drop(1).map { it.row })
        assertTrue(expanded.drop(1).all { it.child })
    }

    @Test fun groupingDoesNotChainPastFiveMinutesOrAcrossInterveningItems() {
        val records = listOf(
            play("a", 0), play("b", 300), play("c", 301),
            play("d", 302, uri = "spotify:episode:other"), play("e", 303),
            play("f", 304, uri = null), play("g", 305, uri = null),
        )
        val cards = archiveCards(records, false, emptySet())
        assertEquals(listOf("a", "c", "d", "e", "f", "g"), cards.map { it.row.key })
        assertEquals(listOf(2, 1, 1, 1, 1, 1), cards.map { it.groupSize })
    }

    @Test fun expandedGroupCanGrowAcrossPagesAndFilterLeavesRawCursorIntact() {
        val firstPage = listOf(play("a", 0), play("b", 15))
        val nextPage = listOf(play("c", 30, ms = 5_000), play("d", 45, ms = 4_999))
        val records = firstPage + nextPage
        assertEquals(2, archiveCards(firstPage, false, setOf("a")).first().groupSize)
        assertEquals(4, archiveCards(records, false, setOf("a")).first().groupSize)
        val filtered = archiveCards(records, true, setOf("a"))
        assertEquals(listOf("a", "a", "b", "c"), filtered.map { it.row.key })
        assertEquals(3, filtered.first().groupSize)
        assertEquals("d", records.last().key)
        assertTrue(archiveCards(listOf(play("e", 60, ms = 0)), true, emptySet()).isEmpty())
    }

    @Test fun equalTimestampsPreserveBothRecordsAndBadTimestampsRemainSeparate() {
        val records = listOf(play("a", 0), play("b", 0), play("c", 1).copy(at = "invalid"))
        val cards = archiveCards(records, false, setOf("a"))
        assertEquals(listOf("a", "a", "b", "c"), cards.map { it.row.key })
        assertEquals(listOf(2, 1, 1, 1), cards.map { it.groupSize })
    }
}
