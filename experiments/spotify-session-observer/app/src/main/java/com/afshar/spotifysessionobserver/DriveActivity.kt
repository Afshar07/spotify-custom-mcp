package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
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
import android.widget.ProgressBar
import android.widget.TextView
import org.json.JSONObject
import java.net.URL
import java.time.LocalDate
import java.time.YearMonth
import java.time.format.DateTimeFormatter
import java.util.Locale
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
    private val timeline = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        visibility = GONE
    }
    private val progressLabel = TextView(context).apply {
        textSize = 14f
        setTextColor(context.getColor(R.color.observer_text))
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private val progressMeter = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
        isIndeterminate = false
        progressDrawable = context.getDrawable(R.drawable.observer_update_progress)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    private val actions = View.inflate(context, R.layout.drive_episode_actions, null)
    val save: Button = actions.findViewById(R.id.drive_save_episode)
    val download: Button = actions.findViewById(R.id.drive_download)
    init {
        addView(media)
        media.art.setImageResource(R.drawable.ic_observer_podcast)
        val iconSize = (60 * resources.displayMetrics.density).toInt()
        media.art.layoutParams = media.art.layoutParams.apply {
            width = iconSize
            height = iconSize
        }
        timeline.addView(progressLabel, row(0))
        timeline.addView(progressMeter, row(7).apply {
            height = (5 * resources.displayMetrics.density).toInt().coerceAtLeast(1)
        })
        media.addView(timeline, row(14))
        media.addView(summary, row(12))
        media.addView(reason, row(10))
        media.addView(actions, row(12))
    }

    private fun row(top: Int) = LinearLayout.LayoutParams(-1, -2).apply {
        topMargin = (top * resources.displayMetrics.density).toInt()
    }

    internal fun bind(pick: JSONObject, artwork: HistoryArtwork) {
        val progress = spotifyDriveProgress(pick)
        val start = when {
            progress != null -> context.getString(R.string.drive_continue_listening)
            pick.isNull("startSeconds") -> context.getString(R.string.drive_unknown)
            pick.getInt("startSeconds") == 0 -> context.getString(R.string.drive_zero)
            else -> context.getString(R.string.drive_resume_clock, formatPodcastPosition(pick.getInt("startSeconds")))
        }
        val duration = context.getString(R.string.drive_minutes, pick.optInt("minutes"))
        val timing = listOfNotNull(
            pick.optString("durationLabel").takeIf { progress == null && it.isNotBlank() && it != duration },
            start,
        ).joinToString(" · ")
        val date = formatDriveReleaseDate(pick.optString("releaseDate"), resources.configuration.locales[0])
        val metadata = listOfNotNull(duration, date).joinToString(" · ")
        media.bind(metadata, pick.optString("title"), pick.optString("show"), timing)
        timeline.visibility = if (progress != null) VISIBLE else GONE
        if (progress != null) {
            progressMeter.max = progress.total
            progressMeter.progress = progress.position
            progressLabel.text = context.getString(
                R.string.drive_spotify_timeline,
                formatPodcastPosition(progress.position),
                formatPodcastPosition(progress.total),
                formatPodcastPosition(progress.total - progress.position),
            )
        } else {
            progressMeter.progress = 0
            progressLabel.text = ""
        }
        summary.text = pick.optString("description")
        summary.visibility = if (summary.text.isBlank()) GONE else VISIBLE
        val why = pick.optString("reason")
        reason.text = if (why.isBlank()) "" else context.getString(R.string.drive_reason, why)
        reason.visibility = if (why.isBlank()) GONE else VISIBLE
        artwork.bindDrive(media.art, pick.optString("url"), pick.optString("artworkUrl"), pick.optString("showArtworkUrl"),
            pick.optString("spotifyEpisodeId"), pick.optString("spotifyShowId"))
    }
}

// The bundled catalog keeps Spotify handoffs available on older Worker deployments.
private val publisherSpotifyEpisodes = mapOf(
    "https://changelog.com/podcast/201" to "0UZ6mJUgl2qZkKWvfpatdY",
    "https://podcasts.apple.com/us/podcast/id1522543116?i=1000803057279" to "5ZDCb7ebKi1uEc762Ai2l5",
    "https://changelog.com/gotime/1" to "3bUgYexIFQhm0Rfh9IcLzu",
    "https://changelog.com/news/100" to "4iCnNdtU6eCWMbnQFzhSLT",
)
internal fun spotifyEpisodeId(pick: JSONObject): String? =
    pick.optString("spotifyEpisodeId").takeIf { Regex("[A-Za-z0-9]{22}").matches(it) }
        ?: publisherSpotifyEpisodes[pick.optString("url")]

