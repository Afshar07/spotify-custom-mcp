package com.afshar.spotifysessionobserver

import org.junit.Assert.*
import org.junit.Test

class AutoCaptureWindowTest {
    @Test fun onlyConfirmedPlayOpensCapture() {
        val window = AutoCaptureWindow(100)
        assertFalse(window.accept(null, 0))
        assertFalse(window.accept(false, 10))
        assertTrue(window.accept(true, 20))
        assertNull(window.idleDeadline)
    }

    @Test fun briefPauseDoesNotSplitTheCapture() {
        val window = AutoCaptureWindow(100)
        window.accept(true, 0)
        assertTrue(window.accept(false, 10))
        assertEquals(110L, window.idleDeadline)
        assertTrue(window.accept(null, 109))
        assertEquals(110L, window.idleDeadline)
        assertFalse(window.expired(109))
        assertTrue(window.accept(true, 109))
        assertNull(window.idleDeadline)
    }

    @Test fun lateIdleCallbackCannotCarryOldCapturePastItsDeadline() {
        val window = AutoCaptureWindow(100)
        window.accept(true, 0)
        window.accept(false, 1)
        assertTrue(window.expired(101))
        assertFalse(window.accept(false, 500))
        assertFalse(window.open)
        assertTrue(window.accept(true, 501))
        assertNull(window.idleDeadline)
    }

    @Test fun onlyExplicitSpotifyItemIdsAreAttributed() {
        val id = "4TiFCo63V6tJ87Rle3KCHz"
        assertEquals("spotify:episode:$id", spotifyItemUri("https://open.spotify.com/episode/$id?si=abc"))
        assertEquals("spotify:track:$id", spotifyItemUri("spotify:track:$id"))
        assertNull(spotifyItemUri(id))
        assertNull(spotifyItemUri("spotify:show:$id"))
        assertNull(spotifyItemUri("https://open.spotify.com.example/track/$id"))
    }
}
