package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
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
internal data class MusicList(val id: String, val deviceId: String?, val deviceName: String?, val tracks: List<MusicTrack>, val queueState: String, val contextSource: String? = null, val expiresAt: Long = Long.MAX_VALUE)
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
        value.optString("contextSource").takeIf { it == "local" || it == "spotify" }, value.optLong("expiresAt", Long.MAX_VALUE))
}
internal fun musicScopedAccess(key: String, scope: String): String = Mac.getInstance("HmacSHA256").run {
    init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
    doFinal(scope.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}

/** Explicit selection and append only: never starts, pauses, or replaces Spotify playback. */
internal class MusicPickerController(private val host: Activity, private val root: View) {
    private fun getString(id: Int, vararg args: Any) = host.getString(id, *args)
    private var initialLoadAttempted = false
    private val requests = Executors.newSingleThreadExecutor()
    private val artwork by lazy { HistoryArtwork(host.applicationContext) }
    private val readSettings by lazy { host.getSharedPreferences("drive-picker", Context.MODE_PRIVATE) }
    private val settings by lazy { host.getSharedPreferences("music-picker", Context.MODE_PRIVATE) }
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
    private var localRemote: SpotifyLocalRemote? = null
    private var localAction: String? = null
    private var localRun = 0L
    private var localWriteIssued = false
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
            queued.isEmpty() && readSettings.contains("access")) load()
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

    fun start() {
        if (foreground || closed) return
        foreground = true
        LiveSessionUpdates.subscribe(liveListener)
        if (!initialLoadAttempted && readSettings.contains("access")) {
            initialLoadAttempted = true
            load()
        }
        if (isExpired() && !busy) {
            if (!selectionTouched && queued.isEmpty() && readSettings.contains("access")) load()
            else status.setText(R.string.music_queue_changed)
        }
        render()
        if (list != null && mode == "session_flow" && LiveSessionUpdates.currentRevision() != loadedRevision) {
            liveListener()
        }
    }

    fun stop() {
        foreground = false
        LiveSessionUpdates.unsubscribe(liveListener)
        liveHandler.removeCallbacksAndMessages(null)
        tuneSheet?.dismiss()
        rowBindings.values.forEach { it.swipe.swipeEnabled = false }
        // Spotify may show its consent activity during an explicit connect; do
        // not interrupt that bounded authorization attempt. A queue operation
        // is never allowed to continue after leaving the picker.
        if (localAction != "connect") {
            if (localAction == "queue") {
                localRun++
                localAction = null
                busy = false
                list = list?.copy(deviceId = null, queueState = "unavailable")
                status.setText(if (localWriteIssued) R.string.music_local_unknown else R.string.music_local_not_sent)
                render()
            }
            localRemote?.disconnect()
        }
    }

    fun bind() {
        rows = root.findViewById(R.id.music_rows)
        device = root.findViewById(R.id.music_device)
        status = root.findViewById(R.id.music_status)
        queue = root.findViewById(R.id.music_queue_selected)
        refresh = root.findViewById(R.id.music_refresh)
        tune = root.findViewById(R.id.music_tune)
        mode = settings.getString("mode", "adaptive")?.takeIf { it in modes } ?: "adaptive"
        includeRecent = settings.getBoolean("include-recent", false)
        refresh.setOnClickListener { load() }
        tune.setOnClickListener {
            tuneSheet?.dismiss()
            tuneSheet = PickerSheet(host, R.string.music_tune, getString(modeLabels[modes.indexOf(mode)]), bottom = true).apply {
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
                if (BuildConfig.SPOTIFY_CLIENT_ID.isNotBlank()) {
                    group(R.string.music_local_group)
                    row(R.string.music_local_connect, R.string.music_local_connect_hint) { connectLocal() }
                    if (localRemote?.connected == true) {
                        row(R.string.music_local_queue_test, R.string.music_local_queue_hint) { confirmLocalQueue() }
                        row(R.string.music_local_disconnect, null) {
                            localRemote?.disconnect()
                            status.setText(R.string.music_local_disconnected)
                        }
                    }
                }
                show()
            }
        }
        queue.setOnClickListener {
            if (isExpired()) { status.setText(R.string.music_queue_changed); render() }
            else if (list?.queueState == "no_device") openSpotify()
            else queueTracks(list?.tracks.orEmpty().filter { it.uri in selected && it.uri !in queued })
        }
        render()
        if (!readSettings.contains("access")) status.setText(R.string.music_connect_hint)
    }

    private fun openSpotify() {
        val intent = host.packageManager.getLaunchIntentForPackage("com.spotify.music")
        if (intent == null) {
            status.setText(R.string.music_spotify_missing)
            return
        }
        returningFromSpotify = true
        selectionTouched = true
        liveHandler.removeCallbacks(refreshLive)
        runCatching { host.startActivity(intent) }.onFailure {
            returningFromSpotify = false
            status.setText(R.string.music_spotify_missing)
        }
    }

    fun resume() {
        if (!foreground || closed) return
        if (isExpired()) {
            returningFromSpotify = false
            if (!busy) { status.setText(R.string.music_queue_changed); render() }
            return
        }
        if (returningFromSpotify || list?.queueState == "no_device") {
            returningFromSpotify = false
            list?.let { load(checkBatch = it.id) }
        }
    }

    private fun isExpired() = list?.let { it.expiresAt <= System.currentTimeMillis() } == true

    private fun renderQueue() {
        val current = list
        val count = selected.count { it !in queued }
        val noDevice = current?.queueState == "no_device"
        queue.text = if (noDevice) getString(R.string.music_open_spotify) else getString(R.string.music_queue_count, count)
        queue.isEnabled = !busy && !isExpired() && (noDevice || (current?.deviceId != null && count > 0))
        queue.alpha = if (queue.isEnabled) 1f else 0.42f
    }

    private fun render() {
        val current = list
        val usable = !busy && !isExpired() && current?.deviceId != null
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
        tune.text = getString(R.string.music_mode_button, getString(modeLabels[modes.indexOf(mode)]))
        val tracks = current?.tracks.orEmpty()
        val wanted = tracks.mapTo(mutableSetOf()) { it.uri }
        rowBindings.keys.filter { it !in wanted }.forEach { uri ->
            rowBindings.remove(uri)?.let { rows.removeView(it.swipe) }
        }
        tracks.forEachIndexed { index, track ->
            val binding = rowBindings.getOrPut(track.uri) { createRow(track.uri) }
            val swipe = binding.swipe
            if (rows.indexOfChild(swipe) != index) {
                if (swipe.parent === rows) rows.removeView(swipe)
                rows.addView(swipe, index)
            }
            binding.bind(track, index, usable)
        }
    }

    private val rowBindings = mutableMapOf<String, TrackRow>()

    private fun createRow(uri: String): TrackRow {
        val card = host.layoutInflater.inflate(R.layout.music_track_actions, rows, false)
        val params = card.layoutParams
        val swipe = MusicSwipeCard(host, card) { queueCurrent(uri) }.apply { layoutParams = params }
        artwork.bind(card.findViewById(R.id.music_art), uri)
        return TrackRow(uri, card, swipe)
    }

    private fun queueCurrent(uri: String) {
        if (!foreground || busy || uri in queued) return
        val track = list?.tracks?.firstOrNull { it.uri == uri } ?: return
        queueTracks(listOf(track))
    }

    private inner class TrackRow(val uri: String, val card: View, val swipe: MusicSwipeCard) {
        private val rank = card.findViewById<TextView>(R.id.music_track_rank)
        private val title = card.findViewById<TextView>(R.id.music_track_title)
        private val artist = card.findViewById<TextView>(R.id.music_track_artist)
        private val reason = card.findViewById<TextView>(R.id.music_track_reason)
        private val checkbox = card.findViewById<CheckBox>(R.id.music_select)
        private val button = card.findViewById<Button>(R.id.music_queue_one)
        private val selectArea = card.findViewById<View>(R.id.music_track_select_area)
        private var boundTrack: MusicTrack? = null
        private var boundRank = -1
        private var binding = false

        init {
            checkbox.setOnCheckedChangeListener { _, checked ->
                if (!binding && !busy && uri !in queued) {
                    selectionTouched = true
                    liveHandler.removeCallbacks(refreshLive)
                    if (checked) selected.add(uri) else selected.remove(uri)
                    showSelected(checked)
                    renderQueue()
                }
            }
            selectArea.setOnClickListener {
                if (checkbox.isEnabled) checkbox.isChecked = !checkbox.isChecked
            }
            button.setOnClickListener { queueCurrent(uri) }
        }

        private fun showSelected(checked: Boolean) {
            val label = getString(if (checked) R.string.music_selected else R.string.music_select)
            if (checkbox.text.toString() != label) checkbox.text = label
            card.isSelected = checked
            swipe.isSelected = checked
        }

        fun bind(track: MusicTrack, index: Int, usable: Boolean) {
            if (boundRank != index) {
                rank.text = getString(R.string.music_rank, index + 1)
                boundRank = index
            }
            if (boundTrack != track) {
                title.text = track.title
                artist.text = track.artist
                reason.text = track.reason
                checkbox.contentDescription = getString(R.string.music_select_track, track.title)
                button.contentDescription = getString(R.string.music_queue_track, track.title)
                boundTrack = track
            }
            val done = uri in queued
            val selectable = !busy && !done
            val canQueue = usable && !done
            if (swipe.swipeEnabled != canQueue) swipe.swipeEnabled = canQueue
            checkbox.isEnabled = selectable
            selectArea.isEnabled = selectable
            binding = true
            val checked = uri in selected && !done
            checkbox.isChecked = checked
            showSelected(checked)
            binding = false
            val label = getString(if (done) R.string.music_queued else R.string.music_queue_add)
            if (button.text.toString() != label) button.text = label
            button.isEnabled = canQueue
            button.alpha = if (canQueue || done) 1f else 0.4f
        }
    }

    private fun keyDialog(write: Boolean, proceed: (String) -> Unit) {
        val field = EditText(host).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(true); isSaveEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            hint = getString(R.string.drive_key)
        }
        val dialog = AlertDialog.Builder(host).setTitle(if (write) R.string.music_enable_queue else R.string.music_connect)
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

    private fun load(setup: String? = null, checkBatch: String? = null) {
        if (busy || closed) return
        val access = setup ?: readSettings.getString("access", null)
        if (access == null) { keyDialog(false) { load(it) }; return }
        initialLoadAttempted = true
        val previousList = list
        val previousSelection = selected.toSet()
        val previousQueued = queued.toSet()
        busy = true
        if (checkBatch == null) {
            lastLoadAt = SystemClock.elapsedRealtime(); liveDirty = false; selectionTouched = false
            loadedRevision = LiveSessionUpdates.currentRevision()
            // Keep existing content visible but disabled while a new batch loads.
        }
        status.setText(R.string.music_loading); render()
        val args = JSONObject().put("mode", mode).put("limit", 8).put("includeRecent", includeRecent)
        checkBatch?.let { args.put("checkBatchId", it) }
        val captureLocal = checkBatch == null && mode == "session_flow"
        requests.execute {
            if (captureLocal) LiveSessionSnapshot.active()?.let { args.put("localSession", it) }
            val result = runCatching { parseMusicList(post(false, access, args)) }
            host.runOnUiThread {
                if (closed || host.isFinishing) return@runOnUiThread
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
                    // Even a failed refresh may have rotated the hosted batch. Keep
                    // its display, but require a new verified batch before queueing.
                    list = previousList?.copy(deviceId = null, queueState = "unavailable")
                    status.setText(if (it is SecurityException) R.string.drive_access_error else R.string.music_load_failed)
                }
                render()
                if (liveDirty) scheduleLiveRefresh()
            }
        }
    }

    private fun connectLocal() {
        if (!foreground || busy || closed) return
        val remote = localRemote ?: SpotifyLocalRemote(host).also { localRemote = it }
        localAction = "connect"
        busy = true
        val run = ++localRun
        status.setText(R.string.music_local_connecting)
        render()
        remote.connect { ok ->
            if (closed || run != localRun) return@connect
            busy = false
            localAction = null
            if (!foreground) {
                remote.disconnect()
                status.setText(R.string.music_local_return)
            } else {
                status.setText(if (ok) R.string.music_local_connected else R.string.music_local_failed)
            }
            render()
        }
    }

    private fun confirmLocalQueue() {
        if (!foreground || busy || localRemote?.connected != true) return
        val current = list ?: return
        val track = current.tracks.firstOrNull { it.uri in selected && it.uri !in queued }
        if (track == null || current.deviceId == null || current.queueState != "ready" || isExpired()) {
            status.setText(R.string.music_local_select)
            return
        }
        selectionTouched = true
        liveHandler.removeCallbacks(refreshLive)
        AlertDialog.Builder(host)
            .setTitle(R.string.music_local_queue_test)
            .setMessage(getString(R.string.music_local_confirm, track.title, current.deviceName ?: "Spotify"))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.music_queue) { _, _ -> testLocalQueue(current, track) }
            .show()
    }

    private fun testLocalQueue(original: MusicList, track: MusicTrack) {
        val remote = localRemote ?: return
        val access = readSettings.getString("access", null) ?: return
        if (!foreground || busy || closed || !remote.connected || list?.id != original.id || isExpired()) return
        busy = true
        localAction = "queue"
        localWriteIssued = false
        val run = ++localRun
        liveHandler.removeCallbacks(refreshLive)
        status.setText(R.string.music_local_checking)
        render()
        val args = JSONObject().put("mode", mode).put("limit", 8).put("includeRecent", includeRecent)
            .put("checkBatchId", original.id)
        requests.execute {
            val checked = runCatching { parseMusicList(post(false, access, args)) }.getOrNull()
            host.runOnUiThread {
                if (closed || !foreground || localRun != run) return@runOnUiThread
                if (checked == null || !validLocalQueueRecheck(original, checked, track.uri, System.currentTimeMillis())) {
                    busy = false
                    localAction = null
                    // A stale or changed batch cannot authorize any append.
                    list = original.copy(deviceId = null, queueState = "unavailable")
                    status.setText(R.string.music_local_not_sent)
                    render()
                    return@runOnUiThread
                }
                list = checked
                val available = checked.tracks.mapTo(mutableSetOf()) { it.uri }
                selected.retainAll(available)
                remote.queueOne(track.uri, canIssue = { !closed && foreground && localRun == run && !isExpired() }, onIssued = { localWriteIssued = true }) { outcome, elapsed ->
                    if (closed || localRun != run) return@queueOne
                    busy = false
                    localAction = null
                    when (outcome) {
                        LocalQueueOutcome.ADDED -> {
                            queued.add(track.uri)
                            selected.remove(track.uri)
                            status.text = getString(R.string.music_local_added, elapsed)
                        }
                        LocalQueueOutcome.NOT_SENT -> status.setText(R.string.music_local_not_sent)
                        LocalQueueOutcome.UNKNOWN -> {
                            // Never replay an ambiguous local append via the hosted path.
                            list = list?.copy(deviceId = null, queueState = "unavailable")
                            status.setText(R.string.music_local_unknown)
                        }
                    }
                    render()
                }
            }
        }
    }

    private fun queueTracks(tracks: List<MusicTrack>, setup: String? = null) {
        if (busy || tracks.isEmpty() || !foreground) return
        if (isExpired()) { status.setText(R.string.music_queue_changed); render(); return }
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
                host.runOnUiThread { if (!closed) status.text = getString(R.string.music_queueing, index + 1, tracks.size) }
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
            host.runOnUiThread {
                if (closed || host.isFinishing) return@runOnUiThread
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

    fun destroy() {
        closed = true; stop(); localRun++; localRemote?.disconnect(); tuneSheet?.dismiss(); requests.shutdownNow(); artwork.close()
    }
}

/** Legacy internal entry point uses the same component as the launcher. */
class MusicPickerActivity : Activity() {
    internal lateinit var picker: MusicPickerController
        private set
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_music_picker)
        picker = MusicPickerController(this, findViewById(android.R.id.content))
        picker.bind()
    }
    override fun onStart() { super.onStart(); picker.start() }
    override fun onResume() { super.onResume(); picker.resume() }
    override fun onStop() { picker.stop(); super.onStop() }
    override fun onDestroy() { picker.destroy(); super.onDestroy() }
}
