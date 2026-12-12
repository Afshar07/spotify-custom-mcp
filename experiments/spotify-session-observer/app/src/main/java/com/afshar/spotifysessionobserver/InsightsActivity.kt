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
import java.util.concurrent.Executors

class InsightsActivity : Activity() {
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
    private var identity: BackupIdentity? = null
    private val configured get() = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
    @Volatile private var revision = 0
    private val accountListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == null || key == "user" || key == "generation" || key == "paused") {
            if (identity != BackupIdentity.read(state) || signInRequired()) reset()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_insights)
        status = findViewById(R.id.insights_status)
        action = findViewById(R.id.insights_action)
        archive = findViewById(R.id.insights_archive)
        refresh = findViewById(R.id.insights_refresh)
        refreshMessage = findViewById(R.id.insights_refresh_message)
        refresh.setOnClickListener {
            val account = identity
            if (account == null || !account.matches(state) || signInRequired()) reset()
            else {
                podcastCache.invalidate(account)
                load(account, ++revision, keepContent = cache.fresh(account) != null)
            }
        }
        stateCard = findViewById(R.id.insights_state)
        stateTitle = findViewById(R.id.insights_state_title)
        stateIcon = findViewById(R.id.insights_state_icon)
        skeleton = findViewById(R.id.insights_loading_skeleton)
        findViewById<TextView>(R.id.insights_title).apply {
            typeface = resources.getFont(R.font.insights_figtree)
            fontVariationSettings = "'wght' 900"
        }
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
        podcastCache.retain(account)
        when {
            !configured -> showState(InsightsScreenState.NOT_CONFIGURED)
            account == null || signInRequired() -> {
                cache.invalidate(account)
                podcastCache.invalidate(account)
                signIn()
            }
            else -> cache.fresh(account)?.let { render(it.overview, it.favorites) }
                ?: load(account, token)
        }
    }

    private fun load(account: BackupIdentity, token: Int, keepContent: Boolean = false) {
        if (keepContent) {
            refresh.isEnabled = false
            refreshMessage.setText(R.string.insights_refresh_in_progress)
            refreshMessage.isVisible = true
        } else {
            clearContent()
            showState(InsightsScreenState.LOADING)
        }
        requests.execute {
            fun active() = revision == token && !Thread.currentThread().isInterrupted
            if (!active()) return@execute
            val result = runCatching { repository.snapshot(account, ::active) }
            runOnUiThread {
                if (revision != token || isFinishing || isDestroyed) return@runOnUiThread
                if (!account.matches(state) || signInRequired()) { reset(); return@runOnUiThread }
                val snapshot = result.getOrNull()
                if (snapshot != null) {
                    cache.store(account, snapshot)
                    render(snapshot.overview, snapshot.favorites)
                    return@runOnUiThread
                }
                val failure = result.exceptionOrNull()
                when {
                    failure is SyncFailure && failure.action == SyncFailure.Action.SIGN_IN ||
                        failure is InsightsAccessExpired || failure is HistoryAccessExpired -> {
                        cache.invalidate(account)
                        podcastCache.invalidate(account)
                        clearContent()
                        signIn()
                    }
                    failure is InsightsAccessDenied || failure is HistoryAccessDenied -> {
                        cache.invalidate(account)
                        podcastCache.invalidate(account)
                        clearContent()
                        showState(InsightsScreenState.NOT_ENABLED, R.string.insights_back_to_observer) { finish() }
                    }
                    failure is InsightsNotReady -> {
                        cache.invalidate(account)
                        podcastCache.invalidate(account)
                        clearContent()
                        showState(InsightsScreenState.NOT_READY)
                    }
                    keepContent && failure.isTransientInsightsFailure() && cache.fresh(account) != null -> {
                        cache.fresh(account)?.let { render(it.overview, it.favorites) }
                        refresh.isEnabled = true
                        refreshMessage.isVisible = true
                        refreshMessage.setText(R.string.insights_refresh_failed_cached)
                    }
                    else -> {
                        cache.invalidate(account)
                        podcastCache.invalidate(account)
                        clearContent()
                        showState(InsightsScreenState.ERROR, R.string.insights_retry) { reset() }
                    }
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
        stateIcon.backgroundTintList = android.content.res.ColorStateList.valueOf(
            getColor(if (state == InsightsScreenState.ERROR) R.color.insights_warning_surface else R.color.observer_tint_surface),
        )
        stateTitle.isVisible = state.title != null
        state.title?.let(stateTitle::setText)
        status.setText(state.message)
        action.isVisible = label != null
        label?.let(action::setText)
        action.setOnClickListener(if (click == null) null else View.OnClickListener { click() })
    }

    private fun render(overview: InsightsOverview, favorites: InsightsFavorites) {
        content.removeAllViews()
        stateCard.isVisible = false
        skeleton.isVisible = false
        archive.isVisible = true
        refresh.isVisible = true
        refresh.isEnabled = true
        refreshMessage.isVisible = false
        val cutoff = overview.archiveCutoff?.let(::insightsDate)
        val start = overview.coverageStart?.takeIf { overview.metricVersion >= 2 }?.let(::insightsDate)
        archive.text = when {
            start != null && cutoff != null -> getString(R.string.insights_archive_range, start, cutoff)
            else -> getString(R.string.insights_archive_through, cutoff ?: getString(R.string.insights_unknown_date))
        }
        InsightsContent(this, content, ::openTrack).apply {
            bindCover = { view, uri -> artwork.bind(view, uri) }
            loadPodcasts = ::loadPodcastInsights
            loadMusic = ::loadMusicObservations
        }.render(overview, favorites)
    }

    private fun loadPodcastInsights(deliver: (Result<PodcastInsights>) -> Unit) {
        val account = identity ?: return
        val token = revision
        if (!account.matches(state) || signInRequired()) { reset(); return }
        podcastCache.fresh(account)?.let { deliver(Result.success(it)); return }
        requests.execute {
            fun active() = revision == token && !Thread.currentThread().isInterrupted
            if (!active()) return@execute
            val result = runCatching { repository.podcasts(account, ::active) }
            runOnUiThread {
                if (revision != token || isFinishing || isDestroyed) return@runOnUiThread
                if (!account.matches(state) || signInRequired()) { reset(); return@runOnUiThread }
                when (val failure = result.exceptionOrNull()) {
                    is InsightsAccessDenied, is InsightsAccessExpired -> {
                        cache.invalidate(account)
                        podcastCache.invalidate(account)
                        clearContent()
                        if (failure is InsightsAccessExpired) signIn()
                        else showState(InsightsScreenState.NOT_ENABLED, R.string.insights_back_to_observer) { finish() }
                    }
                    is SyncFailure -> {
                        if (failure.action == SyncFailure.Action.SIGN_IN) {
                            cache.invalidate(account)
                            podcastCache.invalidate(account)
                            clearContent()
                            signIn()
                        } else deliver(result)
                    }
                    else -> {
                        result.getOrNull()?.takeIf { it.synced?.incomplete == false }?.let { podcastCache.store(account, it) }
                        deliver(result)
                    }
                }
            }
        }
    }

    private fun loadMusicObservations(cutoff: String?, deliver: (Result<SyncedMusic>) -> Unit) {
        val account = identity ?: return
        val token = revision
        if (!account.matches(state) || signInRequired()) { reset(); return }
        requests.execute {
            fun active() = revision == token && !Thread.currentThread().isInterrupted
            if (!active()) return@execute
            val result = runCatching { repository.music(account, ::active, cutoff) }
            runOnUiThread {
                if (revision != token || isFinishing || isDestroyed) return@runOnUiThread
                if (!account.matches(state) || signInRequired()) { reset(); return@runOnUiThread }
                when (val failure = result.exceptionOrNull()) {
                    is InsightsAccessDenied, is InsightsAccessExpired -> {
                        cache.invalidate(account)
                        podcastCache.invalidate(account)
                        clearContent()
                        if (failure is InsightsAccessExpired) signIn()
                        else showState(InsightsScreenState.NOT_ENABLED, R.string.insights_back_to_observer) { finish() }
                    }
                    is SyncFailure -> {
                        if (failure.action == SyncFailure.Action.SIGN_IN) {
                            cache.invalidate(account)
                            podcastCache.invalidate(account)
                            clearContent()
                            signIn()
                        } else deliver(result)
                    }
                    else -> deliver(result)
                }
            }
        }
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
        private val cache = InsightsCache<InsightsSnapshot>(SystemClock::elapsedRealtime)
        private val podcastCache = InsightsCache<PodcastInsights>(SystemClock::elapsedRealtime)
    }
}

private fun Throwable?.isTransientInsightsFailure() =
    this is IOException && (this !is SyncFailure || action == SyncFailure.Action.RETRY) &&
        this !is HistoryAccountChanged

internal enum class InsightsScreenState(val title: Int?, val message: Int, val icon: Int?) {
    LOADING(null, R.string.insights_loading, null),
    NOT_CONFIGURED(R.string.insights_not_configured_title, R.string.insights_not_configured, R.drawable.ic_insights_cloud),
    SIGNED_OUT(R.string.insights_sign_in_title, R.string.insights_sign_in, R.drawable.ic_insights_lock),
    NOT_ENABLED(R.string.insights_not_enabled_title, R.string.insights_not_enabled, R.drawable.ic_insights_shield),
    NOT_READY(R.string.insights_not_ready_title, R.string.insights_not_ready, R.drawable.ic_insights_hourglass),
    ERROR(R.string.insights_error_title, R.string.insights_error, R.drawable.ic_insights_cloud),
}
