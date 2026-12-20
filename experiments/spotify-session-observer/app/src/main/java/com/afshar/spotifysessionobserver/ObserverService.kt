package com.afshar.spotifysessionobserver

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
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
 * requires one, and it can stop the same capture as the home screen.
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
    private var statusListener: (() -> Unit)? = null
    private var lastEventAtMs: Long = 0
    private var lastNotificationAtMs: Long = 0

    /** Sessions deleted by the retention cap when the service started. */
    var prunedSessions: Int = 0
        private set

    var backlogOverCap = false
        private set

    val eventCount: Int get() = recorder?.eventCount ?: 0
    val currentSessionId: String get() = recorder?.sessionId.orEmpty()
    val currentFile: File? get() = sessionFile
    val failure: String? get() = recorder?.failure
    val isObserving: Boolean get() = receiver != null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopObservation()
                return START_NOT_STICKY
            }
            ACTION_START -> capturePrefs(this).edit().remove(CAPTURE_STOPPED).apply()
        }
        if (isCaptureStopped(this)) {
            stopSelf(startId)
            return START_NOT_STICKY
        }

        if (!isObserving) {
            SpotifyAutoCaptureService.manualChanged(true)
            startForeground(NOTIFICATION_ID, buildNotification())
            prunedSessions = pruneSessions()
            registerSpotifyReceiver()
            if (isObserving) {
                beginSession()
                BackupWorker.schedule(this)
            } else {
                stopForeground(STOP_FOREGROUND_REMOVE)
                SpotifyAutoCaptureService.manualChanged(false)
            }
            statusListener?.invoke()
        }
        return if (isObserving) START_STICKY else START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onDestroy() {
        val wasObserving = isObserving
        endSession(PlaybackEventContract.REASON_SERVICE_STOPPED)
        receiver?.let { runCatching { unregisterReceiver(it) } }
        receiver = null
        if (wasObserving) SpotifyAutoCaptureService.manualChanged(false)
        listener = null
        statusListener = null
        super.onDestroy()
    }

    fun setListener(listener: ((Int, SpotifyEvent) -> Unit)?, statusListener: (() -> Unit)? = null) {
        this.listener = listener
        this.statusListener = statusListener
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
        capturePrefs(this).edit().putBoolean(CAPTURE_STOPPED, true).apply()
        val wasObserving = isObserving
        endSession(PlaybackEventContract.REASON_SERVICE_STOPPED)
        receiver?.let { runCatching { unregisterReceiver(it) } }
        receiver = null
        if (wasObserving) SpotifyAutoCaptureService.manualChanged(false)
        statusListener?.invoke()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun beginSession() {
        val now = System.currentTimeMillis()
        val zoneId = ZoneId.systemDefault()
        var sessionId: String
        do {
            sessionId = SessionFiles.newSessionId(now, Random().nextInt())
        } while (SessionFiles.sessionFile(this, sessionId).exists())
        val file = SessionFiles.sessionFile(this, sessionId)
        val header = SessionFiles.header(this, sessionId, now, zoneId)

        BackupWorker.activeFile = file
        sessionFile = file
        recorder = PlaybackSessionRecorder(
            sink = DeferredFileSink(file),
            header = header,
            offset = SessionFiles.offsetFor(zoneId, now),
        )
        lastEventAtMs = 0
        refreshNotification(force = true)
    }

    private fun endSession(reason: String) {
        val closing = recorder ?: return
        closing.end(reason)
        closing.close()
        recorder = null
        BackupWorker.activeFile = null
        // This is the shared close path for notification Stop, rotation, and service shutdown.
        BackupWorker.schedule(this)
    }

    private fun onSpotifyEvent(event: SpotifyEvent) {
        val record = recorder?.record(event) ?: return
        lastEventAtMs = event.receivedAtMs
        listener?.invoke(record.seq, event)
        refreshNotification()
    }

    /**
     * Shows how fresh the data is. A static "Recording…" cannot tell a working
     * collector from one that was killed an hour ago; a timestamp can.
     */
    private fun refreshNotification(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastNotificationAtMs < NOTIFICATION_INTERVAL_MS) return
        lastNotificationAtMs = now
        getSystemService(NotificationManager::class.java)
            .notify(NOTIFICATION_ID, buildNotification())
    }

    private fun notificationText(): CharSequence {
        val count = eventCount
        if (count == 0) return getString(R.string.notification_text)
        val time = TIME_FORMAT.format(
            java.time.Instant.ofEpochMilli(lastEventAtMs).atZone(ZoneId.systemDefault()),
        )
        return resources.getQuantityString(R.plurals.notification_events, count, count, time)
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
        val directory = SessionFiles.sessionDirectory(this)
        val backup = BackupState(this)
        val removed = SessionRetention.prune(directory, System.currentTimeMillis()) { file ->
            backup.canPrune(file)
        }
        backlogOverCap = backup.enabled && directory.listFiles().orEmpty()
            .filter { it.extension == "ndjson" }.sumOf { it.length() } > SessionRetention.MAX_TOTAL_BYTES
        removed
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
            .setContentText(notificationText())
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
        internal const val ACTION_START = "com.afshar.spotifysessionobserver.action.START"

        internal fun isCaptureStopped(context: Context): Boolean =
            capturePrefs(context).getBoolean(CAPTURE_STOPPED, false)

        private fun capturePrefs(context: Context) =
            context.getSharedPreferences("observer_capture_control", Context.MODE_PRIVATE)

        private const val CAPTURE_STOPPED = "stopped"
        private const val CHANNEL_ID = "observer"
        private const val NOTIFICATION_ID = 1
        private const val NOTIFICATION_INTERVAL_MS = 15_000L
        private const val TAG = "SpotifyObserver"
        private val TIME_FORMAT = java.time.format.DateTimeFormatter.ofPattern(
            "HH:mm:ss",
            java.util.Locale.US,
        )
    }
}
