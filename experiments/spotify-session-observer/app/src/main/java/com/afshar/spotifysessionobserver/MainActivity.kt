package com.afshar.spotifysessionobserver

import android.Manifest
import android.app.Activity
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

    private lateinit var root: View
    private lateinit var logScroll: ScrollView
    private lateinit var logView: TextView
    private lateinit var emptyView: TextView
    private lateinit var statusView: TextView
    private lateinit var backupStatusView: TextView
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

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val local = (binder as? ObserverService.LocalBinder)?.service() ?: return
            service = local
            local.setListener(::onSpotifyEvent)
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
        logScroll = findViewById(R.id.log_scroll)
        logView = findViewById(R.id.log)
        emptyView = findViewById(R.id.empty)
        statusView = findViewById(R.id.status)
        backupStatusView = findViewById(R.id.backup_status)
        syncButton = findViewById(R.id.sync_button)

        findViewById<Button>(R.id.clear_button).setOnClickListener { clearLog() }
        findViewById<Button>(R.id.copy_button).setOnClickListener { copyLog() }
        findViewById<Button>(R.id.share_button).setOnClickListener { shareSession() }

        findViewById<Button>(R.id.backup_button).setOnClickListener { showBackupSettings(this) }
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

        requestNotificationPermission()
        ContextCompat.startForegroundService(this, Intent(this, ObserverService::class.java))
        bound = bindService(Intent(this, ObserverService::class.java), connection, Context.BIND_AUTO_CREATE)
        updateStatus()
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
        service?.setListener(null)
        if (bound) {
            runCatching { unbindService(connection) }
            bound = false
        }
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        updateStatus()
    }

    private fun onSpotifyEvent(seq: Int, event: SpotifyEvent) {
        emptyView.isVisible = false
        logView.append(SpotifyEventFormatter.format(seq, event))
        logView.append("\n")
        updateStatus()
        logScroll.post { logScroll.fullScroll(View.FOCUS_DOWN) }
    }

    private fun renderAttached(service: ObserverService) {
        val count = service.eventCount
        logView.text = ""
        emptyView.isVisible = count == 0
        if (count > 0) {
            val countText = resources.getQuantityString(R.plurals.events_count, count, count)
            logView.text = getString(R.string.log_attached, countText)
        }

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
        val countText = resources.getQuantityString(R.plurals.events_count, count, count)

        statusView.text = when {
            service == null -> getString(R.string.status_connecting)
            !service.isObserving -> getString(R.string.status_stopped, countText)
            service.failure != null -> getString(R.string.status_save_failed, countText, service.failure)
            else -> getString(R.string.status_listening, countText, service.currentSessionId)
        }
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
        val detail = when (stage) {
            BackupStage.UNAVAILABLE -> getString(R.string.backup_unavailable)
            BackupStage.OFF -> getString(R.string.backup_off)
            BackupStage.QUEUED -> getString(R.string.backup_queued)
            BackupStage.SYNCING -> getString(R.string.backup_syncing)
            BackupStage.RETRYING -> getString(R.string.backup_retrying)
            BackupStage.PAUSED -> lastStatus ?: getString(R.string.backup_paused)
            BackupStage.IDLE -> lastStatus ?: getString(R.string.backup_waiting)
        }
        backupStatusView.text = getString(R.string.backup_status_label, detail)
        syncButton.isEnabled = stage !in setOf(BackupStage.UNAVAILABLE, BackupStage.QUEUED, BackupStage.SYNCING, BackupStage.RETRYING)
    }

    private fun clearLog() {
        service?.clearSession()
        logView.text = ""
        emptyView.isVisible = true
        pruneNotified = true
        updateStatus()
        logScroll.scrollTo(0, 0)
    }

    private fun copyLog() {
        val text = logView.text.toString().trimEnd()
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
    }
}
