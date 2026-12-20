package com.afshar.spotifysessionobserver

import android.app.NotificationManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Looper
import java.time.Duration
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class SpotifyAutoCaptureServiceTest {
    @Test fun backgroundCallbacksCreateOneClosedBackupEligibleCaptureWithoutNotification() {
        val app = RuntimeEnvironment.getApplication()
        val manager = shadowOf(app.getSystemService(MediaSessionManager::class.java))
        val spotify = MediaSession(app, "spotify-fixture")
        val unrelated = MediaSession(app, "unrelated-fixture")
        val realController = spotify.controller
        val media = shadowOf(realController)
        val other = shadowOf(unrelated.controller)
        val service = Robolectric.buildService(SpotifyAutoCaptureService::class.java).create()
        val looper = shadowOf(Looper.getMainLooper())
        val directory = SessionFiles.sessionDirectory(app)
        val episode = "spotify:episode:4TiFCo63V6tJ87Rle3KCHz"
        media.setPackageName("com.spotify.music")
        other.setPackageName("another.player")
        media.setMetadata(MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_MEDIA_ID, episode)
            .putString(MediaMetadata.METADATA_KEY_TITLE, "Test drive")
            .putLong(MediaMetadata.METADATA_KEY_DURATION, 90_000)
            .build())
        fun state(value: Int, position: Long) = PlaybackState.Builder()
            .setState(value, position, if (value == PlaybackState.STATE_PLAYING) 1f else 0f)
            .build()
        media.setPlaybackState(state(PlaybackState.STATE_PAUSED, 0))
        other.setPlaybackState(state(PlaybackState.STATE_PLAYING, 1000))
        manager.addController(unrelated.controller)
        manager.addController(realController)
        try {
            service.get().onListenerConnected()
            assertTrue(media.callbacks.isEmpty()) // Disabled is the default.
            SpotifyAutoCaptureService.setEnabled(app, true)
            looper.idle()
            assertTrue(SpotifyAutoCaptureService.isReady)
            assertFalse(SpotifyAutoCaptureService.isRecording)
            assertTrue(other.callbacks.isEmpty())
            media.executeOnPlaybackStateChanged(state(PlaybackState.STATE_PLAYING, 0))
            looper.idle()
            val active = requireNotNull(BackupWorker.activeFile)
            assertTrue(active.exists())
            assertFalse(CaptureBackup.closedFiles(directory) { BackupWorker.activeFile }.contains(active))
            media.executeOnPlaybackStateChanged(state(PlaybackState.STATE_PAUSED, 15_000))
            looper.idle()
            looper.idleFor(Duration.ofMinutes(2))
            media.executeOnPlaybackStateChanged(state(PlaybackState.STATE_PLAYING, 10_000))
            looper.idle()
            assertEquals(active, BackupWorker.activeFile)
            media.executeOnPlaybackStateChanged(state(PlaybackState.STATE_PAUSED, 30_000))
            looper.idle()
            looper.idleFor(Duration.ofMinutes(15))
            assertNull(BackupWorker.activeFile)
            assertTrue(CaptureBackup.closedFiles(directory) { BackupWorker.activeFile }.contains(active))
            val lines = active.readLines().map(::JSONObject)
            assertEquals("session_header", lines.first().getString("kind"))
            assertEquals(episode, lines[1].getJSONObject("track").getString("uri"))
            assertEquals("android_media_session", lines[1].getJSONObject("raw").getString("source"))
            assertEquals(10_000L, lines[3].getJSONObject("playback").getLong("position_ms"))
            assertEquals("auto_idle", lines.last().getString("reason"))
            assertTrue(app.getSystemService(NotificationManager::class.java).activeNotifications.isEmpty())
            SpotifyAutoCaptureService.setEnabled(app, false)
            looper.idle()
            assertTrue(media.callbacks.isEmpty())
        } finally {
            service.destroy()
            SpotifyAutoCaptureService.setEnabled(app, false)
            spotify.release()
            unrelated.release()
            directory.listFiles().orEmpty().filter { it.extension == "ndjson" }.forEach { it.delete() }
        }
    }

    @Test fun manualRecordingUnsubscribesAutoAndDisconnectClosesTheCapture() {
        val app = RuntimeEnvironment.getApplication()
        val manager = shadowOf(app.getSystemService(MediaSessionManager::class.java))
        val spotify = MediaSession(app, "spotify-fixture")
        val controller = spotify.controller
        val media = shadowOf(controller)
        media.setPackageName("com.spotify.music")
        media.setPlaybackState(PlaybackState.Builder().setState(PlaybackState.STATE_PLAYING, 1000, 1f).build())
        manager.addController(controller)
        val service = Robolectric.buildService(SpotifyAutoCaptureService::class.java).create()
        try {
            SpotifyAutoCaptureService.setEnabled(app, true)
            service.get().onListenerConnected()
            val first = requireNotNull(BackupWorker.activeFile)
            SpotifyAutoCaptureService.manualChanged(true)
            assertTrue(media.callbacks.isEmpty())
            assertNull(BackupWorker.activeFile)
            assertEquals("auto_stopped", JSONObject(first.readLines().last()).getString("reason"))
            SpotifyAutoCaptureService.manualChanged(false)
            val second = requireNotNull(BackupWorker.activeFile)
            assertNotEquals(first, second)
            service.get().onListenerDisconnected()
            assertNull(BackupWorker.activeFile)
            assertTrue(media.callbacks.isEmpty())
        } finally {
            SpotifyAutoCaptureService.manualChanged(false)
            service.destroy()
            SpotifyAutoCaptureService.setEnabled(app, false)
            spotify.release()
            SessionFiles.sessionDirectory(app).listFiles().orEmpty().forEach { it.delete() }
        }
    }
}
