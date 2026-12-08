package com.afshar.spotifysessionobserver

import android.view.View
import android.widget.TextView
import org.junit.Assert.assertEquals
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
    @Test fun insightsOpensFromObserverHome() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { c ->
            val home = c.get()
            home.findViewById<View>(R.id.open_insights).performClick()
            assertEquals(InsightsActivity::class.java.name, shadowOf(home).nextStartedActivity.component?.className)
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
        assertEquals(3.35, overview.years.single().firstDurationPct, 0.001)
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
}
