package com.afshar.spotifysessionobserver

import android.view.View
import android.widget.TextView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class InsightsTest {
    @Test fun homeOpensDashboard() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { c ->
            val home = c.get()
            home.findViewById<View>(R.id.open_insights).performClick()
            assertEquals(DashboardActivity::class.java.name, shadowOf(home).nextStartedActivity.component?.className)
        }
    }

    @Test fun signedOutScreenShowsSetupAndNoContent() {
        Robolectric.buildActivity(InsightsActivity::class.java).setup().use { c ->
            val screen = c.get()
            val configured = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
            val expected = if (configured) R.string.insights_sign_in else R.string.insights_not_configured
            assertEquals(screen.getString(expected), screen.findViewById<TextView>(R.id.insights_status).text.toString())
            assertEquals(0, screen.findViewById<android.widget.LinearLayout>(R.id.insights_content).childCount)
        }
    }

    @Test fun requestPayloadCarriesMode() {
        assertEquals("overview", insightsPayload("overview").getString("p_mode"))
        assertEquals("forgotten_favorites", insightsPayload("forgotten_favorites").getString("p_mode"))
    }

    @Test fun overviewParsesCohortsAndYears() {
        val overview = parseInsightsOverview(
            """{"mode":"overview","ready":true,"archiveCutoff":"2026-09-12T14:25:55+00:00",
               "computedAt":"2026-12-08T14:05:38+00:00","musicRecords":345986,"musicHours":4754.3,"tracks":9521,
               "cohorts":{
                 "first":{"records":9614,"sustainedRecords":3020,"minutes":8593.2,"recordPct":2.78,"sustainedPct":3.19,"durationPct":3.01},
                 "previous":{"records":336372,"sustainedRecords":91588,"minutes":276665.9,"recordPct":97.22,"sustainedPct":96.81,"durationPct":96.99}},
               "years":[{"yr":2026,"first_records":652,"previous_records":18356,"unknown_records":0,"first_duration_pct":3.35}]}""",
        )
        assertEquals("2026-09-12T14:25:55+00:00", overview.archiveCutoff)
        assertEquals(9521, overview.tracks)
        assertEquals(96.99, overview.cohorts.getValue("previous").durationPct, 0.001)
        assertEquals(3.35, overview.years.single().firstDurationPct ?: Double.NaN, 0.001)
    }

    @Test fun favoritesParseIntoBoundedRows() {
        val favorites = parseInsightsFavorites(
            """{"mode":"forgotten_favorites","ready":true,"archiveCutoff":"2026-09-12T14:25:55+00:00",
               "tracks":[{"uri":"spotify:track:3LlAyCYU26dvFZBDUIMb7a","title":"Demons","artist":"Imagine Dragons",
               "sustainedDays":138,"sustainedRecords":176,"sustainedMinutes":482.5,
               "lastRecordAt":"2024-08-29T16:33:16+00:00","lastSustainedAt":"2024-07-03T17:42:59+00:00",
               "dormantDays":743}]}""",
        )
        val track = favorites.tracks.single()
        assertEquals("Demons", track.title)
        assertEquals(138, track.sustainedDays)
        assertEquals(483, track.sustainedMinutes)
        assertEquals(743, track.dormantDays)
    }

    @Test fun notReadyPayloadIsRejected() {
        val failure = runCatching { parseInsightsOverview("""{"mode":"overview","ready":false}""") }.exceptionOrNull()
        assertTrue(failure is InsightsNotReady)
    }

    @Test fun overviewDefaultsToLegacyMetric() {
        val overview = parseInsightsOverview(
            """{"mode":"overview","ready":true,"archiveCutoff":"2026-09-12T14:25:55+00:00",
               "computedAt":"2026-12-08T14:05:38+00:00","musicRecords":100,"musicHours":1.0,"tracks":10,
               "cohorts":{},"years":[]}""",
        )
        assertEquals(1, overview.metricVersion)
        assertNull(overview.coverageStart)
        assertEquals(0L, overview.zeroRecords)
        assertEquals(0L, overview.listenedMs)
    }

    @Test fun overviewParsesV2Metric() {
        val overview = parseInsightsOverview(
            """{"mode":"overview","ready":true,"archiveCutoff":"2026-09-12T14:25:55+00:00",
               "computedAt":"2026-12-08T14:05:38+00:00","metricVersion":2,
               "coverageStart":"2021-01-01T00:00:00+00:00",
               "musicRecords":100,"musicHours":1.0,"tracks":10,
               "positiveRecords":90,"zeroRecords":10,"listenedMs":3600000,
               "cohorts":{"previous":{"records":80,"sustainedRecords":40,"minutes":3000.0,"recordPct":80.0,"sustainedPct":90.0,"durationPct":80.0}},
               "years":[{"yr":2026,"first_records":5,"previous_records":80,"unknown_records":15,"first_duration_pct":null,"listened_ms":3600000,"positive_records":90}]}""",
        )
        assertEquals(2, overview.metricVersion)
        assertEquals("2021-01-01T00:00:00+00:00", overview.coverageStart)
        assertEquals(90L, overview.positiveRecords)
        assertEquals(10L, overview.zeroRecords)
        assertEquals(3600000L, overview.listenedMs)
        assertNull(overview.years.single().firstDurationPct)
        assertEquals(90L, overview.years.single().positiveRecords)
    }

    @Test fun filterObservedTracksHidesObservedAndCountsHidden() {
        val tracks = listOf(
            InsightTrack("spotify:track:a", "A", null, 1, 1, 1L, "2024-01-01T00:00:00Z", 1),
            InsightTrack("spotify:track:b", "B", null, 1, 1, 1L, "2024-01-01T00:00:00Z", 1),
            InsightTrack("spotify:track:c", "C", null, 1, 1, 1L, "2024-01-01T00:00:00Z", 1),
        )
        val (visible, hidden) = filterObservedTracks(tracks, setOf("spotify:track:b"))
        assertEquals(listOf("spotify:track:a", "spotify:track:c"), visible.map { it.uri })
        assertEquals(1, hidden)
    }

    @Test fun snapshotMatchesRequiresSameCutoffAndComputedAt() {
        val overview = InsightsOverview("cutoff", "computed", 0L, 0.0, 0, emptyMap(), emptyList())
        assertTrue(insightsSnapshotMatches(overview, InsightsFavorites("cutoff", "computed", emptyList())))
        assertFalse(insightsSnapshotMatches(overview, InsightsFavorites("other", "computed", emptyList())))
        assertFalse(insightsSnapshotMatches(overview, InsightsFavorites("cutoff", "other", emptyList())))
    }
}
