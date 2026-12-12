package com.afshar.spotifysessionobserver

import org.json.JSONException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeParseException

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class DashboardDataTest {
    @Test fun dashboardParsesWindowCutoffsAndTrackRanking() {
        val dashboard = parseDashboard(validDashboard(topTracks =
            """[{"uri":"spotify:track:1","title":"A","artist":"B","reportedMs":60000,"estimatedMs":15000}]""",
        ), 7)
        assertEquals(7, dashboard.days)
        assertEquals("2026-12-12T09:00:00Z", dashboard.asOf)
        assertEquals("2026-12-12T08:00:00Z", dashboard.runAt)
        assertEquals("2026-12-11T23:45:00Z", dashboard.observedThrough)
        assertEquals("2026-12-05T00:00:00Z", dashboard.musicCutoff)
        assertNull(dashboard.podcastCutoff)
        assertEquals(7, dashboard.daily.size)
        assertEquals("2026-12-06", dashboard.daily.first().date)
        assertEquals("2026-12-12", dashboard.daily.last().date)
        assertEquals(60000L, dashboard.daily.first().musicReportedMs)
        val track = dashboard.topTracks.single()
        assertEquals("spotify:track:1", track.uri)
        assertEquals("A", track.title)
        assertEquals("B", track.artist)
        assertEquals(60000L, track.reportedMs)
    }

    @Test fun dayComputedTotalsKeepReportedAndEstimatedSeparateAndSumPerMedia() {
        val day = DashboardDay("2026-12-06", 60000, 15000, 30000, 5000)
        assertEquals(90000L, day.reportedMs)
        assertEquals(20000L, day.estimatedMs)
        assertEquals(75000L, day.musicMs)
        assertEquals(35000L, day.podcastMs)
        assertEquals(110000L, day.totalMs)
    }

    @Test fun dashboardTotalsAggregateAcrossDenseDays() {
        val data = DashboardData(2, "2026-12-12T00:00:00Z", null, null, null, null,
            listOf(
                DashboardDay("2026-12-11", 1000, 100, 2000, 200),
                DashboardDay("2026-12-12", 3000, 300, 4000, 400),
            ),
            emptyList(),
        )
        assertEquals(10000L, data.reportedMs)
        assertEquals(1000L, data.estimatedMs)
        assertEquals(4400L, data.musicMs)
        assertEquals(6600L, data.podcastMs)
        assertEquals(11000L, data.totalMs)
    }

    @Test fun emptyDailyAndTracksProduceZeroTotals() {
        val data = DashboardData(7, "2026-12-12T00:00:00Z", null, null, null, null,
            emptyList(), emptyList())
        assertEquals(0L, data.reportedMs)
        assertEquals(0L, data.estimatedMs)
        assertEquals(0L, data.musicMs)
        assertEquals(0L, data.podcastMs)
        assertEquals(0L, data.totalMs)
    }

    @Test fun nullTrackTitleAndArtistAreAllowed() {
        val track = parseDashboard(validDashboard(topTracks =
            """[{"uri":"spotify:track:1","reportedMs":1,"estimatedMs":0}]""",
        ), 7).topTracks.single()
        assertEquals("spotify:track:1", track.uri)
        assertNull(track.title)
        assertNull(track.artist)
    }

    @Test fun rejectsDaysNotMatchingRequest() {
        assertTrue(runCatching { parseDashboard(validDashboard(days = 7), 30) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsUnsupportedDays() {
        assertTrue(runCatching { parseDashboard("""{"days":45,"asOf":"2026-12-12T00:00:00Z","daily":[]}""", 45) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsMissingDaily() {
        assertTrue(runCatching { parseDashboard("""{"days":7,"asOf":"2026-12-12T00:00:00Z","topTracks":[]}""", 7) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsNotDenseDaily() {
        assertTrue(runCatching { parseDashboard(validDashboard(daily = "[]"), 7) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsNonConsecutiveDates() {
        val shifted = validDashboard(daily = denseDaily("2026-12-13T00:00:00Z", 7))
        assertTrue(runCatching { parseDashboard(shifted, 7) }.exceptionOrNull() is JSONException)
    }

    @Test fun rejectsNegativeTime() {
        val body = validDashboard(daily = denseDaily("2026-12-12T09:00:00Z", 7, musicReportedMs = -1))
        assertTrue(runCatching { parseDashboard(body, 7) }.exceptionOrNull() is JSONException)
    }

    @Test fun rejectsOverflowTime() {
        val body = validDashboard(daily = denseDaily("2026-12-12T09:00:00Z", 7, musicReportedMs = Long.MAX_VALUE))
        assertTrue(runCatching { parseDashboard(body, 7) }.exceptionOrNull() is JSONException)
    }

    @Test fun rejectsCoercedValues() {
        val end = Instant.parse("2026-12-12T09:00:00Z").atOffset(ZoneOffset.UTC).toLocalDate()
        val daily = (0 until 7).joinToString(",", "[", "]") { i ->
            val date = end.minusDays((6 - i).toLong())
            val reported = if (i == 0) "\"60000\"" else "60000"
            """{"date":"$date","musicReportedMs":$reported,"musicEstimatedMs":0,"podcastReportedMs":0,"podcastEstimatedMs":0}"""
        }
        assertTrue(runCatching { parseDashboard(validDashboard(daily = daily), 7) }
            .exceptionOrNull() is JSONException)
        assertTrue(runCatching { parseDashboard("""{"days":"7","asOf":"2026-12-12T00:00:00Z","daily":[]}""", 7) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsInvalidTimestamps() {
        assertTrue(runCatching { parseDashboard(validDashboard(asOf = "not-a-date", daily = "[]"), 7) }
            .exceptionOrNull() is DateTimeParseException)
        assertTrue(runCatching { parseDashboard(validDashboard(musicCutoff = "not-a-date"), 7) }
            .exceptionOrNull() is DateTimeParseException)
    }

    @Test fun rejectsMoreThanFiveTracks() {
        val tracks = (1..6).joinToString(",", "[", "]") { i ->
            """{"uri":"spotify:track:$i","reportedMs":$i,"estimatedMs":0}"""
        }
        assertTrue(runCatching { parseDashboard(validDashboard(topTracks = tracks), 7) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsDuplicateTracks() {
        val tracks = """[{"uri":"spotify:track:1","reportedMs":1,"estimatedMs":0},
                         {"uri":"spotify:track:1","reportedMs":2,"estimatedMs":0}]"""
        assertTrue(runCatching { parseDashboard(validDashboard(topTracks = tracks), 7) }
            .exceptionOrNull() is JSONException)
    }

    @Test fun rejectsZeroTimeTrack() {
        val tracks = """[{"uri":"spotify:track:1","reportedMs":0,"estimatedMs":0}]"""
        assertTrue(runCatching { parseDashboard(validDashboard(topTracks = tracks), 7) }
            .exceptionOrNull() is JSONException)
    }

    private fun denseDaily(asOf: String, days: Int, musicReportedMs: Long = 60_000L): String {
        val end = Instant.parse(asOf).atOffset(ZoneOffset.UTC).toLocalDate()
        return (0 until days).joinToString(",", "[", "]") { i ->
            val date = end.minusDays((days - 1 - i).toLong())
            """{"date":"$date","musicReportedMs":$musicReportedMs,"musicEstimatedMs":0,"podcastReportedMs":0,"podcastEstimatedMs":0}"""
        }
    }

    private fun validDashboard(
        days: Int = 7,
        asOf: String = "2026-12-12T09:00:00Z",
        runAt: String? = "2026-12-12T08:00:00Z",
        observedThrough: String? = "2026-12-11T23:45:00Z",
        musicCutoff: String? = "2026-12-05T00:00:00Z",
        podcastCutoff: String? = null,
        daily: String = denseDaily(asOf, days),
        topTracks: String = "[]",
    ): String {
        val fields = ArrayList<String>()
        fields.add(""""days":$days""")
        fields.add(""""asOf":"$asOf"""")
        runAt?.let { fields.add(""""runAt":"$it"""") }
        observedThrough?.let { fields.add(""""observedThrough":"$it"""") }
        musicCutoff?.let { fields.add(""""musicCutoff":"$it"""") }
        podcastCutoff?.let { fields.add(""""podcastCutoff":"$it"""") }
        fields.add(""""daily":$daily""")
        fields.add(""""topTracks":$topTracks""")
        return "{${fields.joinToString(",")}}"
    }
}
