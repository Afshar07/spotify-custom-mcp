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
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.view.View
import android.widget.Button
import android.widget.PopupMenu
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
    private lateinit var musicPanel: View
    private lateinit var toolsPanel: View
    private lateinit var musicTab: Button
    private lateinit var toolsTab: Button
    internal lateinit var musicPicker: MusicPickerController
        private set
    private var toolsVisible = false
    private var started = false
    private lateinit var logScroll: ScrollView
    private lateinit var logView: TextView
    private lateinit var recordingCard: HomeCard
    private val captureButton get() = recordingCard.action
    private lateinit var activityDetailView: TextView
    private lateinit var logToggle: Button
    private lateinit var backupCard: HomeCard
    private var backupAction: BackupHomeAction? = null
    private var submittingRetry = false
    private var startingCapture = false
    private var awaitingAutoAccess = false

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
        awaitingAutoAccess = savedInstanceState?.getBoolean("awaiting_auto_access") == true

        root = findViewById(R.id.home_root)
        toolsPanel = findViewById(R.id.root)
        musicPanel = findViewById(R.id.home_music_panel)
        musicTab = findViewById(R.id.home_music_tab)
        toolsTab = findViewById(R.id.home_tools_tab)
        musicPicker = MusicPickerController(this, musicPanel)
        musicPicker.bind()
        musicTab.setOnClickListener { showTools(false) }
        toolsTab.setOnClickListener { showTools(true) }
        showTools(savedInstanceState?.getBoolean("tools_visible") == true)
        updates = ObserverUpdateUi(this, findViewById(R.id.update_button))
        logScroll = findViewById(R.id.log_scroll)
        logView = findViewById(R.id.log)
        recordingCard = findViewById(R.id.home_recording)
        captureButton.setOnClickListener {
            val current = service
            if (current?.isObserving == true) {
                current.stopObservation()
            } else {
                if (SpotifyAutoCaptureService.enabled(this)) showAutoCaptureSettings()
                else startManualCapture()
            }
        }
        activityDetailView = findViewById(R.id.activity_detail)
        logToggle = findViewById(R.id.log_toggle)
        backupCard = findViewById(R.id.home_backup)
        val picker = findViewById<HomeCard>(R.id.open_drive)
        picker.asDestination(
            HomeCardContent(
                title = getString(R.string.drive),
                label = getString(R.string.home_drive_label),
                detail = getString(R.string.home_drive_detail),
            ),
            getString(R.string.home_drive_accessibility),
            artwork = R.drawable.ic_observer_drive_grooves,
        ) { startActivity(Intent(this, DriveActivity::class.java)) }

        findViewById<HomeCard>(R.id.open_wrapped).asDestination(
            HomeCardContent(title = getString(R.string.wrapped_title), detail = getString(R.string.wrapped_detail)),
            getString(R.string.wrapped_title),
        ) { startActivity(Intent(this, WrappedActivity::class.java)) }

        homeShortcut(R.id.open_history, R.string.home_history_short, HistoryActivity::class.java)
        homeShortcut(R.id.open_insights, R.string.home_dashboard_short, DashboardActivity::class.java)
        findViewById<View>(R.id.more_button).setOnClickListener(::showMenu)
        setLogVisible(savedInstanceState?.getBoolean(LOG_VISIBLE) == true)
        logToggle.setOnClickListener { setLogVisible(!logScroll.isVisible) }

        backupCard.action.setOnClickListener { onBackupAction() }

        WindowCompat.setDecorFitsSystemWindows(window, false)
        applyWindowInsets()

        renderBackupStatus()
        if (!SpotifyAutoCaptureService.enabled(this)) {
            requestNotificationPermission()
            if (!ObserverService.isCaptureStopped(this)) startCapture()
        }
        updateStatus()
    }

    private fun showTools(visible: Boolean) {
        toolsVisible = visible
        musicPanel.isVisible = !visible
        toolsPanel.isVisible = visible
        fun styleTab(button: Button, active: Boolean) {
            button.isSelected = active
            if (active) {
                button.setBackgroundResource(R.drawable.observer_button)
                button.setTextColor(getColor(android.R.color.black))
            } else {
                val value = android.util.TypedValue()
                theme.resolveAttribute(android.R.attr.selectableItemBackground, value, true)
                button.setBackgroundResource(value.resourceId)
                button.setTextColor(getColor(R.color.observer_text))
            }
        }
        styleTab(musicTab, !visible)
        styleTab(toolsTab, visible)
        if (started) {
            if (visible) musicPicker.stop() else {
                musicPicker.start()
                musicPicker.resume()
            }
        }
    }

    @Deprecated("Routes Back from the secondary Observer panel to Music.")
    override fun onBackPressed() {
        if (toolsVisible) showTools(false) else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    private fun homeShortcut(id: Int, label: Int, destination: Class<out Activity>) {
        val title = getString(label)
        findViewById<HomeCard>(id).asDestination(HomeCardContent(title), title) {
            startActivity(Intent(this, destination))
        }
    }

    private fun onBackupAction() {
        when (backupAction) {
            BackupHomeAction.SET_UP -> showBackupSettings(this)
            BackupHomeAction.SIGN_IN -> showBackupSettings(this, true)
            BackupHomeAction.SYNC -> synchronized(BackupWorker.settingsLock) {
                backupState.prefs.edit().remove("paused").putString("status", "Waiting for sync.").apply()
                BackupWorker.schedule(this)
                backupCard.action.isEnabled = false
            }
            BackupHomeAction.RETRY -> {
                val retry = pendingBackupRetry(workInfo) ?: return
                if (submittingRetry) return
                submittingRetry = true
                renderBackupStatus()
                BackupWorker.retryNow(this, retry.id) { error ->
                    submittingRetry = false
                    if (!isDestroyed) {
                        if (error) Toast.makeText(this, R.string.backup_retry_request_error, Toast.LENGTH_SHORT).show()
                        renderBackupStatus()
                    }
                }
            }
            null -> Unit
        }
    }

    private fun startManualCapture() {
        startingCapture = true
        captureButton.isEnabled = false
        sessionLog.clear()
        latestTrack = null
        if (logScroll.isVisible) logView.text = ""
        requestNotificationPermission()
        startCapture(ObserverService.ACTION_START)
    }

    private fun enableAutoCapture() {
        if (SpotifyAutoCaptureService.hasAccess(this)) {
            SpotifyAutoCaptureService.setEnabled(this, true)
            service?.stopObservation()
            updateStatus()
        } else {
            awaitingAutoAccess = true
            runCatching { startActivity(Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
                .onFailure {
                    awaitingAutoAccess = false
                    Toast.makeText(this, R.string.auto_access_needed, Toast.LENGTH_LONG).show()
                }
        }
    }

    private fun showAutoCaptureSettings() {
        val enabled = SpotifyAutoCaptureService.enabled(this)
        val access = SpotifyAutoCaptureService.hasAccess(this)
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.auto_capture_title)
            .setMessage(R.string.auto_capture_explainer)
            .setNegativeButton(android.R.string.cancel, null)
        if (!enabled) {
            dialog.setPositiveButton(R.string.auto_capture_enable) { _, _ -> enableAutoCapture() }
        } else {
            dialog.setPositiveButton(R.string.auto_capture_disable) { _, _ ->
                SpotifyAutoCaptureService.setEnabled(this, false)
                updateStatus()
            }
            if (!access) {
                dialog.setNeutralButton(R.string.auto_capture_grant) { _, _ -> enableAutoCapture() }
                if (service?.isObserving != true) {
                    dialog.setNegativeButton(R.string.capture_start_recording) { _, _ -> startManualCapture() }
                }
            } else if (service?.isObserving != true) {
                dialog.setNeutralButton(R.string.capture_start_recording) { _, _ -> startManualCapture() }
            }
        }
        dialog.show()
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
        outState.putBoolean("tools_visible", toolsVisible)
        outState.putBoolean("awaiting_auto_access", awaitingAutoAccess)
    }

    override fun onStart() {
        super.onStart()
        started = true
        if (!toolsVisible) musicPicker.start()
        SpotifyAutoCaptureService.changed = ::updateStatus
        backupState.prefs.registerOnSharedPreferenceChangeListener(backupPrefsObserver)
        if (backupConfigured) backupWork.observeForever(backupWorkObserver)
        renderBackupStatus()
    }

    override fun onStop() {
        started = false
        musicPicker.stop()
        if (backupConfigured) backupWork.removeObserver(backupWorkObserver)
        backupState.prefs.unregisterOnSharedPreferenceChangeListener(backupPrefsObserver)
        if (SpotifyAutoCaptureService.changed == ::updateStatus) SpotifyAutoCaptureService.changed = null
        super.onStop()
    }

    override fun onDestroy() {
        musicPicker.destroy()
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
        if (!toolsVisible) musicPicker.resume()
        if (awaitingAutoAccess) {
            awaitingAutoAccess = false
            if (SpotifyAutoCaptureService.hasAccess(this)) enableAutoCapture()
        }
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
        if (service?.isObserving == true) startingCapture = false
        val auto = SpotifyAutoCaptureService.enabled(this) && service?.isObserving != true && !startingCapture
        val title = when {
            auto && !SpotifyAutoCaptureService.hasAccess(this) -> R.string.auto_access_needed
            auto && SpotifyAutoCaptureService.hasFailed -> R.string.capture_save_failed
            auto && SpotifyAutoCaptureService.isRecording -> R.string.auto_capture_recording
            auto && SpotifyAutoCaptureService.isReady -> R.string.auto_capture_waiting
            auto -> R.string.auto_capture_connecting
            service == null && ObserverService.isCaptureStopped(this) -> R.string.capture_stopped
            service == null -> R.string.capture_connecting
            !service.isObserving -> R.string.capture_stopped
            service.failure != null -> R.string.capture_save_failed
            else -> R.string.capture_listening
        }
        val detail = when (title) {
            R.string.auto_access_needed -> getString(R.string.auto_access_detail)
            R.string.auto_capture_recording, R.string.auto_capture_waiting -> getString(R.string.auto_capture_detail)
            R.string.auto_capture_connecting -> getString(R.string.auto_connecting_detail)
            R.string.capture_connecting -> getString(R.string.capture_connecting_detail)
            R.string.capture_stopped -> getString(R.string.capture_stopped_detail)
            R.string.capture_save_failed -> getString(R.string.capture_failed_detail)
            else -> if (count == 0) getString(R.string.activity_waiting) else null
        }
        recordingCard.render(HomeCardContent(
            title = getString(title),
            detail = detail,
            icon = R.drawable.ic_observer_activity,
            action = when {
                auto -> getString(R.string.auto_capture_manage)
                title == R.string.capture_connecting -> null
                title == R.string.capture_stopped -> getString(R.string.capture_start_recording)
                else -> getString(R.string.capture_stop_recording)
            },
            actionEnabled = !startingCapture,
            warning = title == R.string.capture_save_failed,
            muted = title == R.string.capture_stopped,
        ))
        val track = if (auto) SpotifyAutoCaptureService.latestTrack else latestTrack
        val activity = when {
            track?.name != null -> {
                val trackLine = track.artist?.takeIf { it.isNotBlank() }?.let {
                    getString(R.string.activity_track, track.name, it)
                } ?: track.name
                getString(R.string.home_last_heard, trackLine)
            }
            count > 0 || sessionLog.isNotEmpty() -> resources.getQuantityString(R.plurals.events_count, count, count)
            else -> null
        }
        if (activityDetailView.text.toString() != activity.orEmpty()) activityDetailView.text = activity
        activityDetailView.isVisible = activity != null
        logToggle.isVisible = sessionLog.isNotEmpty()
    }

    private fun renderBackupStatus() {
        val prefs = backupState.prefs
        val stage = backupStage(
            configured = backupConfigured,
            enabled = backupState.enabled,
            paused = prefs.contains("paused"),
            work = workInfo.map { it.state },
            retrying = pendingBackupRetry(workInfo) != null,
        )
        val backedUp = stage == BackupStage.IDLE && prefs.getString("status", null) == BackupWorker.COMPLETE_STATUS
        val progress = workInfo.firstOrNull { it.state == WorkInfo.State.RUNNING }?.progress?.let(::readSyncProgress)
        val state = backupHomePresentation(
            resources, stage, backedUp, prefs.getString("paused", null), progress, submittingRetry,
        )
        backupAction = state.action
        backupCard.render(state.content)
    }

    private fun showMenu(anchor: View) {
        PopupMenu(this, anchor).apply {
            menuInflater.inflate(R.menu.observer_actions, menu)
            menu.findItem(R.id.action_backup_settings).isVisible = backupConfigured
            menu.findItem(R.id.action_clear).isEnabled = service?.isObserving == true
            menu.findItem(R.id.action_copy).isEnabled = sessionLog.isNotEmpty()
            menu.findItem(R.id.action_share).isEnabled = shareableCapture() != null
            setOnMenuItemClickListener { item ->
                when (item.itemId) {
                    R.id.action_auto_capture -> showAutoCaptureSettings()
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
    private fun shareableCapture() = if (SpotifyAutoCaptureService.enabled(this) && service?.isObserving != true) {
        SpotifyAutoCaptureService.latestFile
    } else {
        service?.currentFile
    }?.takeIf { it.isFile && it.length() > 0L }

    private fun shareSession() {
        val file = shareableCapture()
        if (file == null) {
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
