package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.concurrent.Executors

/**
 * A merged read-only dashboard over the recent Spotify archive and Observer
 * captures. It reuses the same account-isolation and lifecycle guards as
 * [InsightsActivity]: every request is bound to a revision token and re-checks
 * the account before touching the UI, so a sign-out or account switch discards
 * stale results and never shows another account's data.
 */
class DashboardActivity : Activity() {
    private val state by lazy { BackupState(this) }
    private val repository by lazy { InsightsRepository(state) }
    private val artwork by lazy { HistoryArtwork(applicationContext) }
    private val requests = Executors.newSingleThreadExecutor()
    private lateinit var status: TextView
    private lateinit var action: Button
    private lateinit var archive: TextView
    private lateinit var refresh: Button
    private lateinit var refreshMessage: TextView
    private lateinit var stateCard: View
    private lateinit var stateTitle: TextView
    private lateinit var stateIcon: ImageView
    private lateinit var skeleton: View
    private lateinit var content: LinearLayout
    private lateinit var range: View
    private var identity: BackupIdentity? = null
    private var days = DEFAULT_DAYS
    private val configured get() = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
    @Volatile private var revision = 0
    private val accountListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == null || key == "user" || key == "generation" || key == "paused") {
            if (identity != BackupIdentity.read(state) || signInRequired()) reset()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_dashboard)
        status = findViewById(R.id.dashboard_status)
        action = findViewById(R.id.dashboard_action)
        archive = findViewById(R.id.dashboard_archive)
        refresh = findViewById(R.id.dashboard_refresh)
        refreshMessage = findViewById(R.id.dashboard_refresh_message)
        refresh.setOnClickListener {
            val account = identity
            if (account == null || !account.matches(state) || signInRequired()) reset()
            else load(account, ++revision, keepContent = cachedFor(account) != null)
        }
        stateCard = findViewById(R.id.dashboard_state)
        stateTitle = findViewById(R.id.dashboard_state_title)
        stateIcon = findViewById(R.id.dashboard_state_icon)
        skeleton = findViewById(R.id.dashboard_loading_skeleton)
        findViewById<TextView>(R.id.dashboard_title).apply {
            typeface = resources.getFont(R.font.insights_figtree)
            fontVariationSettings = "'wght' 900"
        }
        content = findViewById(R.id.dashboard_content)
        range = findViewById(R.id.dashboard_range)
        findViewById<View>(R.id.dashboard_back).setOnClickListener { finish() }
        findViewById<View>(R.id.dashboard_archive_link).setOnClickListener {
            startActivity(Intent(this, InsightsActivity::class.java))
        }
        findViewById<View>(R.id.dashboard_history_link).setOnClickListener {
            startActivity(Intent(this, HistoryActivity::class.java))
        }
        bindRange(R.id.dashboard_range_7, 7)
        bindRange(R.id.dashboard_range_30, 30)
        bindRange(R.id.dashboard_range_90, 90)
        updateRangeSelection()
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val root = findViewById<View>(R.id.dashboard_root)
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
        if (revision == 0 || identity != BackupIdentity.read(state) || signInRequired()) reset()
    }

    override fun onDestroy() {
        revision++
        requests.shutdownNow()
        artwork.close()
        super.onDestroy()
    }

    @Deprecated("Uses native back handling on older Android versions.")
    override fun onBackPressed() { finish() }

    private fun signInRequired() = state.prefs.getString("paused", null) == SyncFailure.Action.SIGN_IN.name

    private fun bindRange(id: Int, value: Int) {
        findViewById<Button>(id).setOnClickListener { chooseRange(value) }
    }

    private fun rangeButton(value: Int): Button = findViewById(
        when (value) {
            7 -> R.id.dashboard_range_7
            90 -> R.id.dashboard_range_90
            else -> R.id.dashboard_range_30
        },
    )

    private fun updateRangeSelection() {
        listOf(7, 30, 90).forEach { value ->
            val button = rangeButton(value)
            val selected = value == days
            button.isSelected = selected
            button.setTextColor(getColor(if (selected) android.R.color.black else R.color.observer_text))
        }
    }

    private fun chooseRange(value: Int) {
        if (days == value) return
        days = value
        updateRangeSelection()
        val account = identity
        if (account != null && account.matches(state) && !signInRequired() && configured) {
            cache.invalidate(account)
            load(account, ++revision)
        }
    }

    /** The cached snapshot is only reusable when its range matches the selection and its UTC date is current. */
    private fun cachedFor(account: BackupIdentity): DashboardData? =
        cache.fresh(account)?.takeIf { it.days == days && isCurrentUtcDate(it.asOf) }

    private fun isCurrentUtcDate(iso: String): Boolean = runCatching {
        Instant.parse(iso).atZone(ZoneOffset.UTC).toLocalDate() == LocalDate.now(ZoneOffset.UTC)
    }.getOrDefault(false)

    private fun clearContent() {
        content.removeAllViews()
        archive.text = null
        archive.isVisible = false
        refresh.isVisible = false
        refresh.isEnabled = false
        refreshMessage.isVisible = false
    }

    private fun reset() {
        val token = ++revision
        clearContent()
        identity = BackupIdentity.read(state)
        val account = identity
        cache.retain(account)
        range.isVisible = configured && account != null
        when {
            !configured -> showState(DashboardScreenState.NOT_CONFIGURED)
            account == null || signInRequired() -> {
                cache.invalidate(account)
                signIn()
            }
            else -> cachedFor(account)?.let(::render) ?: load(account, token)
        }
    }

    private fun load(account: BackupIdentity, token: Int, keepContent: Boolean = false) {
        val requestedDays = days
        if (keepContent) {
            refresh.isEnabled = false
            refreshMessage.setText(R.string.dashboard_refresh_in_progress)
            refreshMessage.isVisible = true
        } else {
            clearContent()
            showState(DashboardScreenState.LOADING)
        }
        requests.execute {
            fun active() = revision == token && !Thread.currentThread().isInterrupted
            if (!active()) return@execute
            val result = runCatching { repository.dashboard(account, ::active, requestedDays) }
            runOnUiThread {
                if (revision != token || isFinishing || isDestroyed) return@runOnUiThread
                if (!account.matches(state) || signInRequired()) { reset(); return@runOnUiThread }
                val data = result.getOrNull()
                if (data != null) {
                    cache.store(account, data)
                    render(data)
                    return@runOnUiThread
                }
                val failure = result.exceptionOrNull()
                when {
                    failure is SyncFailure && failure.action == SyncFailure.Action.SIGN_IN ||
                        failure is InsightsAccessExpired || failure is HistoryAccessExpired -> {
                        cache.invalidate(account)
                        clearContent()
                        signIn()
                    }
                    failure is InsightsAccessDenied || failure is HistoryAccessDenied -> {
                        cache.invalidate(account)
                        clearContent()
                        showState(DashboardScreenState.NOT_ENABLED, R.string.dashboard_back_to_observer) { finish() }
                    }
                    failure is InsightsNotReady -> {
                        cache.invalidate(account)
                        clearContent()
                        showState(DashboardScreenState.NOT_READY)
                    }
                    keepContent && failure.isTransientDashboardFailure() && cachedFor(account) != null -> {
                        cachedFor(account)?.let(::render)
                        refresh.isEnabled = true
                        refreshMessage.isVisible = true
                        refreshMessage.setText(R.string.dashboard_refresh_failed_cached)
                    }
                    else -> {
                        cache.invalidate(account)
                        clearContent()
                        showState(DashboardScreenState.ERROR, R.string.dashboard_retry) { reset() }
                    }
                }
            }
        }
    }

    private fun signIn() = showState(DashboardScreenState.SIGNED_OUT, R.string.backup_sign_in) {
        showBackupSettings(this, true)
    }

    private fun showState(state: DashboardScreenState, label: Int? = null, click: (() -> Unit)? = null) {
        stateCard.isVisible = true
        stateCard.background = if (state == DashboardScreenState.LOADING) null else getDrawable(R.drawable.observer_surface)
        skeleton.isVisible = state == DashboardScreenState.LOADING
        stateIcon.isVisible = state.icon != null
        state.icon?.let(stateIcon::setImageResource)
        stateIcon.backgroundTintList = android.content.res.ColorStateList.valueOf(
            getColor(if (state == DashboardScreenState.ERROR) R.color.insights_warning_surface else R.color.observer_tint_surface),
        )
        stateTitle.isVisible = state.title != null
        state.title?.let(stateTitle::setText)
        status.setText(state.message)
        action.isVisible = label != null
        label?.let(action::setText)
        action.setOnClickListener(if (click == null) null else View.OnClickListener { click() })
    }

    private fun render(data: DashboardData) {
        content.removeAllViews()
        stateCard.isVisible = false
        skeleton.isVisible = false
        archive.isVisible = true
        refresh.isVisible = true
        refresh.isEnabled = true
        refreshMessage.isVisible = false
        val asOf = insightsDate(data.asOf)
        val runAt = data.runAt?.let(::insightsDate)
        archive.text = buildString {
            append(getString(R.string.dashboard_as_of, asOf))
            runAt?.let { append(" · ").append(getString(R.string.dashboard_run_at, it)) }
        }
        DashboardContent(this, content, ::openTrack).apply {
            bindCover = { view, uri -> artwork.bind(view, uri) }
        }.render(data)
    }

    private fun openTrack(uri: String) {
        val url = spotifyItemUrl(uri)
        if (url != null) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                return
            } catch (_: ActivityNotFoundException) {
                // Show the same message if this device cannot handle the link.
            }
        }
        Toast.makeText(this, R.string.insights_link_unavailable, Toast.LENGTH_SHORT).show()
    }

    companion object {
        private const val DEFAULT_DAYS = 30
        private val cache = InsightsCache<DashboardData>(SystemClock::elapsedRealtime)
    }
}

private fun Throwable?.isTransientDashboardFailure() =
    this is IOException && (this !is SyncFailure || action == SyncFailure.Action.RETRY) &&
        this !is HistoryAccountChanged

internal enum class DashboardScreenState(val title: Int?, val message: Int, val icon: Int?) {
    LOADING(null, R.string.dashboard_loading, null),
    NOT_CONFIGURED(R.string.dashboard_not_configured_title, R.string.dashboard_not_configured, R.drawable.ic_insights_cloud),
    SIGNED_OUT(R.string.dashboard_sign_in_title, R.string.dashboard_sign_in, R.drawable.ic_insights_lock),
    NOT_ENABLED(R.string.dashboard_not_enabled_title, R.string.dashboard_not_enabled, R.drawable.ic_insights_shield),
    NOT_READY(R.string.dashboard_not_ready_title, R.string.dashboard_not_ready, R.drawable.ic_insights_hourglass),
    ERROR(R.string.dashboard_error_title, R.string.dashboard_error, R.drawable.ic_insights_cloud),
}
