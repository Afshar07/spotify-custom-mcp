package com.afshar.spotifysessionobserver

import android.view.View
import android.view.ViewGroup
import android.widget.ListView
import android.widget.TextView
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[28])
class HistoryTest {
    @Test fun historyOpensFromObserverHome() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { c ->
            val home=c.get()
            home.findViewById<View>(R.id.open_history).performClick()
            assertEquals(HistoryActivity::class.java.name,shadowOf(home).nextStartedActivity.component?.className)
        }
    }
    @Test fun signedOutScreenShowsSetupAndNoHistoryRows() {
        Robolectric.buildActivity(HistoryActivity::class.java).setup().use { c ->
            val home=c.get()
            val configured=BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
            val expected=if(configured) R.string.history_sign_in_description else R.string.history_not_configured
            assertEquals(home.getString(expected),home.findViewById<TextView>(R.id.history_status).text.toString())
            assertEquals(0,home.findViewById<ListView>(R.id.history_list).adapter.count)
        }
    }
    @Test fun paginationPinsRunAndKeepsServerTimestampAndId() {
        val row=parseHistory("""[{"kind":"podcast","key":"123","at":"2026-01-02T03:04:05.001+00:00","listened_ms":0,"run":"pinned","title":null,"resumed":true}]""").single()
        assertTrue(row.resumed)
        assertNull(row.title)
        assertEquals(0L,row.listenedMs)
        val request=HistoryRequest(HistoryMode.SESSIONS,minutes=15,previous=row).json()
        assertEquals("sessions",request.getString("p_mode"))
        assertEquals("pinned",request.getString("p_run"))
        assertEquals(row.at,request.getString("p_before_at"))
        assertEquals("123",request.getString("p_before_key"))
        assertEquals(15,request.getInt("p_minutes"))
    }
    @Test fun sessionFeaturedMediaIsAdditiveAndSeparateFromTheSessionLink() {
        val row = parseHistory("""[{"kind":"mixed","key":"capture","at":"2026-01-02T03:04:05Z",
            "listened_ms":5000,"title":"evening","featured_uri":"spotify:episode:7makk4oTQel546B0PZlDM5",
            "featured_title":"The Episode","featured_subtitle":"The Show"}]""").single()
        assertEquals("evening", row.title)
        assertNull(row.uri)
        assertEquals("The Episode", row.featuredTitle)
        assertEquals("The Show", row.featuredSubtitle)
        assertNotNull(spotifyItemUrl(row.featuredUri))
    }

    @Test fun artworkLedCardKeepsSquareCoverAndClearsRecycledByline() {
        Robolectric.buildActivity(HistoryActivity::class.java).create().use { c ->
            val card = ObserverMediaCard(c.get())
            val density = card.resources.displayMetrics.density
            assertEquals(card.art.layoutParams.width, card.art.layoutParams.height)
            assertTrue(card.art.layoutParams.width >= (100 * density).toInt())
            fun texts(view: View): List<TextView> = when (view) {
                is TextView -> listOf(view)
                is ViewGroup -> (0 until view.childCount).flatMap { texts(view.getChildAt(it)) }
                else -> emptyList()
            }
            card.bind("Podcast", "The Episode", "The Show", "15 min")
            assertEquals(4, texts(card).count { it.visibility == View.VISIBLE })
            card.bind("Music", "The Track", null)
            assertEquals(listOf("Music", "The Track"), texts(card).filter { it.visibility == View.VISIBLE }
                .map { it.text.toString() })
        }
    }

    @Test fun archiveAndSessionsReuseTheSameNativeCard() {
        Robolectric.buildActivity(HistoryActivity::class.java).create().use { c ->
            val activity = c.get()
            val list = activity.findViewById<ListView>(R.id.history_list)
            val rows = ReflectionHelpers.getField<MutableList<HistoryRow>>(activity, "rows")
            val archiveRow = parseHistory("""[{"kind":"music","key":"1","at":"2026-01-02T03:04:05Z",
                "listened_ms":30000,"title":"Fixture track","subtitle":"Fixture artist"}]""").single()
            rows.add(archiveRow)
            ReflectionHelpers.callInstanceMethod<Unit>(activity, "changeRows")
            val archiveCard = list.adapter.getView(0, null, list)
            assertTrue(archiveCard is ObserverMediaCard)

            rows[0] = archiveRow.copy(title = "morning", featuredTitle = "Featured track")
            ReflectionHelpers.setField(activity, "mode", HistoryMode.SESSIONS)
            ReflectionHelpers.callInstanceMethod<Unit>(activity, "changeRows")
            assertSame(archiveCard, list.adapter.getView(0, archiveCard, list))
        }
    }

    @Test fun artworkAllowsOnlySpotifyTrackEpisodeAndTrustedHttpsCdn() {
        assertEquals("https://open.spotify.com/episode/7makk4oTQel546B0PZlDM5",
            spotifyItemUrl("spotify:episode:7makk4oTQel546B0PZlDM5"))
        assertNotNull(spotifyItemUrl("spotify:track:4uLU6hMCjMI75M1A2tKUQC"))
        assertNull(spotifyItemUrl("spotify:local:some:value"))
        assertNull(spotifyItemUrl("https://example.com/image"))
        assertNotNull(spotifyThumbnailUrl("https://i.scdn.co/image/abc123"))
        assertNotNull(spotifyThumbnailUrl("https://image-cdn-ak.spotifycdn.com/image/abc123"))
        assertNotNull(spotifyThumbnailUrl("https://image-cdn-fa.spotifycdn.com/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://image-cdn-fa.spotifycdn.com.evil.example/image/abc123"))
        assertNull(spotifyThumbnailUrl("http://i.scdn.co/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://i.scdn.co.evil.example/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://i.scdn.co:444/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://user@i.scdn.co/image/abc123"))
    }
}
