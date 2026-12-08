package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import java.util.concurrent.Executors

class InsightsActivity : Activity() {
    private val state by lazy { BackupState(this) }
    private val repository by lazy { InsightsRepository(state) }
    private val requests = Executors.newSingleThreadExecutor()
    private lateinit var status: TextView
    private lateinit var action: Button
    private lateinit var archive: TextView
    private lateinit var stateCard: View
    private lateinit var stateTitle: TextView
    private lateinit var stateIcon: ImageView
    private lateinit var skeleton: View
    private lateinit var content: LinearLayout
    private var identity: BackupIdentity? = null
    private val configured get() = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
    @Volatile private var revision = 0
    private val accountListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == null || key == "user" || key == "generation") {
            if (identity != BackupIdentity.read(state)) reset()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_insights)
        status = findViewById(R.id.insights_status)
        action = findViewById(R.id.insights_action)
        archive = findViewById(R.id.insights_archive)
        stateCard = findViewById(R.id.insights_state)
        stateTitle = findViewById(R.id.insights_state_title)
        stateIcon = findViewById(R.id.insights_state_icon)
        skeleton = findViewById(R.id.insights_loading_skeleton)
        findViewById<TextView>(R.id.insights_title).typeface =
            if (android.os.Build.VERSION.SDK_INT >= 28) {
                Typeface.create(resources.getFont(R.font.insights_figtree), 900, false)
            } else Typeface.create(resources.getFont(R.font.insights_figtree), Typeface.BOLD)
        content = findViewById(R.id.insights_content)
        findViewById<View>(R.id.insights_back).setOnClickListener { finish() }
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val root = findViewById<View>(R.id.insights_root)
        val base = root.paddingLeft to root.paddingRight
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(base.first + b.left, b.top, base.second + b.right, b.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    override fun onStart() {
        super.onStart()
        state.prefs.registerOnSharedPreferenceChangeListener(accountListener)
    }

    override fun onStop() {
        state.prefs.unregisterOnSharedPreferenceChangeListener(accountListener)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (revision == 0 || identity != BackupIdentity.read(state)) reset()
    }

    override fun onDestroy() {
        revision++
        requests.shutdownNow()
        super.onDestroy()
    }

    @Deprecated("Uses native back handling on older Android versions.")
    override fun onBackPressed() { finish() }

    private fun reset() {
        val token = ++revision
        content.removeAllViews()
        archive.text = null
        archive.isVisible = false
        identity = BackupIdentity.read(state)
        val account = identity
        when {
            !configured -> showState(InsightsScreenState.NOT_CONFIGURED)
            account == null -> signIn()
            else -> load(account, token)
        }
    }

    private fun load(account: BackupIdentity, token: Int) {
        showState(InsightsScreenState.LOADING)
        requests.execute {
            fun active() = revision == token && !Thread.currentThread().isInterrupted
            if (!active()) return@execute
            val result = runCatching {
                repository.overview(account, ::active) to repository.favorites(account, ::active)
            }
            runOnUiThread {
                if (revision != token || isFinishing || isDestroyed) return@runOnUiThread
                if (!account.matches(state)) { reset(); return@runOnUiThread }
                val pair = result.getOrNull()
                if (pair != null) {
                    render(pair.first, pair.second)
                    return@runOnUiThread
                }
                val failure = result.exceptionOrNull()
                when {
                    failure is SyncFailure && failure.action == SyncFailure.Action.SIGN_IN -> signIn()
                    failure is InsightsAccessExpired || failure is HistoryAccessExpired -> signIn()
                    failure is InsightsAccessDenied || failure is HistoryAccessDenied ->
                        showState(InsightsScreenState.NOT_ENABLED, R.string.insights_back_to_observer) { finish() }
                    failure is InsightsNotReady -> showState(InsightsScreenState.NOT_READY)
                    else -> showState(InsightsScreenState.ERROR, R.string.insights_retry) { reset() }
                }
            }
        }
    }

    private fun signIn() = showState(InsightsScreenState.SIGNED_OUT, R.string.backup_sign_in) {
        showBackupSettings(this, true)
    }

    private fun showState(state: InsightsScreenState, label: Int? = null, click: (() -> Unit)? = null) {
        stateCard.isVisible = true
        stateCard.background = if (state == InsightsScreenState.LOADING) null else getDrawable(R.drawable.observer_surface)
        skeleton.isVisible = state == InsightsScreenState.LOADING
        stateIcon.isVisible = state.icon != null
        state.icon?.let(stateIcon::setImageResource)
        stateTitle.isVisible = state.title != null
        state.title?.let(stateTitle::setText)
        status.setText(state.message)
        action.isVisible = label != null
        label?.let(action::setText)
        action.setOnClickListener(if (click == null) null else View.OnClickListener { click() })
    }

    private fun render(overview: InsightsOverview, favorites: InsightsFavorites) {
        content.removeAllViews()
        content.addView(section(getString(R.string.insights_known_title), overview))
        content.addView(years(overview))
        content.addView(favoritesSection(favorites))
        stateCard.isVisible = false
        skeleton.isVisible = false
        archive.isVisible = true
        archive.text = overview.archiveCutoff?.let { getString(R.string.insights_archive_through, date(it)) }
            ?: getString(R.string.insights_archive_through, getString(R.string.insights_unknown_date))
        action.isVisible = false
    }

    private fun section(heading: String, overview: InsightsOverview): View {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.observer_surface)
            setPadding(dp(18), dp(18), dp(18), dp(18))
            layoutParams = marginBottom(12)
        }
        card.addView(text(heading, 13f, R.color.observer_muted, medium = true))
        card.addView(text(shareLine(overview.cohorts["previous"], overview.musicHours),
            23f, R.color.observer_text, medium = true).apply { setPadding(0, dp(6), 0, dp(6)) })
        card.addView(text(shareLine(overview.cohorts["first"], overview.musicHours),
            14f, R.color.observer_muted))
        card.addView(bar(overview.cohorts["previous"]?.durationPct ?: 0.0,
            overview.cohorts["first"]?.durationPct ?: 0.0))
        card.addView(text(getString(R.string.insights_library_footer, overview.tracks,
            overview.musicRecords, hours(overview.musicHours)), 12f, R.color.observer_muted).apply {
            setPadding(0, dp(8), 0, 0)
        })
        return card
    }

    private fun years(overview: InsightsOverview): View {
        if (overview.years.isEmpty()) return View(this)
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.observer_surface)
            setPadding(dp(18), dp(18), dp(18), dp(18))
            layoutParams = marginBottom(12)
        }
        card.addView(text(getString(R.string.insights_years_title), 13f, R.color.observer_muted, medium = true))
        for (year in overview.years) {
            card.addView(text(getString(R.string.insights_year_row, year.year, pct(year.firstDurationPct)),
                14f, R.color.observer_text).apply { setPadding(0, dp(4), 0, 0) })
        }
        return card
    }

    private fun favoritesSection(favorites: InsightsFavorites): View {
        val section = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        section.addView(text(getString(R.string.insights_favorites_title), 20f,
            R.color.observer_text, medium = true))
        section.addView(text(getString(R.string.insights_favorites_description), 12f,
            R.color.observer_muted).apply { setPadding(0, dp(2), 0, dp(8)) })
        if (favorites.tracks.isEmpty()) {
            section.addView(text(getString(R.string.insights_favorites_empty), 14f, R.color.observer_muted))
            return section
        }
        for (track in favorites.tracks) section.addView(trackRow(track))
        return section
    }

    private fun trackRow(track: InsightTrack): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.observer_surface)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = marginBottom(6)
            isClickable = true
            isFocusable = true
            contentDescription = getString(R.string.insights_track_accessibility,
                track.title ?: getString(R.string.insights_untitled), track.artist ?: "")
        }
        row.addView(text(track.title?.takeIf { it.isNotBlank() } ?: getString(R.string.insights_untitled),
            16f, R.color.observer_text, medium = true))
        row.addView(text(track.artist?.takeIf { it.isNotBlank() } ?: "", 13f, R.color.observer_muted))
        row.addView(text(getString(R.string.insights_track_meta,
            resources.getQuantityString(R.plurals.insights_days, track.sustainedDays, track.sustainedDays),
            track.sustainedMinutes, date(track.lastRecordAt)), 12f, R.color.observer_muted))
        row.setOnClickListener {
            val url = spotifyItemUrl(track.uri)
            if (url == null) {
                Toast.makeText(this, R.string.insights_link_unavailable, Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            catch (_: ActivityNotFoundException) {
                Toast.makeText(this, R.string.insights_link_unavailable, Toast.LENGTH_SHORT).show()
            }
        }
        return row
    }

    private fun bar(previousPct: Double, firstPct: Double): View {
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(12), 0, dp(4))
            contentDescription = getString(R.string.insights_bar_accessibility,
                pct(previousPct), pct(firstPct))
        }
        fun segment(weight: Double, color: Int) = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, dp(10), weight.toFloat().coerceAtLeast(0.001f))
                .apply { marginEnd = dp(2) }
            setBackgroundColor(getColor(color))
        }
        bar.addView(segment(previousPct, R.color.observer_accent))
        bar.addView(segment(firstPct, R.color.observer_muted))
        return bar
    }

    private fun text(value: String, size: Float, color: Int, medium: Boolean = false) = TextView(this).apply {
        text = value
        textSize = size
        setTextColor(getColor(color))
        if (medium) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    }

    private fun shareLine(share: InsightShare?, totalHours: Double): String {
        if (share == null) return getString(R.string.insights_share_missing)
        val hours = share.minutes / 60.0
        return getString(R.string.insights_share, pct(share.durationPct), hours(hours),
            hours(totalHours.takeIf { it > 0 } ?: hours))
    }

    private fun hours(value: Double): String = String.format(Locale.getDefault(), "%.1f h", value)
    private fun pct(value: Double): String = String.format(Locale.getDefault(), "%.1f", value)
    private fun date(value: String): String = runCatching {
        DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)
            .withZone(ZoneId.systemDefault()).format(Instant.parse(value))
    }.getOrDefault(value)
    private fun dp(value: Int) = (value * resources.displayMetrics.density + 0.5f).toInt()
    private fun marginBottom(value: Int) = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
    ).apply { bottomMargin = dp(value) }
}

internal enum class InsightsScreenState(val title: Int?, val message: Int, val icon: Int?) {
    LOADING(null, R.string.insights_loading, null),
    NOT_CONFIGURED(R.string.insights_not_configured_title, R.string.insights_not_configured, R.drawable.ic_insights_cloud),
    SIGNED_OUT(R.string.insights_sign_in_title, R.string.insights_sign_in, R.drawable.ic_insights_lock),
    NOT_ENABLED(R.string.insights_not_enabled_title, R.string.insights_not_enabled, R.drawable.ic_insights_shield),
    NOT_READY(R.string.insights_not_ready_title, R.string.insights_not_ready, R.drawable.ic_insights_hourglass),
    ERROR(R.string.insights_error_title, R.string.insights_error, R.drawable.ic_insights_cloud),
}
