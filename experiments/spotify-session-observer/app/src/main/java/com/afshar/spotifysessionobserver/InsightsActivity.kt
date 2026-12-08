package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Bundle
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
        archive.text = getString(
            R.string.insights_archive_through,
            overview.archiveCutoff?.let(::insightsDate) ?: getString(R.string.insights_unknown_date),
        )
        InsightsContent(this, content, ::openTrack).render(overview, favorites)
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
}

internal enum class InsightsScreenState(val title: Int?, val message: Int, val icon: Int?) {
    LOADING(null, R.string.insights_loading, null),
    NOT_CONFIGURED(R.string.insights_not_configured_title, R.string.insights_not_configured, R.drawable.ic_insights_cloud),
    SIGNED_OUT(R.string.insights_sign_in_title, R.string.insights_sign_in, R.drawable.ic_insights_lock),
    NOT_ENABLED(R.string.insights_not_enabled_title, R.string.insights_not_enabled, R.drawable.ic_insights_shield),
    NOT_READY(R.string.insights_not_ready_title, R.string.insights_not_ready, R.drawable.ic_insights_hourglass),
    ERROR(R.string.insights_error_title, R.string.insights_error, R.drawable.ic_insights_cloud),
}