internal fun formatDriveReleaseDate(value: String, locale: Locale): String? = runCatching {
    when {
        value.matches(Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}")) ->
            LocalDate.parse(value).format(DateTimeFormatter.ofPattern("MMM d, yyyy", locale))
        value.matches(Regex("[0-9]{4}-[0-9]{2}")) ->
            YearMonth.parse(value).format(DateTimeFormatter.ofPattern("MMM yyyy", locale))
        value.matches(Regex("[0-9]{4}")) -> value
        else -> null
    }
}.getOrNull()

internal data class SpotifyDriveProgress(val position: Int, val total: Int)

internal fun spotifyDriveProgress(pick: JSONObject): SpotifyDriveProgress? {
    val progress = pick.optJSONObject("spotifyProgress") ?: return null
    val position = progress.optInt("positionSeconds", -1)
    val total = progress.optInt("totalSeconds", -1)
    return if (total in 1..86400 && position in 1..total) SpotifyDriveProgress(position, total) else null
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
    private var releaseRange = DriveReleaseRange.ANY
    private var busy = false
    private var saveBusy = false
    private var directSaveAvailable = false
    private val confirmedSaves = mutableSetOf<String>()
    private var actionsDialog: PickerSheet? = null
    private var pendingRequest: Pair<String, String>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_drive)
        releaseRange = DriveReleaseRange.fromApi(settings.getString("release-range", null))
        status = findViewById(R.id.drive_status)
        card = findViewById(R.id.drive_card)
        findViewById<Button>(R.id.drive_get).setOnClickListener {
            if (settings.contains("access")) load("drive") else showSetup()
        }
        findViewById<Button>(R.id.drive_preferences).setOnClickListener { showPreferences() }
        findViewById<Button>(R.id.drive_another).setOnClickListener { load("another") }
        findViewById<Button>(R.id.drive_more).setOnClickListener { showActions() }
        findViewById<Button>(R.id.drive_open).setOnClickListener { openEpisode() }
        card.save.setOnClickListener { chooseSave() }
        card.download.setOnClickListener { spotifyHandoff(download = true) }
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
            .forEach { findViewById<Button>(it).isEnabled = !busy && !saveBusy }
        if (current != null) {
            card.bind(current, artwork)
            val episode = spotifyEpisodeId(current)
            val saved = episode in confirmedSaves
            card.save.visibility = if (episode != null) View.VISIBLE else View.GONE
            card.download.visibility = card.save.visibility
            card.save.isEnabled = !busy && !saveBusy && !saved
            card.download.isEnabled = !busy
            card.save.setText(when {
                saved -> R.string.drive_episode_saved
                saveBusy -> R.string.drive_episode_saving
                else -> R.string.drive_episode_save
            })
            findViewById<Button>(R.id.drive_open).setText(
                when {
                    episode == null -> R.string.drive_open_publisher
                    spotifyDriveProgress(current) != null -> R.string.drive_continue_spotify
                    else -> R.string.drive_open_spotify
                }
            )
        }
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
                    val access = scopedAccess(value, "observer-drive-picker-v1")
                    key.text.clear()
                    dialog.dismiss()
                    load("drive", setupAccess = access)
                }
            }
        }
        dialog.show()
    }

    private fun showPreferences() {
        actionsDialog?.dismiss()
        val sheet = PickerSheet(this, R.string.drive_preferences, getString(R.string.drive_tune_intro), bottom = true)
        val tune = TuneDriveForm(this, topic, budget, releaseRange)
        sheet.form(tune.view) {
            val selection = tune.selection() ?: return@form
            topic = selection.topic
            budget = selection.minutes
            if (releaseRange != selection.releaseRange) {
                releaseRange = selection.releaseRange
                settings.edit().putString("release-range", releaseRange.apiValue).apply()
                pick = null
            }
            sheet.dismiss()
            load("drive")
        }
        actionsDialog = sheet
        sheet.show()
    }

    private fun openSpotify(id: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("spotify:episode:$id"))
                .setPackage("com.spotify.music"))
        } catch (_: ActivityNotFoundException) {
            openHttps("https://open.spotify.com/episode/$id")
        } catch (_: SecurityException) {
            openHttps("https://open.spotify.com/episode/$id")
        }
    }

    private fun openHttps(url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme != "https") return
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            .onFailure { showStatus(R.string.drive_open_failed) }
    }

    private fun openEpisode() {
        val current = pick ?: return
        val id = spotifyEpisodeId(current)
        if (id != null) openSpotify(id) else openHttps(current.optString("url"))
    }

    private fun spotifyHandoff(download: Boolean) {
        val id = pick?.let(::spotifyEpisodeId) ?: return
        PickerSheet(this, if (download) R.string.drive_download else R.string.drive_episode_save,
            getString(if (download) R.string.drive_download_help else R.string.drive_save_manual)).apply {
            row(R.string.drive_open_spotify, null) { openSpotify(id) }
            show()
        }
    }

    private fun chooseSave() {
        val current = pick ?: return
        if (!directSaveAvailable) {
            spotifyHandoff(download = false)
            return
        }
        val access = settings.getString("save-access", null)
        if (access != null) {
            saveEpisode(current, access)
            return
        }
        PickerSheet(this, R.string.drive_episode_save, getString(R.string.drive_save_choice)).apply {
            row(R.string.drive_open_spotify, R.string.drive_save_manual) {
                spotifyEpisodeId(current)?.let(::openSpotify)
            }
            row(R.string.drive_enable_direct_save, R.string.drive_enable_direct_save_hint) { enableSave(current) }
            show()
        }
    }

    private fun enableSave(current: JSONObject) {
        val key = input(R.string.drive_key, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val dialog = AlertDialog.Builder(this).setTitle(R.string.drive_enable_direct_save)
            .setMessage(R.string.drive_enable_direct_save_hint).setView(form(key))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.drive_episode_save, null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val value = key.text.toString().trim()
                if (!value.matches(Regex("[0-9a-f]{64}"))) key.error = getString(R.string.drive_key_invalid)
                else {
                    val access = scopedAccess(value, "observer-drive-save-v1")
                    key.text.clear()
                    dialog.dismiss()
                    saveEpisode(current, access)
                }
            }
        }
        dialog.show()
    }

    private fun saveEpisode(current: JSONObject, access: String) {
        val id = spotifyEpisodeId(current) ?: return
        val expected = current.optString("pickId").takeIf(String::isNotBlank) ?: return
        if (saveBusy || busy || id in confirmedSaves) return
        saveBusy = true
        render()
        requests.execute {
            val result = runCatching { fetch(access, JSONObject().put("expectedPick", expected), saving = true) }
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                saveBusy = false
                if (result.getOrNull()?.optBoolean("saved") == true) {
                    settings.edit().putString("save-access", access).apply()
                    confirmedSaves += id
                    showStatus(R.string.drive_episode_saved)
                } else {
                    if (result.exceptionOrNull() is SecurityException) settings.edit().remove("save-access").apply()
                    showStatus(R.string.drive_save_failed)
                    if (pick?.let(::spotifyEpisodeId) == id) spotifyHandoff(download = false)
                }
                render()
            }
        }
    }

    private fun showActions() {
        val current = pick ?: return
        actionsDialog?.dismiss()
        actionsDialog = PickerSheet(this, R.string.drive_more, current.optString("title")).apply {
            group(R.string.drive_options_listening)
            row(R.string.drive_progress, R.string.drive_option_position) { showProgress() }
            row(R.string.drive_continue, null) { load("continue") }
            spotifyEpisodeId(current)?.let { id ->
                row(R.string.drive_finish, R.string.drive_finish_hint) { openSpotify(id) }
            }
            group(R.string.drive_options_recommendations)
            row(R.string.drive_preferences, R.string.drive_option_preferences) { showPreferences() }
            row(R.string.drive_different, null) { load("different") }
            row(R.string.drive_dislike, R.string.drive_option_dislike, warning = true) { load("dislike") }
            show()
        }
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
        if (busy || saveBusy) return
        val access = setupAccess ?: settings.getString("access", null) ?: return
        val args = JSONObject().put("action", action)
        if (action == "drive") args.put("topic", topic).put("releaseRange", releaseRange.apiValue)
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
                    val body = result.getOrThrow()
                    showPick(body.optJSONObject("pick"), body.optBoolean("saveAvailable"))
                    if (pick == null && releaseRange != DriveReleaseRange.ANY && action != "continue") {
                        status.visibility = View.VISIBLE
                        status.text = getString(R.string.drive_range_empty, getString(releaseRange.label))
                    } else showStatus(if (pick == null) R.string.drive_empty else null)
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

    internal fun showPick(value: JSONObject?, saveAvailable: Boolean = false) {
        pick = value
        directSaveAvailable = saveAvailable
        render()
    }

    private fun scopedAccess(key: String, scope: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(scope.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    private fun fetch(access: String, args: JSONObject, saving: Boolean = false): JSONObject {
        val path = if (saving) "/observer/drive/saved" else "/observer/drive"
        val conn = URL("https://spotify-curator-mcp.mr-afshar.workers.dev$path")
            .openConnection() as HttpsURLConnection
        try {
            conn.connectTimeout = 8000
            conn.readTimeout = if (saving) 8000 else 15000
            conn.instanceFollowRedirects = false
            conn.requestMethod = if (saving) "PUT" else "POST"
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
        actionsDialog?.dismiss()
        requests.shutdownNow()
        artwork.close()
        super.onDestroy()
    }
}
