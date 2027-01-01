package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HttpsURLConnection

private val musicUri = Regex("spotify:track:[A-Za-z0-9]{22}")
internal data class MusicTrack(val uri: String, val title: String, val artist: String, val reason: String)
internal data class MusicList(val id: String, val deviceId: String?, val deviceName: String?, val tracks: List<MusicTrack>, val queueState: String, val contextSource: String? = null)
internal fun parseMusicList(value: JSONObject): MusicList {
    val device = value.optJSONObject("device")
    val rows = value.getJSONArray("tracks")
    val tracks = (0 until minOf(rows.length(), 12)).mapNotNull { i ->
        val row = rows.optJSONObject(i) ?: return@mapNotNull null
        val uri = row.optString("uri")
        if (!musicUri.matches(uri)) return@mapNotNull null
        MusicTrack(uri, row.optString("title"), row.optString("artist"), row.optString("reason"))
    }.distinctBy { it.uri }
    return MusicList(UUID.fromString(value.getString("id")).toString(), device?.optString("id")?.takeIf { it.isNotBlank() },
        device?.optString("name")?.takeIf { it.isNotBlank() }, tracks, value.optString("queueState", if (device == null) "no_device" else "ready"),
        value.optString("contextSource").takeIf { it == "local" || it == "spotify" })
}
internal fun musicScopedAccess(key: String, scope: String): String = Mac.getInstance("HmacSHA256").run {
    init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
    doFinal(scope.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}

/** Explicit selection and append only: never starts, pauses, or replaces Spotify playback. */
class MusicPickerActivity : Activity() {
    private val requests = Executors.newSingleThreadExecutor()
    private val artwork by lazy { HistoryArtwork(applicationContext) }
    private val readSettings by lazy { getSharedPreferences("drive-picker", MODE_PRIVATE) }
    private val settings by lazy { getSharedPreferences("music-picker", MODE_PRIVATE) }
    private lateinit var rows: LinearLayout
    private lateinit var device: TextView
    private lateinit var status: TextView
    private lateinit var queue: Button
    private lateinit var refresh: Button
    private lateinit var tune: Button
    private var list: MusicList? = null
    private val selected = linkedSetOf<String>()
    private val queued = mutableSetOf<String>()
    private var busy = false
    private var includeRecent = false
    private var returningFromSpotify = false
    @Volatile private var closed = false
    private val modes = listOf("adaptive", "session_flow", "rediscover", "explore", "deep_cuts")
    private val modeLabels = listOf(R.string.music_mode_adaptive, R.string.music_mode_flow, R.string.music_mode_rediscover, R.string.music_mode_explore, R.string.music_mode_deep)
    private var mode = "adaptive"
    private var tuneSheet: PickerSheet? = null
    private val liveHandler = Handler(Looper.getMainLooper())
    private var foreground = false
    private var selectionTouched = false
    private var lastLoadAt = 0L
    private var liveDirty = false
    private var loadedRevision = 0L
    private val refreshLive = Runnable {
        if (foreground && mode == "session_flow" && liveDirty && !busy && !selectionTouched &&
            queued.isEmpty() && readSettings.contains("access")) load(auto = true)
    }
    private val liveListener: () -> Unit = {
        liveHandler.post {
            if (foreground && mode == "session_flow") {
                liveDirty = true
                if (!busy) status.setText(R.string.music_live_changed)
                scheduleLiveRefresh()
            }
        }
    }

    private fun scheduleLiveRefresh() {
        liveHandler.removeCallbacks(refreshLive)
        if (foreground && liveDirty && mode == "session_flow" && !selectionTouched && queued.isEmpty()) {
            // Debounce rapid skips and cap hosted rank requests; never refresh a
            // user-edited or partially queued selection behind their back.
            val delay = maxOf(2_000L, 30_000L - (SystemClock.elapsedRealtime() - lastLoadAt))
            liveHandler.postDelayed(refreshLive, delay)
        }
    }

    override fun onStart() {
        super.onStart()
        foreground = true
        LiveSessionUpdates.subscribe(liveListener)
        if (list != null && mode == "session_flow" && LiveSessionUpdates.currentRevision() != loadedRevision) {
            liveListener()
        }
    }

    override fun onStop() {
        foreground = false
        LiveSessionUpdates.unsubscribe(liveListener)
        liveHandler.removeCallbacksAndMessages(null)
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_music_picker)
        rows = findViewById(R.id.music_rows)
        device = findViewById(R.id.music_device)
        status = findViewById(R.id.music_status)
        queue = findViewById(R.id.music_queue_selected)
        refresh = findViewById(R.id.music_refresh)
        tune = findViewById(R.id.music_tune)
        mode = settings.getString("mode", "adaptive")?.takeIf { it in modes } ?: "adaptive"
        includeRecent = settings.getBoolean("include-recent", false)
        refresh.setOnClickListener { load() }
        tune.setOnClickListener {
            tuneSheet?.dismiss()
            tuneSheet = PickerSheet(this, R.string.music_tune, getString(modeLabels[modes.indexOf(mode)]), bottom = true).apply {
                modes.forEachIndexed { index, candidate ->
                    row(modeLabels[index], null) {
                        mode = candidate; settings.edit().putString("mode", mode).apply(); load()
                    }
                }
                group(R.string.music_freshness)
                row(if (includeRecent) R.string.music_avoid_recent else R.string.music_allow_recent,
                    if (includeRecent) R.string.music_avoid_recent_hint else R.string.music_allow_recent_hint) {
                    includeRecent = !includeRecent
                    settings.edit().putBoolean("include-recent", includeRecent).apply()
                    load()
                }
                show()
            }
        }
        queue.setOnClickListener {
            if (list?.queueState == "no_device") openSpotify()
            else queueTracks(list?.tracks.orEmpty().filter { it.uri in selected && it.uri !in queued })
        }
        render()
        if (readSettings.contains("access")) load()
    }

    private fun openSpotify() {
        val intent = packageManager.getLaunchIntentForPackage("com.spotify.music")
        if (intent == null) {
            status.setText(R.string.music_spotify_missing)
            return
        }
        returningFromSpotify = true
        selectionTouched = true
        liveHandler.removeCallbacks(refreshLive)
        runCatching { startActivity(intent) }.onFailure {
            returningFromSpotify = false
            status.setText(R.string.music_spotify_missing)
        }
    }

    override fun onResume() {
        super.onResume()
        if (returningFromSpotify || list?.queueState == "no_device") {
            returningFromSpotify = false
            list?.let { load(checkBatch = it.id) }
        }
    }

    private fun renderQueue() {
        val current = list
        val count = selected.count { it !in queued }
        val noDevice = current?.queueState == "no_device"
        queue.text = if (noDevice) getString(R.string.music_open_spotify) else getString(R.string.music_queue_count, count)
        queue.isEnabled = !busy && (noDevice || (current?.deviceId != null && count > 0))
        queue.alpha = if (queue.isEnabled) 1f else 0.42f
    }

    private fun render() {
        val current = list
        val usable = !busy && current?.deviceId != null
        device.text = when {
            current == null -> getString(R.string.music_picker_title)
            current.queueState == "unavailable" -> getString(R.string.music_queue_unavailable)
            current.queueState == "no_device" -> getString(R.string.music_no_device)
            else -> getString(R.string.music_device, current.deviceName ?: "Spotify")
        }
        refresh.setText(if (readSettings.contains("access")) R.string.music_refresh else R.string.music_connect)
        refresh.isEnabled = !busy
        tune.isEnabled = !busy && readSettings.contains("access")
        renderQueue()
        rows.removeAllViews()
        current?.tracks?.forEachIndexed { index, track ->
            val card = layoutInflater.inflate(R.layout.music_track_actions, rows, false)
            val rowParams = card.layoutParams
            val swipeCard = MusicSwipeCard(this, card) {
                // Batch changes or an operation in-flight invalidate the gesture.
                if (list?.id == current?.id && !busy && track.uri !in queued) queueTracks(listOf(track))
            }.apply {
                layoutParams = rowParams
                swipeEnabled = usable && track.uri !in queued
            }
            val cover = card.findViewById<android.widget.ImageView>(R.id.music_art)
            artwork.bind(cover, track.uri)
            card.findViewById<TextView>(R.id.music_track_rank).text = getString(R.string.music_rank, index + 1)
            card.findViewById<TextView>(R.id.music_track_title).text = track.title
            card.findViewById<TextView>(R.id.music_track_artist).text = track.artist
            card.findViewById<TextView>(R.id.music_track_reason).text = track.reason
            val checkbox = card.findViewById<CheckBox>(R.id.music_select)
            val button = card.findViewById<Button>(R.id.music_queue_one)
            val selectedRow = card.findViewById<View>(R.id.music_track_select_area)
            val selectable = !busy && track.uri !in queued
            checkbox.contentDescription = getString(R.string.music_select_track, track.title)
            checkbox.isChecked = track.uri in selected && track.uri !in queued
            checkbox.isEnabled = selectable
            selectedRow.isEnabled = selectable
            fun updateSelected(checked: Boolean) {
                checkbox.text = getString(if (checked) R.string.music_selected else R.string.music_select)
                card.isSelected = checked
                swipeCard.isSelected = checked
                renderQueue()
            }
            updateSelected(checkbox.isChecked)
            checkbox.setOnCheckedChangeListener { _, checked ->
                selectionTouched = true
                liveHandler.removeCallbacks(refreshLive)
                if (checked) selected.add(track.uri) else selected.remove(track.uri)
                updateSelected(checked)
            }
            selectedRow.setOnClickListener { if (selectable) checkbox.isChecked = !checkbox.isChecked }
            button.contentDescription = getString(R.string.music_queue_track, track.title)
            button.setText(if (track.uri in queued) R.string.music_queued else R.string.music_queue_add)
            button.isEnabled = usable && track.uri !in queued
            button.alpha = if (button.isEnabled || track.uri in queued) 1f else 0.4f
            button.setOnClickListener { queueTracks(listOf(track)) }
            rows.addView(swipeCard)
        }
    }

    private fun keyDialog(write: Boolean, proceed: (String) -> Unit) {
        val field = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(true); isSaveEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            hint = getString(R.string.drive_key)
        }
        val dialog = AlertDialog.Builder(this).setTitle(if (write) R.string.music_enable_queue else R.string.music_connect)
            .setMessage(if (write) R.string.music_queue_setup else R.string.drive_setup_help)
            .setView(field).setNegativeButton(android.R.string.cancel, null).setPositiveButton(android.R.string.ok, null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val key = field.text.toString().trim()
                if (!key.matches(Regex("[0-9a-f]{64}"))) field.error = getString(R.string.drive_key_invalid)
                else {
                    val token = musicScopedAccess(key, if (write) "observer-music-queue-v1" else "observer-drive-picker-v1")
                    field.text.clear(); dialog.dismiss(); proceed(token)
                }
            }
        }
        dialog.show()
    }

    private fun load(setup: String? = null, checkBatch: String? = null, auto: Boolean = false) {
        if (busy) return
        val access = setup ?: readSettings.getString("access", null)
        if (access == null) { keyDialog(false) { load(it) }; return }
        val previousList = list
        val previousSelection = selected.toSet()
        val previousQueued = queued.toSet()
        busy = true
        if (checkBatch == null) {
            lastLoadAt = SystemClock.elapsedRealtime(); liveDirty = false; selectionTouched = false
            loadedRevision = LiveSessionUpdates.currentRevision()
            if (!auto) { list = null; selected.clear(); queued.clear() }
        }
        status.setText(R.string.music_loading); render()
        val args = JSONObject().put("mode", mode).put("limit", 8).put("includeRecent", includeRecent)
        checkBatch?.let { args.put("checkBatchId", it) }
        val captureLocal = checkBatch == null && mode == "session_flow"
        requests.execute {
            if (captureLocal) LiveSessionSnapshot.active()?.let { args.put("localSession", it) }
            val result = runCatching { parseMusicList(post(false, access, args)) }
            runOnUiThread {
                if (closed || isFinishing) return@runOnUiThread
                busy = false
                result.onSuccess { batch ->
                    readSettings.edit().putString("access", access).apply()
                    list = batch
                    val available = batch.tracks.map { it.uri }.toSet()
                    selected.clear(); queued.clear()
                    if (batch.id == checkBatch) {
                        selected.addAll(previousSelection.intersect(available))
                        queued.addAll(previousQueued.intersect(available))
                    } else selected.addAll(available)
                    status.text = when {
                        batch.tracks.isEmpty() -> getString(R.string.music_no_tracks)
                        batch.queueState == "no_device" -> getString(R.string.music_start_playback_hint)
                        batch.queueState == "unavailable" -> getString(R.string.music_queue_failed)
                        batch.contextSource == "local" -> getString(R.string.music_live_local)
                        batch.contextSource == "spotify" -> getString(R.string.music_live_spotify)
                        else -> ""
                    }
                }.onFailure {
                    if (it is SecurityException) readSettings.edit().remove("access").apply()
                    if (auto) {
                        // A failed refresh might have invalidated the old batch server-side.
                        list = previousList?.copy(deviceId = null, queueState = "unavailable")
                    } else { list = null; selected.clear(); queued.clear() }
                    status.setText(if (it is SecurityException) R.string.drive_access_error else R.string.music_load_failed)
                }
                render()
                if (liveDirty) scheduleLiveRefresh()
            }
        }
    }

    private fun queueTracks(tracks: List<MusicTrack>, setup: String? = null) {
        if (busy || tracks.isEmpty()) return
        selectionTouched = true
        liveHandler.removeCallbacks(refreshLive)
        val batch = list ?: return
        val id = batch.deviceId ?: return
        val token = setup ?: settings.getString("queue-access", null)
        // The tapped Queue button is the explicit action; first-use scope setup is still required.
        if (token == null) { keyDialog(true) { queueTracks(tracks, it) }; return }
        addTracks(batch.id, id, tracks, token)
    }

    private fun addTracks(batch: String, deviceId: String, tracks: List<MusicTrack>, token: String) {
        busy = true; render()
        requests.execute {
            var added = 0; var already = 0; var failure = 0
            val done = mutableListOf<String>()
            for ((index, track) in tracks.withIndex()) {
                if (closed || Thread.currentThread().isInterrupted) break
                runOnUiThread { if (!closed) status.text = getString(R.string.music_queueing, index + 1, tracks.size) }
                val args = JSONObject().put("batchId", batch).put("requestId", UUID.randomUUID().toString()).put("deviceId", deviceId).put("uri", track.uri)
                val response = runCatching { post(true, token, args).getString("outcome") }
                if (response.isFailure) {
                    failure = if (response.exceptionOrNull() is SecurityException) R.string.drive_access_error else R.string.music_queue_unknown
                    break
                }
                when (response.getOrThrow()) {
                    "queued" -> { added++; done.add(track.uri) }
                    "already_queued" -> { already++; done.add(track.uri) }
                    "device_changed", "expired" -> failure = R.string.music_queue_changed
                    "unknown" -> failure = R.string.music_queue_unknown
                    "busy" -> failure = R.string.music_queue_busy
                    "rate_limited" -> failure = R.string.music_rate_limited
                    "rejected" -> failure = R.string.music_queue_rejected
                    else -> failure = R.string.music_queue_failed
                }
                if (failure != 0) break
            }
            runOnUiThread {
                if (closed || isFinishing) return@runOnUiThread
                busy = false
                queued.addAll(done); selected.removeAll(done.toSet())
                if (failure == R.string.drive_access_error) settings.edit().remove("queue-access").apply()
                else if (done.isNotEmpty()) settings.edit().putString("queue-access", token).apply()
                status.text = if (failure == 0) getString(R.string.music_queue_done, added, already)
                    else getString(R.string.music_queue_partial, added, already, getString(failure))
                // Do not let an ambiguous outcome be retried with a fresh id. User must refresh the live queue.
                if (failure != 0 && failure != R.string.drive_access_error) list = list?.copy(deviceId = null, queueState = "unavailable")
                render()
            }
        }
    }

    private fun post(write: Boolean, access: String, args: JSONObject): JSONObject {
        val suffix = if (write) "/queue" else ""
        val conn = URL("https://spotify-curator-mcp.mr-afshar.workers.dev/observer/music$suffix").openConnection() as HttpsURLConnection
        try {
            conn.connectTimeout = 8_000; conn.readTimeout = 15_000; conn.instanceFollowRedirects = false
            conn.requestMethod = "POST"; conn.doOutput = true
            conn.setRequestProperty("Authorization", "Bearer $access")
            conn.setRequestProperty("Content-Type", "application/json")
            val bytes = args.toString().toByteArray(Charsets.UTF_8)
            conn.setFixedLengthStreamingMode(bytes.size)
            conn.outputStream.use { it.write(bytes) }
            if (conn.responseCode == 401) throw SecurityException()
            check(conn.responseCode == 200)
            return conn.inputStream.bufferedReader().use { JSONObject(it.readText()) }
        } finally { conn.disconnect() }
    }

    override fun onDestroy() {
        closed = true; foreground = false; LiveSessionUpdates.unsubscribe(liveListener); liveHandler.removeCallbacksAndMessages(null); tuneSheet?.dismiss(); requests.shutdownNow(); artwork.close(); super.onDestroy()
    }
}
