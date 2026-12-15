package com.afshar.spotifysessionobserver

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.ImageView
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.lifecycle.Observer
import androidx.work.WorkInfo
import androidx.work.WorkManager

/**
 * The UI binds to [ObserverService]; it never observes by itself. Closing the
 * activity therefore does not stop observation, and reopening it reattaches to
 * the running session.
 */
class MainActivity : Activity() {

    private lateinit var updates: ObserverUpdateUi
    private lateinit var root: View
    private lateinit var logScroll: ScrollView
    private lateinit var logView: TextView
    private lateinit var captureDetailView: TextView
    private lateinit var captureButton: Button
    private lateinit var captureIcon: ImageView
    private lateinit var activityDetailView: TextView
    private lateinit var logToggle: Button
    private lateinit var statusView: TextView
    private lateinit var backupStatusView: TextView
    private lateinit var backupDetailView: TextView
    private lateinit var backupIcon: ImageView
    private lateinit var syncProgress: ProgressBar
    private lateinit var syncButton: Button

    private val backupState by lazy { BackupState(this) }
    private val backupConfigured get() = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
    private val backupWork by lazy { WorkManager.getInstance(this).getWorkInfosForUniqueWorkLiveData(BackupWorker.WORK) }
    private var workInfo: List<WorkInfo> = emptyList()
    private val backupWorkObserver = Observer<List<WorkInfo>> { items ->
        workInfo = items.orEmpty()
        renderBackupStatus()
    }
    private val backupPrefsObserver = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == null || key == "user" || key == "paused" || key == "status") renderBackupStatus()
    }

    private var service: ObserverService? = null
    private var bound = false
    private var pruneNotified = false
    private var lastCaptureTitle: Int? = null
    private var lastCaptureCount: Int? = null
    private var latestTrack: TrackSnapshot? = null
    private val sessionLog = StringBuilder()

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val local = (binder as? ObserverService.LocalBinder)?.service() ?: return
            service = local
            local.setListener(::onSpotifyEvent, ::updateStatus)
            renderAttached(local)
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service = null
            updateStatus()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        root = findViewById(R.id.root)
        updates = ObserverUpdateUi(this, findViewById(R.id.update_button))
        logScroll = findViewById(R.id.log_scroll)
        logView = findViewById(R.id.log)
        captureDetailView = findViewById(R.id.capture_detail)
        captureButton = findViewById(R.id.capture_control)
        captureIcon = findViewById(R.id.capture_icon)
        captureButton.setOnClickListener {
            val current = service
            if (current?.isObserving == true) {
                current.stopObservation()
            } else {
                captureButton.isEnabled = false
                sessionLog.clear()
                latestTrack = null
                if (logScroll.isVisible) logView.text = ""
                startCapture(ObserverService.ACTION_START)
            }
        }
        activityDetailView = findViewById(R.id.activity_detail)
        logToggle = findViewById(R.id.log_toggle)
        statusView = findViewById(R.id.status)
        backupStatusView = findViewById(R.id.backup_status)
        backupDetailView = findViewById(R.id.backup_detail)
        backupIcon = findViewById(R.id.backup_icon)
        syncProgress = findViewById(R.id.sync_progress)
        syncButton = findViewById(R.id.sync_button)

        findViewById<View>(R.id.open_drive).apply {
            accessibilityDelegate = object : View.AccessibilityDelegate() {
                override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                    super.onInitializeAccessibilityNodeInfo(host, info)
                    info.className = Button::class.java.name
                }
            }
            setOnClickListener { startActivity(Intent(this@MainActivity, DriveActivity::class.java)) }
        }
        findViewById<View>(R.id.open_history).setOnClickListener {
            startActivity(Intent(this, HistoryActivity::class.java))
        }
        findViewById<View>(R.id.open_insights).setOnClickListener {
            startActivity(Intent(this, DashboardActivity::class.java))
        }
        findViewById<View>(R.id.more_button).setOnClickListener(::showMenu)
        setLogVisible(savedInstanceState?.getBoolean(LOG_VISIBLE) == true)
        logToggle.setOnClickListener { setLogVisible(!logScroll.isVisible) }

        syncButton.setOnClickListener {
            val state = backupState
            when {
                !state.enabled -> showBackupSettings(this)
                state.prefs.getString("paused", null) == SyncFailure.Action.SIGN_IN.name -> showBackupSettings(this, true)
                else -> synchronized(BackupWorker.settingsLock) {
                    state.prefs.edit().remove("paused").putString("status", "Waiting for sync.").apply()
                    BackupWorker.schedule(this)
                    syncButton.isEnabled = false
                }
            }
        }

        WindowCompat.setDecorFitsSystemWindows(window, false)
        applyWindowInsets()

        renderBackupStatus()
        requestNotificationPermission()
        if (!ObserverService.isCaptureStopped(this)) startCapture()
        updateStatus()
    }

    private fun startCapture(action: String? = null) {
        val intent = Intent(this, ObserverService::class.java)
        ContextCompat.startForegroundService(this, intent.setAction(action))
        if (!bound) {
            bound = bindService(Intent(this, ObserverService::class.java), connection, Context.BIND_AUTO_CREATE)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(LOG_VISIBLE, logScroll.isVisible)
    }

    override fun onStart() {
        super.onStart()
        backupState.prefs.registerOnSharedPreferenceChangeListener(backupPrefsObserver)
        if (backupConfigured) backupWork.observeForever(backupWorkObserver)
        renderBackupStatus()
    }

    override fun onStop() {
        if (backupConfigured) backupWork.removeObserver(backupWorkObserver)
        backupState.prefs.unregisterOnSharedPreferenceChangeListener(backupPrefsObserver)
        super.onStop()
    }

    override fun onDestroy() {
        updates.onDestroy()
        service?.setListener(null)
        if (bound) {
            runCatching { unbindService(connection) }
            bound = false
        }
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        updates.onResume()
        updateStatus()
    }

    override fun onPause() {
        updates.onPause()
        super.onPause()
    }

    @Deprecated("Routes the system install-permission result on this native Activity.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        updates.onActivityResult(requestCode)
    }

    private fun onSpotifyEvent(seq: Int, event: SpotifyEvent) {
        event.track?.takeIf { !it.name.isNullOrBlank() }?.let {
            latestTrack = it
        }
        val line = SpotifyEventFormatter.format(seq, event) + "\n"
        sessionLog.append(line)
        if (logScroll.isVisible) {
            logView.append(line)
            scrollLogToEnd()
        }
        updateStatus()
    }

    private fun renderAttached(service: ObserverService) {
        val count = service.eventCount
        sessionLog.clear()
        if (count > 0) {
            val countText = resources.getQuantityString(R.plurals.events_count, count, count)
            sessionLog.append(getString(R.string.log_attached, countText))
        }

        if (logScroll.isVisible) logView.text = sessionLog.toString()

        if (service.backlogOverCap) Toast.makeText(this, "Backup backlog exceeds 100 MiB. Pending captures were kept.", Toast.LENGTH_LONG).show()

        if (!pruneNotified && service.prunedSessions > 0) {
            pruneNotified = true
            val message = resources.getQuantityString(
                R.plurals.sessions_pruned,
                service.prunedSessions,
                service.prunedSessions,
            )
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }

        updateStatus()
    }

    private fun updateStatus() {
        val service = service
        val count = service?.eventCount ?: 0
        val title = when {
            service == null && ObserverService.isCaptureStopped(this) -> R.string.capture_stopped
            service == null -> R.string.capture_connecting
            !service.isObserving -> R.string.capture_stopped
            service.failure != null -> R.string.capture_save_failed
            else -> R.string.capture_listening
        }
        if (title != lastCaptureTitle) {
            statusView.setText(title)
            val statusColor = when (title) {
                R.string.capture_listening -> R.color.observer_accent
                R.string.capture_save_failed -> R.color.observer_warning
                else -> R.color.observer_muted
            }
            statusView.setTextColor(getColor(if (statusColor == R.color.observer_muted) R.color.observer_text else statusColor))
            captureIcon.imageTintList = ColorStateList.valueOf(getColor(statusColor))
        }
        if (title != lastCaptureTitle || count != lastCaptureCount) {
            val detail = when (title) {
                R.string.capture_connecting -> getString(R.string.capture_connecting_detail)
                R.string.capture_stopped -> getString(R.string.capture_stopped_detail)
                R.string.capture_save_failed -> getString(R.string.capture_failed_detail)
                else -> if (count == 0) getString(R.string.activity_waiting) else {
                    val countText = resources.getQuantityString(R.plurals.events_count, count, count)
                    getString(R.string.capture_listening_detail, countText)
                }
            }
            captureDetailView.text = detail
            lastCaptureTitle = title
            lastCaptureCount = count
        }
        val canControl = title != R.string.capture_connecting
        if (captureButton.isVisible != canControl) captureButton.isVisible = canControl
        if (canControl && !captureButton.isEnabled) captureButton.isEnabled = true
        val controlLabel = getString(if (title == R.string.capture_stopped) R.string.capture_start_recording
            else R.string.capture_stop_recording)
        if (canControl && captureButton.text != controlLabel) captureButton.text = controlLabel
        val track = latestTrack
        val activity = when {
            track?.name != null -> track.artist?.takeIf { it.isNotBlank() }?.let {
                getString(R.string.activity_track, track.name, it)
            } ?: track.name
            sessionLog.isNotEmpty() -> getString(R.string.activity_recorded)
            else -> getString(R.string.activity_empty)
        }
        if (activityDetailView.text != activity) activityDetailView.text = activity
        logToggle.isVisible = sessionLog.isNotEmpty()
    }

    private fun renderBackupStatus() {
        val prefs = backupState.prefs
        val lastStatus = prefs.getString("status", null)
        val stage = backupStage(
            configured = backupConfigured,
            enabled = backupState.enabled,
            paused = prefs.contains("paused"),
            work = workInfo.map { it.state },
            retrying = lastStatus == SyncFailure.Action.RETRY.message,
        )
        val backedUp = stage == BackupStage.IDLE && lastStatus == BackupWorker.COMPLETE_STATUS
        val progress = if (stage == BackupStage.SYNCING) {
            workInfo.firstOrNull { it.state == WorkInfo.State.RUNNING }?.progress?.let(::readSyncProgress)
        } else null
        val pausedReason = prefs.getString("paused", null)
        val needsSignIn = pausedReason == SyncFailure.Action.SIGN_IN.name
        val title = when (stage) {
            BackupStage.UNAVAILABLE -> R.string.backup_unavailable_title
            BackupStage.OFF -> R.string.backup_off_title
            BackupStage.QUEUED -> R.string.backup_queued_title
            BackupStage.SYNCING -> R.string.backup_syncing_title
            BackupStage.RETRYING -> R.string.backup_retrying_title
            BackupStage.PAUSED -> R.string.backup_paused_title
            BackupStage.IDLE -> if (backedUp) R.string.backup_up_to_date else R.string.backup_ready_title
        }
        val titleText = getString(title)
        if (backupStatusView.text != titleText) backupStatusView.text = titleText
        backupStatusView.setTextColor(getColor(when {
            backedUp -> R.color.observer_accent
            stage == BackupStage.PAUSED -> R.color.observer_warning
            else -> R.color.observer_text
        }))
        backupIcon.setImageResource(when {
            backedUp -> R.drawable.ic_observer_check
            stage == BackupStage.PAUSED -> R.drawable.ic_observer_warning
            else -> R.drawable.ic_observer_cloud
        })
        backupIcon.imageTintList = ColorStateList.valueOf(getColor(when (stage) {
            BackupStage.PAUSED -> R.color.observer_warning
            BackupStage.OFF, BackupStage.UNAVAILABLE -> R.color.observer_muted
            else -> R.color.observer_accent
        }))
        backupDetailView.text = when (stage) {
            BackupStage.UNAVAILABLE -> getString(R.string.backup_unavailable)
            BackupStage.OFF -> getString(R.string.backup_off)
            BackupStage.QUEUED -> getString(R.string.backup_queued)
            BackupStage.SYNCING -> if (progress == null) getString(R.string.backup_preparing) else
                getString(R.string.backup_verified, progress.verified, progress.total)
            BackupStage.RETRYING -> getString(R.string.backup_retrying)
            BackupStage.PAUSED -> getString(when (pausedReason) {
                SyncFailure.Action.SIGN_IN.name -> R.string.backup_expired
                SyncFailure.Action.EXHAUSTED.name -> R.string.backup_check_connection
                else -> R.string.backup_paused
            })
            BackupStage.IDLE -> getString(if (backedUp) R.string.backup_complete_detail else R.string.backup_waiting)
        }
        syncProgress.isVisible = progress != null
        syncProgress.progress = progress?.percent ?: 0
        syncButton.isVisible = stage != BackupStage.UNAVAILABLE
        syncButton.isEnabled = stage == BackupStage.IDLE || stage == BackupStage.OFF || stage == BackupStage.PAUSED
        syncButton.alpha = if (syncButton.isEnabled) 1f else 0.72f
        syncButton.text = when {
            stage == BackupStage.OFF -> getString(R.string.backup_setup)
            stage == BackupStage.PAUSED && needsSignIn -> getString(R.string.backup_sign_in)
            progress != null -> getString(R.string.backup_sync_percent, progress.percent)
            stage == BackupStage.SYNCING -> getString(R.string.backup_syncing_title)
            stage == BackupStage.QUEUED -> getString(R.string.backup_queued_title)
            stage == BackupStage.RETRYING -> getString(R.string.backup_retrying_title)
            else -> getString(R.string.backup_sync_now)
        }
    }

    private fun showMenu(anchor: View) {
        PopupMenu(this, anchor).apply {
            menuInflater.inflate(R.menu.observer_actions, menu)
            menu.findItem(R.id.action_backup_settings).isVisible = backupConfigured
            menu.findItem(R.id.action_clear).isEnabled = service?.isObserving == true
            menu.findItem(R.id.action_copy).isEnabled = sessionLog.isNotEmpty()
            menu.findItem(R.id.action_share).isEnabled = service?.currentFile != null
            setOnMenuItemClickListener { item ->
                when (item.itemId) {
                    R.id.action_backup_settings -> showBackupSettings(this@MainActivity)
                    R.id.action_clear -> AlertDialog.Builder(this@MainActivity)
                        .setTitle(R.string.clear_session_title)
                        .setMessage(R.string.clear_session_detail)
                        .setNegativeButton(android.R.string.cancel, null)
                        .setPositiveButton(R.string.clear_session_confirm) { _, _ -> clearLog() }
                        .show()
                    R.id.action_copy -> copyLog()
                    R.id.action_share -> shareSession()
                    else -> return@setOnMenuItemClickListener false
                }
                true
            }
            show()
        }
    }

    private fun setLogVisible(visible: Boolean) {
        logScroll.isVisible = visible
        logToggle.setText(if (visible) R.string.hide_activity_details else R.string.show_activity_details)
        logView.text = if (visible) sessionLog.toString() else ""
        if (visible) scrollLogToEnd()
    }

    private fun scrollLogToEnd() {
        logScroll.post { logScroll.scrollTo(0, logView.height) }
    }

    private fun clearLog() {
        service?.clearSession()
        sessionLog.clear()
        latestTrack = null
        pruneNotified = true
        setLogVisible(false)
        updateStatus()
        logScroll.scrollTo(0, 0)
    }

    private fun copyLog() {
        val text = sessionLog.toString().trimEnd()
        if (text.isEmpty()) {
            Toast.makeText(this, R.string.nothing_to_copy, Toast.LENGTH_SHORT).show()
            return
        }

        val clipboard = getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText(getString(R.string.app_name), text))

        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.S_V2) {
            Toast.makeText(this, R.string.log_copied, Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Shares the current NDJSON file. The file is flushed per record and owned by
     * the service, so this works while observation continues.
     */
    private fun shareSession() {
        val file = service?.currentFile
        if (file == null || !file.exists() || file.length() == 0L) {
            Toast.makeText(this, R.string.nothing_to_share, Toast.LENGTH_SHORT).show()
            return
        }

        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, file.name)
            clipData = ClipData.newRawUri(file.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivity(Intent.createChooser(intent, getString(R.string.share_session)))
    }

    private fun requestNotificationPermission() {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
        }
    }

    private fun applyWindowInsets() {
        val base = intArrayOf(
            root.paddingLeft,
            root.paddingTop,
            root.paddingRight,
            root.paddingBottom,
        )
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            view.setPadding(
                base[0] + bars.left,
                base[1] + bars.top,
                base[2] + bars.right,
                base[3] + bars.bottom,
            )
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    private companion object {
        const val REQUEST_NOTIFICATIONS = 1
        const val LOG_VISIBLE = "log_visible"
    }
}
