package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.util.Log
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
import java.io.File
import java.time.ZoneId
import java.util.Random

class MainActivity : Activity() {

    private lateinit var root: View
    private lateinit var logScroll: ScrollView
    private lateinit var logView: TextView
    private lateinit var emptyView: TextView
    private lateinit var statusView: TextView

    private var receiver: SpotifyBroadcastReceiver? = null
    private var recorder: PlaybackSessionRecorder? = null
    private var sessionFile: File? = null
    private var eventCount = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        root = findViewById(R.id.root)
        logScroll = findViewById(R.id.log_scroll)
        logView = findViewById(R.id.log)
        emptyView = findViewById(R.id.empty)
        statusView = findViewById(R.id.status)

        findViewById<Button>(R.id.clear_button).setOnClickListener { clearLog() }
        findViewById<Button>(R.id.copy_button).setOnClickListener { copyLog() }
        findViewById<Button>(R.id.share_button).setOnClickListener { shareSession() }

        WindowCompat.setDecorFitsSystemWindows(window, false)
        applyWindowInsets()
        pruneOldSessions()
        startSession()
        registerSpotifyReceiver()
    }

    override fun onDestroy() {
        endSession(PlaybackEventContract.REASON_ACTIVITY_DESTROYED)
        receiver?.let { runCatching { unregisterReceiver(it) } }
        receiver = null
        super.onDestroy()
    }

    private fun registerSpotifyReceiver() {
        if (receiver != null) return

        val newReceiver = SpotifyBroadcastReceiver(::onSpotifyEvent)
        val filter = IntentFilter().apply {
            SpotifyActions.ALL.forEach(::addAction)
        }

        try {
            // Spotify is a different app, so this receiver must be exported.
            // Apps targeting Android 13+ must pass RECEIVER_EXPORTED or
            // RECEIVER_NOT_EXPORTED for non-system broadcasts. ContextCompat
            // applies the flag correctly on older platform versions too.
            ContextCompat.registerReceiver(
                this,
                newReceiver,
                filter,
                ContextCompat.RECEIVER_EXPORTED,
            )
            receiver = newReceiver
            updateStatus()
        } catch (e: SecurityException) {
            Log.e(TAG, "Spotify receiver registration failed", e)
            statusView.text = getString(
                R.string.status_registration_failed,
                e.message ?: e.javaClass.simpleName,
            )
        }
    }

    private fun onSpotifyEvent(event: SpotifyEvent) {
        eventCount += 1
        emptyView.isVisible = false
        logView.append(SpotifyEventFormatter.format(eventCount, event))
        logView.append("\n")
        recorder?.record(event)
        updateStatus()
        logScroll.post { logScroll.fullScroll(View.FOCUS_DOWN) }
    }

    /**
     * Starts a new session. The file is only created when the first event
     * arrives, so opening the app and leaving it idle leaves nothing behind.
     */
    private fun startSession() {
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
        updateStatus()
    }

    /** Enforces the sessions-directory limits before a new session starts. */
    private fun pruneOldSessions() {
        val removed = runCatching {
            SessionRetention.prune(SessionFiles.sessionDirectory(this), System.currentTimeMillis())
        }.onFailure {
            Log.e(TAG, "Session retention failed", it)
        }.getOrDefault(0)

        if (removed > 0) {
            val message = resources.getQuantityString(R.plurals.sessions_pruned, removed, removed)
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    private fun endSession(reason: String) {
        recorder?.end(reason)
        recorder?.close()
        recorder = null
    }

    private fun clearLog() {
        endSession(PlaybackEventContract.REASON_USER_CLEAR)
        eventCount = 0
        logView.text = ""
        emptyView.isVisible = true
        startSession()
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

        // Android 13+ shows its own clipboard confirmation; a second toast is noise.
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.S_V2) {
            Toast.makeText(this, R.string.log_copied, Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Shares the current NDJSON file. The file is already flushed per record, so
     * the export is complete up to the moment of the tap and the session keeps
     * running afterwards.
     */
    private fun shareSession() {
        val file = sessionFile
        if (file == null || !file.exists() || file.length() == 0L) {
            Toast.makeText(this, R.string.nothing_to_share, Toast.LENGTH_SHORT).show()
            return
        }

        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            // text/plain is offered instead of application/x-ndjson because more
            // share targets accept it; the file name still ends in .ndjson.
            type = "text/plain"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, file.name)
            clipData = ClipData.newRawUri(file.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivity(Intent.createChooser(intent, getString(R.string.share_session)))
    }

    private fun updateStatus() {
        val count = resources.getQuantityString(R.plurals.events_count, eventCount, eventCount)
        val recorder = recorder
        statusView.text = when {
            recorder?.failure != null ->
                getString(R.string.status_save_failed, count, recorder.failure)

            recorder == null -> getString(R.string.status_stopped, count)

            else -> getString(R.string.status_listening, count, recorder.sessionId)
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
        const val TAG = "SpotifyObserver"
    }
}
