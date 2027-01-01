package com.afshar.spotifysessionobserver

import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.service.notification.NotificationListenerService
import androidx.core.app.NotificationManagerCompat
import java.io.File
import java.time.ZoneId
import java.util.Random

/**
 * Bound by Android after Notification access is granted. No foreground service,
 * notification callbacks, Spotify API polling, or audio capture.
 * All controller callbacks and capture transitions run on the main looper.
 */
class SpotifyAutoCaptureService : NotificationListenerService() {
    private val handler = Handler(Looper.getMainLooper())
    private val window = AutoCaptureWindow()
    private val prefs by lazy { preferences(this) }
    private val manager by lazy { getSystemService(MediaSessionManager::class.java) }
    private var connected = false
    private var subscribed = false
    private var controller: MediaController? = null
    private var callback: MediaController.Callback? = null
    private var closingFile: File? = null
    private var recorder: PlaybackSessionRecorder? = null
    private var lastState: PlaybackState? = null
    private var failed = false
    private val idle = Runnable {
        if (window.expired(SystemClock.elapsedRealtime())) finish("auto_idle")
    }
    private val activeSessions = MediaSessionManager.OnActiveSessionsChangedListener { refresh(it.orEmpty()) }
    private val preferenceListener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
        reconcile()
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        current = this
        connected = true
        prefs.registerOnSharedPreferenceChangeListener(preferenceListener)
        reconcile()
    }

    override fun onListenerDisconnected() {
        disconnect()
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }

    private fun disconnect() {
        connected = false
        prefs.unregisterOnSharedPreferenceChangeListener(preferenceListener)
        reconcile()
        if (current === this) current = null
        changed?.invoke()
    }

    private fun reconcile() {
        val listen = connected && prefs.getBoolean(ENABLED, false) && !manual
        if (!listen) {
            if (subscribed) manager.removeOnActiveSessionsChangedListener(activeSessions)
            subscribed = false
            detach()
            finish("auto_stopped")
            failed = false
            changed?.invoke()
            return
        }
        if (!subscribed) {
            val component = ComponentName(this, SpotifyAutoCaptureService::class.java)
            try {
                manager.addOnActiveSessionsChangedListener(activeSessions, component, handler)
                subscribed = true
                refresh(manager.getActiveSessions(component))
            } catch (_: SecurityException) {
                if (subscribed) manager.removeOnActiveSessionsChangedListener(activeSessions)
                subscribed = false
                detach()
                finish("auto_stopped")
            }
        }
        changed?.invoke()
    }

    private fun detach() {
        callback?.let { controller?.unregisterCallback(it) }
        controller = null
        callback = null
        lastState = null
    }

    private fun refresh(sessions: List<MediaController>) {
        if (!subscribed) return
        val spotify = sessions.filter { it.packageName == SPOTIFY }
        val next = spotify.firstOrNull { it.playbackState?.state == PlaybackState.STATE_PLAYING }
            ?: spotify.firstOrNull { it.sessionToken == controller?.sessionToken }
            ?: spotify.firstOrNull()
        if (next?.sessionToken == controller?.sessionToken) return
        detach()
        if (next == null) {
            // Session disappeared: close without claiming a play/pause event we did not see.
            finish("auto_session_lost")
            return
        }
        if (window.open) finish("auto_session_changed")

        controller = next
        val cb = object : MediaController.Callback() {
            override fun onPlaybackStateChanged(state: PlaybackState?) {
                if (callback !== this) return
                lastState = state
                observe(next.metadata, state)
            }

            override fun onMetadataChanged(metadata: MediaMetadata?) {
                if (callback !== this) return
                // The old item's last timeline position may still be on the controller.
                observe(metadata, lastState, metadataOnly = true)
            }

            override fun onSessionDestroyed() {
                if (callback !== this) return
                detach()
                finish("auto_session_lost")
            }
        }
        callback = cb
        next.registerCallback(cb, handler)
        lastState = next.playbackState
        observe(next.metadata, lastState)
    }

    private fun observe(metadata: MediaMetadata?, state: PlaybackState?, metadataOnly: Boolean = false) {
        if (!subscribed || !connected || manual || !prefs.getBoolean(ENABLED, false)) return
        val elapsed = SystemClock.elapsedRealtime()
        if (window.expired(elapsed)) {
            finish("auto_idle")
            // A metadata-only callback can carry stale playing state after a long gap.
            if (metadataOnly) return
        }
        val playing = when (state?.state) {
            PlaybackState.STATE_PLAYING -> true
            PlaybackState.STATE_PAUSED, PlaybackState.STATE_STOPPED, PlaybackState.STATE_NONE -> false
            else -> null // Buffering and missing state aren't proof of playback.
        }
        if (!window.accept(playing, elapsed)) return
        handler.removeCallbacks(idle)
        window.idleDeadline?.let { handler.postDelayed(idle, (it - elapsed).coerceAtLeast(0)) }
        val now = System.currentTimeMillis()
        val track = metadata?.let {
            TrackSnapshot(
                uri = spotifyItemUri(it.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                    ?: spotifyItemUri(it.getString(MediaMetadata.METADATA_KEY_MEDIA_URI)),
                name = it.getString(MediaMetadata.METADATA_KEY_TITLE),
                artist = it.getString(MediaMetadata.METADATA_KEY_ARTIST),
                album = it.getString(MediaMetadata.METADATA_KEY_ALBUM),
                durationMs = it.getLong(MediaMetadata.METADATA_KEY_DURATION).takeIf { duration -> duration > 0 },
            ).takeUnless(TrackSnapshot::isEmpty)
        }
        val position = if (metadataOnly) null else state?.position?.takeIf { it >= 0 }
        // MediaSession's position update timestamp is on the monotonic clock.
        // Keep this separate from Spotify's posted_at_ms contract; only an
        // explicit state/position observation can be used as live evidence.
        val observedAt = state?.lastPositionUpdateTime?.takeIf {
            !metadataOnly && position != null && it > 0 && it <= elapsed && elapsed - it <= 90 * 60_000L
        }?.let { now - (elapsed - it) }
        if (track == null && (metadataOnly || (playing == null && position == null))) return
        if (failed || (recorder == null && !begin(now))) return
        val event = SpotifyEvent(
            action = "android.media.session",
            type = if (metadataOnly) SpotifyEventType.METADATA_CHANGED else SpotifyEventType.PLAYBACK_STATE_CHANGED,
            receivedAtMs = now,
            timeSentMs = null,
            deliveryLatencyMs = null,
            fields = emptyList(),
            track = track,
            playback = if (metadataOnly) null else PlaybackSnapshot(playing, position),
            rawExtras = buildMap {
                put("source", "android_media_session")
                observedAt?.let { put("position_observed_at_ms", it.toString()) }
            },
        )
        val active = recorder ?: return
        if (active.record(event) == null) {
            finish("auto_write_failed")
            failed = true
        } else if (track?.name?.isNotBlank() == true) {
            latestTrack = track
        }
        changed?.invoke()
    }

    private fun begin(now: Long): Boolean {
        // Manual and automatic writers are mutually exclusive in the same process.
        if (BackupWorker.activeFile != null) return false
        val zone = ZoneId.systemDefault()
        val id = generateSequence { SessionFiles.newSessionId(now, Random().nextInt()) }
            .first { !SessionFiles.sessionFile(this, it).exists() }
        val file = SessionFiles.sessionFile(this, id)
        recorder = PlaybackSessionRecorder(
            DeferredFileSink(file), SessionFiles.header(this, id, now, zone), SessionFiles.offsetFor(zone, now),
        )
        closingFile = file
        latestFile = file
        BackupWorker.activeFile = file
        return true
    }

    private fun finish(reason: String) {
        handler.removeCallbacks(idle)
        window.reset()
        val active = recorder ?: return
        active.end(reason)
        active.close()
        recorder = null
        val file = closingFile
        closingFile = null
        if (BackupWorker.activeFile == file) BackupWorker.activeFile = null
        if (file?.exists() == true) {
            runCatching {
                val backup = BackupState(this)
                SessionRetention.prune(SessionFiles.sessionDirectory(this), System.currentTimeMillis()) { backup.canPrune(it) }
            }
            BackupWorker.schedule(this)
        }
        changed?.invoke()
    }

    companion object {
        private const val SPOTIFY = "com.spotify.music"
        private const val ENABLED = "enabled"
        private var current: SpotifyAutoCaptureService? = null
        private var manual = false
        internal var latestTrack: TrackSnapshot? = null
            private set
        internal var latestFile: File? = null
            private set
        internal var changed: (() -> Unit)? = null
        internal fun preferences(context: Context): SharedPreferences =
            context.getSharedPreferences("observer_auto_capture", Context.MODE_PRIVATE)

        internal fun enabled(context: Context) = preferences(context).getBoolean(ENABLED, false)
        internal fun setEnabled(context: Context, enabled: Boolean) {
            if (!enabled) latestTrack = null
            preferences(context).edit().putBoolean(ENABLED, enabled).apply()
        }

        internal fun hasAccess(context: Context): Boolean =
            if (android.os.Build.VERSION.SDK_INT >= 27) {
                context.getSystemService(android.app.NotificationManager::class.java)
                    .isNotificationListenerAccessGranted(ComponentName(context, SpotifyAutoCaptureService::class.java))
            } else {
                NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)
            }

        internal val isReady: Boolean get() = current?.subscribed == true
        internal val isRecording: Boolean get() = current?.recorder != null
        internal val hasFailed: Boolean get() = current?.failed == true

        internal fun manualChanged(active: Boolean) {
            manual = active
            current?.reconcile()
        }
    }
}
