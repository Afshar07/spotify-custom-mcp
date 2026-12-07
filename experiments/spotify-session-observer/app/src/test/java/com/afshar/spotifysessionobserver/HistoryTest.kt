package com.afshar.spotifysessionobserver

import android.view.View
import android.widget.ListView
import android.widget.TextView
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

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
    @Test fun artworkAllowsOnlySpotifyTrackEpisodeAndTrustedHttpsCdn() {
        assertEquals("https://open.spotify.com/episode/7makk4oTQel546B0PZlDM5",
            spotifyItemUrl("spotify:episode:7makk4oTQel546B0PZlDM5"))
        assertNotNull(spotifyItemUrl("spotify:track:4uLU6hMCjMI75M1A2tKUQC"))
        assertNull(spotifyItemUrl("spotify:local:some:value"))
        assertNull(spotifyItemUrl("https://example.com/image"))
        assertNotNull(spotifyThumbnailUrl("https://i.scdn.co/image/abc123"))
        assertNull(spotifyThumbnailUrl("http://i.scdn.co/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://i.scdn.co.evil.example/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://i.scdn.co:444/image/abc123"))
        assertNull(spotifyThumbnailUrl("https://user@i.scdn.co/image/abc123"))
    }
}
