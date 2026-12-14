package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.widget.LinearLayout
import android.util.AttributeSet
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import org.json.JSONObject
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HttpsURLConnection

class PodcastRecommendationCard(context: Context, attrs: AttributeSet?) : FrameLayout(context, attrs) {
    private val media = ObserverMediaCard(context)
    private val summary = TextView(context).apply {
        textSize = 15f
        setTextColor(context.getColor(R.color.observer_text))
        setLineSpacing(3 * resources.displayMetrics.density, 1f)
    }
    private val reason = TextView(context).apply {
        textSize = 13f
        setTextColor(context.getColor(R.color.observer_muted))
        setLineSpacing(2 * resources.displayMetrics.density, 1f)
    }
    init {
        addView(media)
        media.art.setImageResource(R.drawable.ic_observer_podcast)
        val iconSize = (60 * resources.displayMetrics.density).toInt()
        media.art.layoutParams = media.art.layoutParams.apply {
            width = iconSize
            height = iconSize
        }
        media.addView(summary, row(12))
        media.addView(reason, row(10))
    }

    private fun row(top: Int) = LinearLayout.LayoutParams(-1, -2).apply {
        topMargin = (top * resources.displayMetrics.density).toInt()
    }

    internal fun bind(pick: JSONObject, artwork: HistoryArtwork) {
        val start = when {
            pick.isNull("startSeconds") -> context.getString(R.string.drive_unknown)
            pick.getInt("startSeconds") == 0 -> context.getString(R.string.drive_zero)
            else -> context.getString(R.string.drive_resume_clock, formatPodcastPosition(pick.getInt("startSeconds")))
        }
        val duration = context.getString(R.string.drive_minutes, pick.optInt("minutes"))
        val timing = listOf(pick.optString("durationLabel"), start).filter(String::isNotBlank).joinToString(" · ")
        media.bind(duration, pick.optString("title"), pick.optString("show"), timing)
        summary.text = pick.optString("description")
        summary.visibility = if (summary.text.isBlank()) GONE else VISIBLE
        val why = pick.optString("reason")
        reason.text = if (why.isBlank()) "" else context.getString(R.string.drive_reason, why)
        reason.visibility = if (why.isBlank()) GONE else VISIBLE
        artwork.bindPublisher(media.art, pick.optString("url"))
    }
}

internal fun formatPodcastPosition(seconds: Int): String =
    "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"

internal fun parsePodcastPosition(value: String): Int? {
    val parts = value.trim().split(':')
    val mins = parts.getOrNull(0)?.toIntOrNull() ?: return null
    val secs = parts.getOrNull(1)?.toIntOrNull() ?: return null
    if (parts.size != 2 || mins !in 0..1440 || secs !in 0..59) return null
    return (mins * 60 + secs).takeIf { it <= 86400 }
}

