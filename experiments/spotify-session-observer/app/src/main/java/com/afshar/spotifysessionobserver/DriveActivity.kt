package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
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
    init { addView(media) }

    fun bind(pick: JSONObject) {
        val start = when {
            pick.isNull("startSeconds") -> context.getString(R.string.drive_unknown)
            pick.getInt("startSeconds") == 0 -> context.getString(R.string.drive_zero)
            else -> context.getString(R.string.drive_resume, pick.getInt("startSeconds"))
        }
        media.bind(context.getString(R.string.drive_minutes, pick.getInt("minutes")), pick.getString("title"),
            pick.getString("show"), listOf("description", "reason", "durationLabel")
                .joinToString("\n") { pick.getString(it) } + "\n" + start)
    }
}

class DriveActivity : Activity() {
    private val requests = Executors.newSingleThreadExecutor()
    private val settings by lazy { getSharedPreferences("drive-picker", MODE_PRIVATE) }
    private val actions = mapOf(R.id.drive_get to "drive", R.id.drive_continue to "continue",
        R.id.drive_another to "another", R.id.drive_different to "different", R.id.drive_progress to "progress",
        R.id.drive_dislike to "dislike", R.id.drive_finish to "finish")
    private lateinit var status: TextView
    private lateinit var card: PodcastRecommendationCard
    private var pick: JSONObject? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_drive)
        status = findViewById(R.id.drive_status)
        card = findViewById(R.id.drive_card)
        actions.forEach { (id, action) -> findViewById<Button>(id).setOnClickListener { load(action) } }
        findViewById<Button>(R.id.drive_open).setOnClickListener {
            val url = pick?.getString("url") ?: return@setOnClickListener
            val uri = Uri.parse(url)
            if (uri.scheme == "https") runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                .onFailure { status.setText(R.string.drive_error) }
        }
        val connected = settings.contains("access")
        field(R.id.drive_key).visibility = if (connected) View.GONE else View.VISIBLE
        controls(false)
        if (connected) load("drive") else status.setText(R.string.drive_wait)
    }

    private fun field(id: Int) = findViewById<EditText>(id)
    private fun controls(busy: Boolean) {
        actions.forEach { (id, action) -> findViewById<Button>(id).isEnabled =
            !busy && (action == "drive" || action == "continue" || pick != null) }
        findViewById<Button>(R.id.drive_open).isEnabled = !busy && pick != null
    }

    private fun load(action: String) {
        val access = settings.getString("access", null) ?: run {
            val ownerKey = field(R.id.drive_key).text.toString().trim()
            if (!ownerKey.matches(Regex("[0-9a-f]{64}"))) { status.setText(R.string.drive_wait); return }
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(ownerKey.toByteArray(Charsets.UTF_8), "HmacSHA256"))
            mac.doFinal("observer-drive-picker-v1".toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
        }
        val args = JSONObject().put("action", action).put("requestId", UUID.randomUUID().toString())
        if (action == "drive") args.put("topic", field(R.id.drive_topic).text.toString().trim())
        if (action != "drive" && action != "continue") args.put("expectedPick", pick?.getString("pickId"))
        val budget = field(R.id.drive_budget).text.toString()
        val position = field(R.id.drive_seconds).text.toString()
        if (budget.isNotEmpty() && budget.toIntOrNull() !in 1..1440 ||
            action == "progress" && position.isNotEmpty() && position.toIntOrNull() !in 0..86400) {
            status.setText(R.string.drive_invalid); return
        }
        if (budget.isNotEmpty()) args.put("budgetMinutes", budget.toInt())
        if (action == "progress" && position.isNotEmpty()) args.put("positionSeconds", position.toInt())
        status.setText(R.string.drive_loading)
        controls(true)
        requests.execute {
            val result = runCatching { fetch(access, args) }
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                pick = result.getOrNull()?.optJSONObject("pick")
                val current = pick
                card.visibility = if (current != null) View.VISIBLE else View.GONE
                if (result.isSuccess) {
                    settings.edit().putString("access", access).apply()
                    field(R.id.drive_key).text.clear()
                    field(R.id.drive_key).visibility = View.GONE
                } else if (result.exceptionOrNull() is SecurityException) {
                    settings.edit().remove("access").apply()
                    field(R.id.drive_key).visibility = View.VISIBLE
                }
                if (current != null) { card.bind(current); status.text = ""; field(R.id.drive_seconds).text.clear() }
                else status.setText(if (result.isFailure) R.string.drive_error else R.string.drive_empty)
                controls(false)
            }
        }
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

    override fun onDestroy() { requests.shutdownNow(); super.onDestroy() }
}
