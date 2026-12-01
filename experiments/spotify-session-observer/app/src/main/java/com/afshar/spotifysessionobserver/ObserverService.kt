package com.afshar.spotifysessionobserver

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.IntentFilter
import android.graphics.drawable.Icon
import android.os.Binder
import android.os.IBinder
import android.util.Log
import androidx.core.content.ContextCompat
import java.io.File
import java.time.ZoneId
import java.util.Random

/**
 * Owns playback observation for as long as it runs.
 *
 * The receiver and the session used to live in the activity, which meant
 * observation stopped whenever Android destroyed the backgrounded activity. A
 * foreground service keeps the process alive across screen-off, Doze and normal
 * memory pressure, so a day of listening is one continuous session instead of
 * whatever survived.
 *
 * The notification is deliberately low importance: it exists because Android
 * requires one, and it carries the only reliable stop control.
 */
class ObserverService : Service() {

    inner class LocalBinder : Binder() {
        fun service(): ObserverService = this@ObserverService
    }

    private val binder = LocalBinder()
    private var receiver: SpotifyBroadcastReceiver? = null
    private var recorder: PlaybackSessionRecorder? = null
    private var sessionFile: File? = null
    private var listener: ((Int, SpotifyEvent) -> Unit)? = null

    /** Sessions deleted by the retention cap when the service started. */
    var prunedSessions: Int = 0
        private set

    val eventCount: Int get() = recorder?.eventCount ?: 0
    val currentSessionId: String get() = recorder?.sessionId.orEmpty()
    val currentFile: File? get() = sessionFile
    val failure: String? get() = recorder?.failure
    val isObserving: Boolean get() = receiver != null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        startForeground(NOTIFICATION_ID, buildNotification())
        prunedSessions = pruneSessions()
        registerSpotifyReceiver()
        beginSession()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopObservation()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onDestroy() {
        endSession(PlaybackEventContract.REASON_SERVICE_STOPPED)
        receiver?.let { runCatching { unregisterReceiver(it) } }
        receiver = null
        listener = null
        super.onDestroy()
    }

    fun setListener(listener: ((Int, SpotifyEvent) -> Unit)?) {
        this.listener = listener
    }

    /** Ends the current file and starts a new one, keeping the service alive. */
    fun clearSession() {
        if (!isObserving) return
        endSession(PlaybackEventContract.REASON_USER_CLEAR)
        beginSession()
    }

    /**
     * Stops observation immediately, regardless of bound clients.
     *
     * `stopSelf()` alone is not enough: a service that still has a bound client
     * (the open activity) is not destroyed, the receiver stays registered and the
     * notification survives. Ending the session and removing the notification
     * here makes Stop behave the same whether the UI is open or not.
     */
    fun stopObservation() {
        if (receiver == null && recorder == null) return
        endSession(PlaybackEventContract.REASON_SERVICE_STOPPED)
        receiver?.let { runCatching { unregisterReceiver(it) } }
        receiver = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun beginSession() {
        val now = System.currentTimeMillis()
        val zoneId = ZoneId.systemDefault()
        val sessionId = SessionFiles.newSessionId(now, Random().nextInt())
        val file = SessionFiles.sessionFile(this, sessionId)
        val header = SessionFiles.header(this, sessionId, now, zoneId)

        sessionFile = file
        recorder = PlaybackSessionRecorder(
            sink = DeferredFileSink(file),
            header = header,
            offset = SessionFiles.offsetFor(zoneId, now),
        )
    }

    private fun endSession(reason: String) {
        recorder?.end(reason)
        recorder?.close()
        recorder = null
    }

    private fun onSpotifyEvent(event: SpotifyEvent) {
        val record = recorder?.record(event) ?: return
        listener?.invoke(record.seq, event)
    }

    private fun registerSpotifyReceiver() {
        if (receiver != null) return

        val newReceiver = SpotifyBroadcastReceiver(::onSpotifyEvent)
        val filter = IntentFilter().apply { SpotifyActions.ALL.forEach(::addAction) }

        try {
            ContextCompat.registerReceiver(
                this,
                newReceiver,
                filter,
                ContextCompat.RECEIVER_EXPORTED,
            )
            receiver = newReceiver
        } catch (e: SecurityException) {
            Log.e(TAG, "Spotify receiver registration failed", e)
            stopSelf()
        }
    }

    private fun pruneSessions(): Int = runCatching {
        SessionRetention.prune(SessionFiles.sessionDirectory(this), System.currentTimeMillis())
    }.onFailure {
        Log.e(TAG, "Session retention failed", it)
    }.getOrDefault(0)

    private fun createChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply { setShowBadge(false) }
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, ObserverService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(open)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, R.drawable.ic_launcher_monochrome),
                    getString(R.string.notification_stop),
                    stop,
                ).build(),
            )
            .build()
    }

    companion object {
        const val ACTION_STOP = "com.afshar.spotifysessionobserver.action.STOP"

        private const val CHANNEL_ID = "observer"
        private const val NOTIFICATION_ID = 1
        private const val TAG = "SpotifyObserver"
    }
}