class DriveActivity : Activity() {
    private val requests = Executors.newSingleThreadExecutor()
    private val settings by lazy { getSharedPreferences("drive-picker", MODE_PRIVATE) }
    private val artwork by lazy { HistoryArtwork(applicationContext) }
    private lateinit var status: TextView
    private lateinit var card: PodcastRecommendationCard
    private var pick: JSONObject? = null
    private var topic = ""
    private var budget: Int? = null
    private var busy = false
    private var pendingRequest: Pair<String, String>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_drive)
        status = findViewById(R.id.drive_status)
        card = findViewById(R.id.drive_card)
        findViewById<Button>(R.id.drive_get).setOnClickListener {
            if (settings.contains("access")) load("drive") else showSetup()
        }
        findViewById<Button>(R.id.drive_preferences).setOnClickListener { showPreferences() }
        findViewById<Button>(R.id.drive_another).setOnClickListener { load("another") }
        findViewById<Button>(R.id.drive_more).setOnClickListener { showActions() }
        findViewById<Button>(R.id.drive_open).setOnClickListener {
            val url = pick?.optString("url") ?: return@setOnClickListener
            val uri = Uri.parse(url)
            if (uri.scheme == "https") runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                .onFailure { showStatus(R.string.drive_open_failed) }
        }
        render()
        if (settings.contains("access")) load("drive")
    }

    private fun showStatus(resource: Int? = null) {
        status.visibility = if (resource == null) View.GONE else View.VISIBLE
        status.text = resource?.let { getString(it) }.orEmpty()
    }

    private fun render() {
        val connected = settings.contains("access")
        val current = pick
        findViewById<View>(R.id.drive_empty_card).visibility = if (current == null) View.VISIBLE else View.GONE
        findViewById<View>(R.id.drive_result).visibility = if (current != null) View.VISIBLE else View.GONE
        findViewById<View>(R.id.drive_preferences).visibility = if (connected && current == null) View.VISIBLE else View.GONE
        findViewById<TextView>(R.id.drive_state_title).setText(
            if (connected) R.string.drive_ready_title else R.string.drive_setup_title
        )
        findViewById<TextView>(R.id.drive_state_body).setText(
            if (connected) R.string.drive_ready_body else R.string.drive_setup_body
        )
        findViewById<Button>(R.id.drive_get).setText(if (connected) R.string.drive_find else R.string.drive_connect)
        listOf(R.id.drive_get, R.id.drive_preferences, R.id.drive_open, R.id.drive_another, R.id.drive_more)
            .forEach { findViewById<Button>(it).isEnabled = !busy }
        if (current != null) card.bind(current, artwork)
    }

    private fun input(label: Int, type: Int, initial: String = "") = EditText(this).apply {
        hint = getString(label)
        inputType = type
        setSingleLine(true)
        isSaveEnabled = false
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        setText(initial)
    }

    private fun form(vararg fields: EditText) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        val inset = (24 * resources.displayMetrics.density).toInt()
        setPadding(inset, 0, inset, 0)
        fields.forEach { addView(it, LinearLayout.LayoutParams(-1, -2)) }
    }

    private fun showSetup() {
        val key = input(R.string.drive_key, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val dialog = AlertDialog.Builder(this).setTitle(R.string.drive_setup_title)
            .setMessage(R.string.drive_setup_help).setView(form(key))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.drive_connect, null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val value = key.text.toString().trim()
                if (!value.matches(Regex("[0-9a-f]{64}"))) {
                    key.error = getString(R.string.drive_key_invalid)
                } else {
                    val mac = Mac.getInstance("HmacSHA256")
                    mac.init(SecretKeySpec(value.toByteArray(Charsets.UTF_8), "HmacSHA256"))
                    val access = mac.doFinal("observer-drive-picker-v1".toByteArray(Charsets.UTF_8))
                        .joinToString("") { "%02x".format(it) }
                    key.text.clear()
                    dialog.dismiss()
                    load("drive", setupAccess = access)
                }
            }
        }
        dialog.show()
    }

    private fun showPreferences() {
        val topicField = input(R.string.drive_topic, InputType.TYPE_CLASS_TEXT, topic)
        val timeField = input(R.string.drive_budget, InputType.TYPE_CLASS_NUMBER, budget?.toString().orEmpty())
        val dialog = AlertDialog.Builder(this).setTitle(R.string.drive_preferences)
            .setMessage(R.string.drive_preferences_help).setView(form(topicField, timeField))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.drive_find, null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val raw = timeField.text.toString()
                val minutes = raw.toIntOrNull()
                if (raw.isNotEmpty() && minutes !in 1..1440) {
                    timeField.error = getString(R.string.drive_budget_invalid)
                } else {
                    topic = topicField.text.toString().trim()
                    budget = minutes
                    dialog.dismiss()
                    load("drive")
                }
            }
        }
        dialog.show()
    }

    private fun showActions() {
        val actions = listOf(
            R.string.drive_preferences to { showPreferences() },
            R.string.drive_different to { load("different") },
            R.string.drive_continue to { load("continue") },
            R.string.drive_progress to { showProgress() },
            R.string.drive_finish to { load("finish") },
            R.string.drive_dislike to { load("dislike") }
        )
        AlertDialog.Builder(this).setTitle(R.string.drive_more)
            .setItems(actions.map { getString(it.first) }.toTypedArray()) { _, index -> actions[index].second() }
            .show()
    }

    private fun showProgress() {
        val position = input(R.string.drive_position, InputType.TYPE_CLASS_TEXT)
        val dialog = AlertDialog.Builder(this).setTitle(R.string.drive_progress)
            .setMessage(R.string.drive_progress_help).setView(form(position))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.drive_save_progress, null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val raw = position.text.toString()
                val seconds = parsePodcastPosition(raw)
                if (raw.isNotBlank() && seconds == null) {
                    position.error = getString(R.string.drive_position_invalid)
                } else {
                    dialog.dismiss()
                    load("progress", positionSeconds = seconds)
                }
            }
        }
        dialog.show()
    }

    private fun load(action: String, setupAccess: String? = null, positionSeconds: Int? = null) {
        if (busy) return
        val access = setupAccess ?: settings.getString("access", null) ?: return
        val args = JSONObject().put("action", action)
        if (action == "drive") args.put("topic", topic)
        if (action != "drive" && action != "continue") args.put("expectedPick", pick?.optString("pickId"))
        budget?.let { args.put("budgetMinutes", it) }
        positionSeconds?.let { args.put("positionSeconds", it) }
        val fingerprint = args.toString()
        val requestId = pendingRequest?.takeIf { it.first == fingerprint }?.second ?: UUID.randomUUID().toString()
        pendingRequest = fingerprint to requestId
        args.put("requestId", requestId)
        busy = true
        showStatus(R.string.drive_loading)
        render()
        requests.execute {
            val result = runCatching { fetch(access, args) }
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                busy = false
                if (result.isSuccess) {
                    pendingRequest = null
                    settings.edit().putString("access", access).apply()
                    showPick(result.getOrThrow().optJSONObject("pick"))
                    showStatus(if (pick == null) R.string.drive_empty else null)
                } else {
                    if (result.exceptionOrNull() is SecurityException) {
                        pendingRequest = null
                        settings.edit().remove("access").apply()
                        showPick(null)
                        showStatus(R.string.drive_access_error)
                    } else {
                        showStatus(R.string.drive_error)
                    }
                }
                render()
            }
        }
    }

    internal fun showPick(value: JSONObject?) {
        pick = value
        render()
    }

    private fun fetch(access: String, args: JSONObject): JSONObject {
        val conn = URL("https://spotify-curator-mcp.mr-afshar.workers.dev/observer/drive")
            .openConnection() as HttpsURLConnection
        try {
            conn.connectTimeout = 8000
            conn.readTimeout = 8000
            conn.instanceFollowRedirects = false
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Authorization", "Bearer " + access)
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
        requests.shutdownNow()
        artwork.close()
        super.onDestroy()
    }
}
