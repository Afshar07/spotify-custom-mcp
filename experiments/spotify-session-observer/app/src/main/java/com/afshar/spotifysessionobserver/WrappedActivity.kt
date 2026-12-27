package com.afshar.spotifysessionobserver

import android.annotation.SuppressLint
import android.app.Activity
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.concurrent.Executors

private const val WRAPPED_HOST = "appassets.androidplatform.net"
private const val WRAPPED_ORIGIN = "https://appassets.androidplatform.net"
private const val MAX_WRAPPED_BYTES = 512 * 1024

internal fun privateWrappedPayload(raw: String): ByteArray? {
    if (raw.toByteArray(Charsets.UTF_8).size > MAX_WRAPPED_BYTES) return null
    return runCatching {
        val json = JSONObject(raw)
        val integrity = json.getJSONObject("integrity")
        if (integrity.optString("datasetMode") !in setOf("real_local_disk", "real_uploaded") ||
            json.optString("timeZone") != "Asia/Tehran" ||
            integrity.optLong("totalMusicPlays", 0) + integrity.optLong("totalPodcastPlays", 0) <= 0 ||
            listOf("eras", "galaxy", "clock", "shuffleParadox", "forgotten", "podcasts").any { json.optJSONObject(it) == null } ||
            json.optJSONArray("unexpectedConnections") == null) return null
        raw.toByteArray(Charsets.UTF_8)
    }.getOrNull()
}

internal fun wrappedLocalPath(uri: Uri): String? =
    if (uri.scheme == "https" && uri.host == WRAPPED_HOST && uri.port == -1 && uri.encodedUserInfo == null)
        uri.path?.takeIf { it in setOf("/index.html", "/app.js", "/styles.css", "/figtree.ttf", "/api/wrapped/story") }
    else null

/** All report data is fetched through the existing private backup identity, never injected into JS or the APK. */
class WrappedActivity : Activity() {
    private val state by lazy { BackupState(this) }
    private val repository by lazy { InsightsRepository(state) }
    private val requests = Executors.newSingleThreadExecutor()
    private lateinit var web: WebView
    private lateinit var header: View
    private lateinit var status: TextView
    private lateinit var retry: Button
    @Volatile private var revision = 0
    @Volatile private var payload: ByteArray? = null
    private var identity: BackupIdentity? = null
    private val listener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == null || key == "user" || key == "generation" || key == "paused") {
            if (identity != BackupIdentity.read(state) || signInRequired()) load()
        }
    }

    @SuppressLint("SetJavaScriptEnabled") // Runs only the locally bundled renderer, no JS bridge or remote resources.
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_wrapped)
        web = findViewById(R.id.wrapped_web)
        header = findViewById(R.id.wrapped_header)
        status = findViewById(R.id.wrapped_status)
        retry = findViewById(R.id.wrapped_retry)
        retry.setOnClickListener { load() }
        findViewById<View>(R.id.wrapped_back).setOnClickListener { finish() }
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val root = findViewById<View>(R.id.wrapped_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { goBack() }
        }
        web.isSaveEnabled = false
        web.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                wrappedLocalPath(request.url) != "/index.html"
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val path = wrappedLocalPath(request.url)
                fun denied() = WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(byteArrayOf()))
                if (request.method != "GET") return denied()
                if (path == "/api/wrapped/story") {
                    val bytes = payload ?: return denied()
                    return WebResourceResponse("application/json", "UTF-8", 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(bytes))
                }
                val mime = when (path) {
                    "/index.html" -> "text/html"
                    "/styles.css" -> "text/css"
                    "/app.js" -> "application/javascript"
                    "/figtree.ttf" -> "font/ttf"
                    else -> return denied()
                }
                return runCatching { WebResourceResponse(mime, if (mime == "font/ttf") null else "UTF-8", assets.open("wrapped$path")) }.getOrElse { denied() }
            }
        }
    }

    @Deprecated("Uses native back handling on older Android versions.")
    override fun onBackPressed() { goBack() }

    private fun goBack() {
        if (web.visibility != View.VISIBLE) {
            finish()
            return
        }
        // Use the same dismiss action as a tap. No JS interface or report data
        // crosses the boundary. Back outside the chapter list exits as before.
        web.evaluateJavascript(
            """(() => {
                const close = document.querySelector('.st-index-toggle[aria-expanded="true"]');
                if (close) close.click();
                return !!close;
            })()"""
        ) { handled -> if (handled != "true" && !isDestroyed) finish() }
    }

    override fun onStart() {
        super.onStart()
        state.prefs.registerOnSharedPreferenceChangeListener(listener)
    }
    override fun onStop() {
        state.prefs.unregisterOnSharedPreferenceChangeListener(listener)
        super.onStop()
    }
    override fun onResume() {
        super.onResume()
        if (revision == 0 || identity != BackupIdentity.read(state) || signInRequired()) load()
    }
    private fun signInRequired() = state.prefs.getString("paused", null) == SyncFailure.Action.SIGN_IN.name

    private fun load() {
        val token = ++revision
        payload = null
        web.stopLoading()
        web.visibility = View.GONE
        header.visibility = View.VISIBLE
        web.loadUrl("about:blank")
        identity = BackupIdentity.read(state)
        val account = identity
        status.visibility = View.VISIBLE
        retry.visibility = View.GONE
        if (account == null || signInRequired()) {
            status.setText(R.string.wrapped_sign_in)
            retry.visibility = View.VISIBLE
            return
        }
        status.setText(R.string.wrapped_loading)
        requests.execute {
            val result = runCatching { privateWrappedPayload(repository.wrapped(account) { token == revision }) }
            runOnUiThread {
                if (isFinishing || token != revision || !account.matches(state)) return@runOnUiThread
                val bytes = result.getOrNull()
                if (bytes == null) {
                    status.setText(if (result.isFailure) R.string.wrapped_failed else R.string.wrapped_not_ready)
                    retry.visibility = View.VISIBLE
                } else {
                    payload = bytes
                    status.visibility = View.GONE
                    header.visibility = View.GONE
                    web.visibility = View.VISIBLE
                    web.loadUrl("$WRAPPED_ORIGIN/index.html?observer=1")
                }
            }
        }
    }

    override fun onDestroy() {
        revision++
        payload = null
        requests.shutdownNow()
        web.stopLoading()
        web.destroy()
        super.onDestroy()
    }
}
