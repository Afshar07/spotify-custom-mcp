package com.afshar.spotifysessionobserver

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream

internal class HistoryAccessExpired : IOException()
internal class HistoryAccessDenied : IOException()
internal class HistoryAccountChanged : IOException()

internal enum class HistoryMode(val rpcName: String) {
    ARCHIVE("archive"), MUSIC("music"), PODCAST("podcast"), SESSIONS("sessions"), SESSION_PLAYS("session_plays"),
}

internal data class HistoryRow(
    val key: String, val at: String, val kind: String, val title: String?,
    val subtitle: String?, val uri: String?, val listenedMs: Long,
    val run: String?, val session: String?, val timezone: String?,
    val elapsedMs: Long?, val playCount: Int?, val resumed: Boolean,
    val featuredUri: String? = null, val featuredTitle: String? = null, val featuredSubtitle: String? = null,
)

internal data class HistoryRequest(
    val mode: HistoryMode, val minutes: Int? = null, val run: String? = null,
    val session: String? = null, val previous: HistoryRow? = null,
) {
    fun json() = JSONObject().apply {
        put("p_mode", mode.rpcName)
        put("p_limit", PAGE_SIZE + 1)
        minutes?.let { put("p_minutes", it) }
        (run ?: previous?.run)?.let { put("p_run", it) }
        session?.let { put("p_session", it) }
        previous?.let { put("p_before_at", it.at); put("p_before_key", it.key) }
    }
}

internal const val PAGE_SIZE = 25

internal fun parseHistory(body: String): List<HistoryRow> {
    fun JSONObject.text(key: String) = if (isNull(key)) null else getString(key)
    val rows = JSONArray(body)
    if (rows.length() > PAGE_SIZE + 1) throw JSONException("Oversized history page")
    return List(rows.length()) { i ->
        val o = rows.getJSONObject(i)
        HistoryRow(
            key=o.getString("key"), at=o.getString("at"), kind=o.getString("kind"),
            title=o.text("title"), subtitle=o.text("subtitle"), uri=o.text("uri"), listenedMs=o.getLong("listened_ms"),
            run=o.text("run"), session=o.text("session"), timezone=o.text("timezone"),
            elapsedMs=if (o.isNull("elapsed_ms")) null else o.getLong("elapsed_ms"),
            playCount=if(o.isNull("play_count")) null else o.getInt("play_count"), resumed=o.optBoolean("resumed"),
            featuredUri=o.text("featured_uri"), featuredTitle=o.text("featured_title"),
            featuredSubtitle=o.text("featured_subtitle"),
        )
    }
}

internal class HistoryRepository(private val state: BackupState) {
    private var cachedIdentity: BackupIdentity? = null
    private var cachedSession: AuthSession? = null

    /** Invoked from the History screen's serial background executor. */
    fun page(identity: BackupIdentity, request: HistoryRequest, active: () -> Boolean): List<HistoryRow> {
        fun current() = active() && identity.matches(state)
        if (!current()) throw HistoryAccountChanged()
        if (cachedIdentity != identity) {
            cachedIdentity=identity
            cachedSession=null
        }
        fun fresh(): AuthSession =
            BackupSessions.refresh(state, identity, ::current) ?: throw HistoryAccountChanged()
        val token=cachedSession ?: fresh().also { cachedSession=it }
        val payload=request.json()
        val result=try {
            SupabaseStorage.historyPage(token.access,payload)
        } catch (_: HistoryAccessExpired) {
            cachedSession=null
            val renewed=fresh().also { cachedSession=it }
            SupabaseStorage.historyPage(renewed.access,payload)
        }
        if (!current()) throw HistoryAccountChanged()
        return parseHistory(result)
    }
}

internal fun InputStream.readBounded(maxBytes: Int): ByteArray {
    val result=ByteArrayOutputStream()
    val buffer=ByteArray(8192)
    while (true) {
        val n=read(buffer)
        if (n<0) return result.toByteArray()
        if (result.size()+n>maxBytes) throw IOException("Response exceeded size limit")
        result.write(buffer,0,n)
    }
}
