package com.afshar.spotifysessionobserver

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import java.io.File
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "en-rUS-w360dp-h800dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class InsightsPresentationTest {
    private val cutoff = "2026-09-12T14:00:00Z"
    private val totals = InsightsOverview(
        cutoff, null, 100, 8.0, 27,
        mapOf("previous" to InsightShare(70, 55, 336.0, 70.0, 68.75, 70.0),
            "first" to InsightShare(25, 23, 120.0, 25.0, 28.75, 25.0),
            "unknown" to InsightShare(5, 2, 24.0, 5.0, 2.5, 5.0)),
        listOf(InsightYear(2026, 9, 20, 1, 21.0), InsightYear(2025, 16, 50, 4, 33.0)),
    )

    private val tracks = (1..9).map { i ->
        InsightTrack("spotify:track:Fixture$i", "Fixture track $i", "Test artist", 10 - i, 50, 30,
            "2024-01-03T08:00:00Z", 983)
    }

    @Test fun overviewUsesActualCohortsAndDisclosesRecordCountsSeparately() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            render(activity, totals, tracks)
            val root = activity.findViewById<View>(R.id.insights_root)
            assertTrue(root.allText().any { it.contains("Sep 12, 2026") })
            assertTrue("70%" in root.allText())
            assertTrue("Unknown" in root.allText())
            assertTrue("21%" in root.allText())
            assertFalse(root.allText().any { it.contains("Sustained plays lasted") })
            preview(root)
            activity.findViewById<Button>(R.id.insights_play_details).performClick()
            assertTrue(root.allText().any { it.contains("70 records") && it.contains("55 sustained") })
            activity.findViewById<Button>(R.id.insights_year_details).performClick()
            assertTrue(root.allText().any { it.contains("2026: 9 new") && it.contains("20 familiar") })
        }
    }

    @Test fun favoritesExpandCollapseAndOpenOnlyTheSelectedTrack() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.insights_content)
            val validTracks = tracks.mapIndexed { index, track ->
                track.copy(uri = "spotify:track:" + (index + 1).toString().padStart(22, '0'))
            }
            val coverRequests = mutableListOf<String?>()
            var opened: String? = null
            InsightsContent(activity, root) { opened = it }.apply {
                bindCover = { _, uri -> coverRequests.add(uri) }
            }.render(totals, InsightsFavorites(cutoff, null, validTracks))
            assertEquals(validTracks.take(6).map { it.uri }, coverRequests)
            assertTrue("Fixture track 6" in root.allText())
            assertFalse("Fixture track 7" in root.allText())
            val button = activity.findViewById<Button>(R.id.insights_show_tracks)
            assertEquals("Show all 9", button.text.toString())
            button.performClick()
            val remaining = activity.findViewById<LinearLayout>(R.id.insights_remaining_tracks)
            assertEquals(3, remaining.childCount)
            assertTrue(remaining.getChildAt(1) is ObserverMediaCard)
            assertEquals(validTracks.map { it.uri }, coverRequests)
            remaining.getChildAt(1).performClick()
            assertEquals(validTracks[7].uri, opened)
            button.performClick()
            assertFalse("Fixture track 7" in root.allText())
        }
    }

    @Test fun missingDataDoesNotShowMadeUpSharesOrFavoriteActions() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            render(activity, totals.copy(archiveCutoff = null, musicHours = 0.0, cohorts = emptyMap(),
                years = emptyList()), emptyList())
            val root = activity.findViewById<View>(R.id.insights_root)
            assertTrue("No listening time in this archive yet" in root.allText())
            assertTrue("Nothing to revisit yet" in root.allText())
            assertFalse(root.allText().any { it == "0%" })
            assertNull(root.findViewById<View>(R.id.insights_show_tracks))
        }
    }

    @Test fun quickReadUsesTheSameDataAndPersistsTheChoice() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.insights_content)
            val snapshot = InsightsFavorites(cutoff, null, tracks)
            val preferences = activity.getSharedPreferences("insights_presentation", android.content.Context.MODE_PRIVATE)
            preferences.edit().clear().commit()
            try {
                val renderer = InsightsContent(activity, root) {}
                renderer.render(totals, snapshot)
                assertTrue("Layout: Editorial" in root.allText())
                renderer.selectLayout(InsightsLayout.QUICK_READ, totals, snapshot)
                assertTrue("Layout: Quick read" in root.allText())
                assertTrue("70% familiar · 25% new" in root.allText())
                assertTrue("Fixture track 1" in root.allText())
                InsightsContent(activity, root) {}.render(totals, snapshot)
                assertTrue("Layout: Quick read" in root.allText())
            } finally {
                preferences.edit().clear().commit()
            }
        }
    }

    @Test fun podcastsLoadOnlyOnDemandAndShowArchiveMetrics() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.insights_content)
            var loads = 0
            val fixtures = PodcastInsights(cutoff, 7_200_000, 12, 6, 2,
                listOf(PodcastYear(2026, 7_200_000)),
                listOf(PodcastShow("Synthetic Show", 3_600_000, 3)))
            InsightsContent(activity, root) {}.apply {
                loadPodcasts = { deliver -> loads++; deliver(Result.success(fixtures)) }
            }.render(totals, InsightsFavorites(cutoff, null, tracks))
            assertEquals(0, loads)
            val button = activity.findViewById<Button>(R.id.insights_podcast_toggle)
            button.performClick()
            assertEquals(1, loads)
            assertTrue("Synthetic Show" in root.allText())
            assertTrue(root.allText().any { it.contains("6 episodes") && it.contains("12 play records") })
            button.performClick()
            assertFalse("Synthetic Show" in root.allText())
            button.performClick()
            assertEquals(1, loads)
        }
    }

    @Test fun allPageRootsUseTheSameTopGradientAndDarkBase() {
        fun sample(root: View): Pair<Int, Int> {
            val bitmap = Bitmap.createBitmap(32, 800, Bitmap.Config.ARGB_8888)
            root.background.setBounds(0, 0, 32, 800)
            root.background.draw(Canvas(bitmap))
            return bitmap.getPixel(16, 5) to bitmap.getPixel(16, 790)
        }
        val home = Robolectric.buildActivity(MainActivity::class.java).create()
        val history = Robolectric.buildActivity(HistoryActivity::class.java).create()
        val insights = Robolectric.buildActivity(InsightsActivity::class.java).create()
        home.use {
            history.use {
                insights.use {
                    val expected = sample(insights.get().findViewById(R.id.insights_root))
                    assertNotEquals(expected.first, expected.second)
                    assertEquals(0xFF121212.toInt(), expected.second)
                    assertEquals(expected, sample(home.get().findViewById(R.id.home_root)))
                    assertEquals(expected, sample(history.get().findViewById(R.id.history_root)))
                }
            }
        }
    }

    @Test fun podcastResponseReadsTheArchiveCutoffAndBoundedAggregates() {
        val response = parsePodcastInsights(
            """{"ready":true,"archiveCutoff":"2026-03-19T13:00:00Z",
                 "listenedMs":120000,"podcastRecords":4,"episodes":2,"shows":1,
                 "years":[{"year":2026,"listenedMs":120000}],
                 "topShows":[{"show":"Synthetic Show","episodes":2,"listenedMs":120000}]}"""
        )
        assertEquals("2026-03-19T13:00:00Z", response.archiveCutoff)
        assertEquals(120000L, response.years.single().listenedMs)
        assertEquals(2L, response.topShows.single().episodes)
        assertTrue(runCatching { parsePodcastInsights("""{"ready":false}""") }
            .exceptionOrNull() is InsightsNotReady)
    }

    @Test fun noSustainedPlaysShowUnavailableShareInsteadOfZeroPercent() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<View>(R.id.insights_root)
            val noSustained = totals.copy(cohorts = mapOf(
                "previous" to InsightShare(70, 0, 336.0, 70.0, 0.0, 70.0),
                "first" to InsightShare(30, 0, 120.0, 30.0, 0.0, 30.0),
            ))
            render(activity, noSustained, tracks)
            activity.findViewById<Button>(R.id.insights_play_details).performClick()
            assertTrue(root.allText().any { it.contains("0 sustained (\u2014)") })
            assertFalse(root.allText().any { it.contains("0 sustained (0%)") })
        }
    }

    @Test fun v2PositiveListeningTimeShowsChartWhenRoundedHoursIsZero() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<View>(R.id.insights_root)
            render(activity, totals.copy(musicHours = 0.0, listenedMs = 60_000, metricVersion = 2), tracks)
            assertFalse(root.allText().any { it.contains("No listening time in this archive yet") })
            assertTrue("70%" in root.allText())
        }
    }

    @Test fun definitionWordingMatchesMetricVersion() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<View>(R.id.insights_root)
            render(activity, totals.copy(metricVersion = 2), tracks)
            assertTrue(root.allText().any { it.contains("recorded listening time") })
            render(activity, totals, tracks)
            assertFalse(root.allText().any { it.contains("recorded listening time") })
        }
    }

    @Test fun v2ZeroRecordsNoteOnlyAppearsWhenPresent() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<View>(R.id.insights_root)
            render(activity, totals.copy(metricVersion = 2, zeroRecords = 5), tracks)
            assertTrue(root.allText().any { it.contains("5 records had no recorded listening time") })
            render(activity, totals, tracks)
            assertFalse(root.allText().any { it.contains("had no recorded listening time") })
        }
    }

    @Test fun archiveRangeWordingFollowsCoverageStart() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<View>(R.id.insights_root)
            render(activity, totals.copy(metricVersion = 2, coverageStart = "2021-01-01T00:00:00Z"), tracks)
            assertTrue(root.allText().any { it.contains("Archive from") })
            render(activity, totals, tracks)
            assertTrue(root.allText().any { it.contains("Archive through") })
            assertFalse(root.allText().any { it.contains("Archive from") })
        }
    }

    @Test fun musicCheckFailureOffersRetry() {
        Robolectric.buildActivity(InsightsActivity::class.java).create().use { c ->
            val activity = c.get()
            val root = activity.findViewById<LinearLayout>(R.id.insights_content)
            var failures = 0
            InsightsContent(activity, root) {}.apply {
                loadMusic = { _, deliver -> failures++; deliver(Result.failure(java.io.IOException("boom"))) }
            }.render(totals, InsightsFavorites(cutoff, null, tracks))
            activity.findViewById<Button>(R.id.insights_music_check).performClick()
            assertTrue(root.allText().any { it.contains("check synced captures") })
            val retry = requireNotNull(root.findButtonWithText(activity.getString(R.string.insights_retry)))
            retry.performClick()
            assertEquals(2, failures)
        }
    }

    private fun render(activity: InsightsActivity, overview: InsightsOverview, tracks: List<InsightTrack>) =
        ReflectionHelpers.callInstanceMethod<Unit>(activity, "render",
            ReflectionHelpers.ClassParameter.from(InsightsOverview::class.java, overview),
            ReflectionHelpers.ClassParameter.from(InsightsFavorites::class.java, InsightsFavorites(cutoff, null, tracks)))

    private fun View.allText(): List<String> {
        if (visibility != View.VISIBLE) return emptyList()
        return when (this) {
            is TextView -> listOf(text.toString())
            is ViewGroup -> (0 until childCount).flatMap { getChildAt(it).allText() }
            else -> emptyList()
        }
    }

    private fun View.findButtonWithText(text: String): Button? {
        if (this is Button && this.text == text) return this
        if (this is ViewGroup) {
            for (i in 0 until childCount) {
                val found = getChildAt(i).findButtonWithText(text)
                if (found != null) return found
            }
        }
        return null
    }

    private fun preview(root: View) {
        val path = System.getenv("OBSERVER_INSIGHTS_PREVIEW_FILE") ?: return
        val width = 720
        val height = 1600
        root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        root.layout(0, 0, width, height)
        val page = (root as ViewGroup).getChildAt(0)
        val bitmap = Bitmap.createBitmap(width, page.height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.drawColor(0xFF121212.toInt())
        page.draw(canvas)
        File(path).outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
    }
}
