package com.afshar.spotifysessionobserver

import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "en-rUS-w360dp-h800dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DashboardPresentationTest {
    private val asOf = "2026-12-12T14:00:00Z"

    private fun day(
        date: String,
        musicReported: Long,
        musicEstimated: Long,
        podcastReported: Long,
        podcastEstimated: Long,
    ) = DashboardDay(
        date = date,
        musicReportedMs = musicReported,
        musicEstimatedMs = musicEstimated,
        podcastReportedMs = podcastReported,
        podcastEstimatedMs = podcastEstimated,
    )

    // Totals across the three days: 6h reported · 45m estimated · 6h 45m total.
    private val daily = listOf(
        day("2026-12-10", 7_200_000, 900_000, 900_000, 0),
        day("2026-12-11", 3_600_000, 0, 600_000, 0),
        day("2026-12-12", 9_300_000, 1_800_000, 0, 0),
    )

    private val tracks = listOf(
        DashboardTrack(uri = "spotify:track:0000000000000000000001", title = "Fixture track 1",
            artist = "Test artist", reportedMs = 3_600_000, estimatedMs = 600_000),
        DashboardTrack(uri = "spotify:track:0000000000000000000002", title = "Fixture track 2",
            artist = null, reportedMs = 2_400_000, estimatedMs = 0),
        DashboardTrack(uri = "spotify:track:0000000000000000000003", title = null,
            artist = "Test artist", reportedMs = 1_800_000, estimatedMs = 300_000),
    )

    private fun data(
        daily: List<DashboardDay> = this.daily,
        topTracks: List<DashboardTrack> = this.tracks,
        estimated: Boolean = true,
    ) = DashboardData(
        days = 30,
        asOf = asOf,
        runAt = "2026-12-12T14:00:00Z",
        observedThrough = "2026-12-12T13:00:00Z",
        musicCutoff = "2026-12-12T00:00:00Z",
        podcastCutoff = "2026-12-11T00:00:00Z",
        daily = if (estimated) daily else daily.map {
            DashboardDay(date = it.date, musicReportedMs = it.musicReportedMs, musicEstimatedMs = 0,
                podcastReportedMs = it.podcastReportedMs, podcastEstimatedMs = 0)
        },
        topTracks = topTracks,
    )

    @Test fun dashboardShowsEstimatedHeroAndBothSplits() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            DashboardContent(activity, root) {}.render(data())
            val text = root.allText()
            assertTrue("Estimated total" in text)
            assertTrue("6h 45m" in text)
            assertTrue("Spotify reported" in text)
            assertTrue("Observer estimate" in text)
            assertTrue("Music" in text)
            assertTrue("Podcasts" in text)
        }
    }

    @Test fun reportedOnlyHeroIsNotLabelledEstimated() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            DashboardContent(activity, root) {}.render(data(estimated = false))
            val text = root.allText()
            assertTrue("Reported total" in text)
            assertFalse("Estimated total" in text)
        }
    }

    @Test fun trendIsDatedAndDisclosesThePerDayBreakdown() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            DashboardContent(activity, root) {}.render(data())
            val text = root.allText()
            assertTrue("Dec 10" in text)
            assertTrue("Dec 11" in text)
            assertTrue("Dec 12" in text)
            assertFalse(text.any { it.contains("reported ·") && it.contains("estimated ·") })
            val toggle = activity.findViewById<Button>(R.id.dashboard_day_details)
            toggle.performClick()
            assertTrue(root.allText().any { it.contains("Dec 12:") && it.contains("reported") && it.contains("estimated") })
        }
    }

    @Test fun topTracksRenderAndOpenOnlyTheSelectedTrack() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            val coverRequests = mutableListOf<String?>()
            var opened: String? = null
            DashboardContent(activity, root) { opened = it }.apply {
                bindCover = { _, uri -> coverRequests.add(uri) }
            }.render(data())
            assertEquals(tracks.map { it.uri }, coverRequests)
            val text = root.allText()
            assertTrue("Fixture track 1" in text)
            assertTrue("Fixture track 2" in text)
            assertTrue("Untitled track" in text)
            val content = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            val card = content.children().filterIsInstance<ObserverMediaCard>()[1]
            card.performClick()
            assertEquals(tracks[1].uri, opened)
        }
    }

    @Test fun missingDataShowsFriendlyMessageAndCoverageNotes() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            DashboardContent(activity, root) {}.render(
                data(daily = listOf(day("2026-12-12", 0, 0, 0, 0)), topTracks = emptyList()),
            )
            val text = root.allText()
            assertTrue("No listening data yet" in text)
            assertTrue(text.any { it.contains("UTC") })
            assertTrue(text.any { it.contains("not necessarily silence") })
        }
    }

    @Test fun coverageStatesCutoffsUtcPartialAndObservedThrough() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            DashboardContent(activity, root) {}.render(data())
            val text = root.allText()
            assertTrue(text.any { it.contains("music archive through") })
            assertTrue(text.any { it.contains("Podcast archive through") })
            assertTrue(text.any { it.contains("still in progress") })
            assertTrue(text.any { it.contains("last capture event") })
        }
    }

    @Test fun heroSurfacesObserverFreshnessOrMissingState() {
        Robolectric.buildActivity(DashboardActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.dashboard_content)
            DashboardContent(activity, root) {}.render(data())
            assertTrue(root.allText().any { it.contains("Observer captures through") })
            DashboardContent(activity, root) {}.render(
                data(daily = this.daily).copyForMissingObserver(),
            )
            assertTrue(root.allText().any { it == "No recent Observer captures" })
        }
    }

    @Test fun linksAndRangeAreAvailableEvenWithoutData() {
        Robolectric.buildActivity(DashboardActivity::class.java).setup().use { c ->
            val home = c.get()
            val archive = home.findViewById<View>(R.id.dashboard_archive_link)
            val history = home.findViewById<View>(R.id.dashboard_history_link)
            assertEquals(View.VISIBLE, archive.visibility)
            assertEquals(View.VISIBLE, history.visibility)
            assertTrue(home.findViewById<Button>(R.id.dashboard_range_30).isSelected)
            assertFalse(home.findViewById<Button>(R.id.dashboard_range_7).isSelected)

            archive.performClick()
            assertEquals(InsightsActivity::class.java.name, shadowOf(home).nextStartedActivity.component?.className)
            history.performClick()
            assertEquals(HistoryActivity::class.java.name, shadowOf(home).nextStartedActivity.component?.className)
        }
    }

    private fun DashboardData.copyForMissingObserver() = DashboardData(
        days = days, asOf = asOf, runAt = runAt, observedThrough = null,
        musicCutoff = musicCutoff, podcastCutoff = podcastCutoff,
        daily = daily, topTracks = topTracks,
    )

    private fun View.allText(): List<String> {
        if (visibility != View.VISIBLE) return emptyList()
        return when (this) {
            is TextView -> listOf(text.toString())
            is ViewGroup -> (0 until childCount).flatMap { getChildAt(it).allText() }
            else -> emptyList()
        }
    }

    private fun ViewGroup.children(): List<View> = (0 until childCount).map { getChildAt(it) }
}
