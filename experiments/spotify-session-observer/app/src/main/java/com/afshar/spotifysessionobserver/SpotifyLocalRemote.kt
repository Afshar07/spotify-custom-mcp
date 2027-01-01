package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.spotify.android.appremote.api.ConnectionParams
import com.spotify.android.appremote.api.Connector
import com.spotify.android.appremote.api.SpotifyAppRemote

internal enum class LocalQueueOutcome { ADDED, NOT_SENT, UNKNOWN }

/** A recheck must keep the original batch and device and still include the URI. */
internal fun validLocalQueueRecheck(original: MusicList, checked: MusicList, uri: String, now: Long): Boolean =
    original.queueState == "ready" && checked.queueState == "ready" &&
        original.deviceId != null && original.deviceId == checked.deviceId &&
        original.id == checked.id && original.expiresAt > now && checked.expiresAt > now &&
        original.tracks.any { it.uri == uri } && checked.tracks.any { it.uri == uri }

internal fun localSpotifyPlaybackUri(context: Context): String? = runCatching {
    val manager = context.getSystemService(MediaSessionManager::class.java) ?: return@runCatching null
    manager.getActiveSessions(ComponentName(context, SpotifyAutoCaptureService::class.java))
        .filter { it.packageName == "com.spotify.music" }
        .filter {
            it.playbackInfo?.playbackType == MediaController.PlaybackInfo.PLAYBACK_TYPE_LOCAL &&
                it.playbackState?.state == PlaybackState.STATE_PLAYING
        }
        .singleOrNull()?.metadata?.let { metadata ->
            spotifyItemUri(metadata.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                ?: spotifyItemUri(metadata.getString(MediaMetadata.METADATA_KEY_MEDIA_URI))
        }
}.getOrNull()

/** Optional, foreground-only official SDK experiment. No token, content, or queue state is persisted. */
internal class SpotifyLocalRemote(private val host: Activity) {
    private val handler = Handler(Looper.getMainLooper())
    private var remote: SpotifyAppRemote? = null
    private var generation = 0L
    val connected: Boolean get() = remote?.isConnected == true

    fun connect(result: (Boolean) -> Unit) {
        disconnect()
        val attempt = generation
        var finished = false
        fun finish(ok: Boolean) {
            if (attempt != generation || finished) return
            finished = true
            handler.removeCallbacksAndMessages(null)
            result(ok)
        }
        if (BuildConfig.SPOTIFY_CLIENT_ID.isBlank() || !SpotifyAppRemote.isSpotifyInstalled(host)) {
            finish(false)
            return
        }
        handler.postDelayed({
            finish(false)
            disconnect()
        }, 45_000L)
        val params = ConnectionParams.Builder(BuildConfig.SPOTIFY_CLIENT_ID)
            .setRedirectUri("com.afshar.spotifyobserver://app-remote")
            .showAuthView(true)
            .build()
        runCatching {
            SpotifyAppRemote.connect(host, params, object : Connector.ConnectionListener {
                override fun onConnected(value: SpotifyAppRemote) {
                    handler.post {
                        if (attempt != generation || finished) SpotifyAppRemote.disconnect(value)
                        else { remote = value; finish(true) }
                    }
                }
                override fun onFailure(error: Throwable) {
                    handler.post {
                        if (attempt == generation) {
                            remote = null
                            finish(false)
                        }
                    }
                }
            })
        }.onFailure { finish(false) }
    }

    /** Before issuing an append, confirm App Remote and Android agree playback is local and current.
     * The caller separately rechecks Spotify's authoritative batch immediately beforehand. */
    fun queueOne(uri: String, canIssue: () -> Boolean, onIssued: () -> Unit, done: (LocalQueueOutcome, Long) -> Unit) {
        val session = remote?.takeIf { it.isConnected }
        val attempt = generation
        var finished = false
        var issuedAt: Long? = null
        fun finish(outcome: LocalQueueOutcome) {
            if (attempt != generation || finished) return
            finished = true
            handler.removeCallbacksAndMessages(null)
            done(outcome, issuedAt?.let { SystemClock.elapsedRealtime() - it } ?: 0L)
        }
        if (session == null || !uri.matches(Regex("spotify:track:[A-Za-z0-9]{22}"))) {
            finish(LocalQueueOutcome.NOT_SENT)
            return
        }
        handler.postDelayed({
            finish(if (issuedAt == null) LocalQueueOutcome.NOT_SENT else LocalQueueOutcome.UNKNOWN)
        }, 12_000L)
        runCatching {
            session.playerApi.playerState
                .setResultCallback { state ->
                    handler.post {
                        if (attempt != generation || finished) return@post
                        val localUri = localSpotifyPlaybackUri(host)
                        if (!canIssue() || !session.isConnected || state.isPaused || localUri == null ||
                            localUri != state.track?.uri || localUri == uri) {
                            finish(LocalQueueOutcome.NOT_SENT)
                            return@post
                        }
                        // Mark before invocation: even a thrown error may be ambiguous.
                        issuedAt = SystemClock.elapsedRealtime()
                        onIssued()
                        runCatching {
                            session.playerApi.queue(uri)
                                .setResultCallback { handler.post { finish(LocalQueueOutcome.ADDED) } }
                                .setErrorCallback { handler.post { finish(LocalQueueOutcome.UNKNOWN) } }
                        }.onFailure { finish(LocalQueueOutcome.UNKNOWN) }
                    }
                }
                .setErrorCallback { handler.post { finish(LocalQueueOutcome.NOT_SENT) } }
        }.onFailure { finish(LocalQueueOutcome.NOT_SENT) }
    }

    fun disconnect() {
        generation++
        handler.removeCallbacksAndMessages(null)
        remote?.let { SpotifyAppRemote.disconnect(it) }
        remote = null
    }
}
