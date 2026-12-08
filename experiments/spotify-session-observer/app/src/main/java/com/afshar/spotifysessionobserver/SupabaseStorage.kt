package com.afshar.spotifysessionobserver

import android.net.Uri
import org.json.JSONObject
import java.io.*
import java.net.HttpURLConnection
import java.net.URL

internal data class AuthSession(val user: String, val access: String, val refresh: String)

internal class SupabaseStorage(private val access: String) : CaptureBackup.Storage {
    private fun objectRequest(key: String, authenticatedRead: Boolean = false): HttpURLConnection {
        val route = if (authenticatedRead) "authenticated/" else ""
        return connection("storage/v1/object/${route}observer-captures/${Uri.encode(key, "/")}").apply {
            setRequestProperty("Authorization", "Bearer $access")
        }
    }

    override fun createIfAbsent(key: String, source: File) {
        val http = objectRequest(key)
        try {
            http.requestMethod = "POST"
            http.doOutput = true
            http.setRequestProperty("Content-Type", "application/x-ndjson")
            http.setRequestProperty("x-upsert", "false")
            http.setFixedLengthStreamingMode(source.length())
            http.outputStream.use { out -> source.inputStream().use { it.copyTo(out) } }
            if (http.responseCode !in 200..299) {
                val body = http.errorStream?.bufferedReader()?.use { it.readText() }.orEmpty()
                val error = runCatching { JSONObject(body) }.getOrNull()
                if (http.responseCode != 409 && error?.optString("error") != "Duplicate" &&
                    error?.optString("statusCode") != "409") throw SyncFailure.http(http.responseCode, false)
            }
        } finally {
            http.disconnect()
        }
    }

    override fun download(key: String): InputStream {
        val http = objectRequest(key, authenticatedRead = true)
        try {
            if (http.responseCode !in 200..299) throw SyncFailure.http(http.responseCode, false)
            return object : FilterInputStream(http.inputStream) {
                override fun close() { try { super.close() } finally { http.disconnect() } }
            }
        } catch (e: IOException) {
            http.disconnect()
            throw e
        }
    }

    companion object {
        private fun connection(path: String) =
            (URL("https://${BuildConfig.PROJECT_REF}.supabase.co/$path").openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 15000
                readTimeout = 30000
                setRequestProperty("apikey", BuildConfig.PUBLISHABLE_KEY)
            }

        fun signIn(email: String, password: String) =
            token("password", JSONObject().put("email", email).put("password", password))

        fun refresh(value: String) = token("refresh_token", JSONObject().put("refresh_token", value))

        fun historyPage(access: String, request: JSONObject): String =
            rpc(access, "observer_history_page", request) { HistoryAccessExpired() to HistoryAccessDenied() }

        fun insights(access: String, mode: String): String =
            rpc(access, "observer_insights", JSONObject().put("p_mode", mode)) { InsightsAccessExpired() to InsightsAccessDenied() }

        private fun rpc(
            access: String, name: String, request: JSONObject,
            denied: () -> Pair<IOException, IOException>,
        ): String {
            val http = connection("rest/v1/rpc/$name")
            try {
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.setRequestProperty("Accept", "application/json")
                http.setRequestProperty("Authorization", "Bearer $access")
                http.outputStream.use { it.write(request.toString().toByteArray(Charsets.UTF_8)) }
                val (expired, forbidden) = denied()
                when (http.responseCode) {
                    401 -> throw expired
                    403 -> throw forbidden
                    !in 200..299 -> throw IOException("Request failed")
                }
                return http.inputStream.use { it.readBounded(512 * 1024) }.toString(Charsets.UTF_8)
            } finally { http.disconnect() }
        }

        private fun token(grant: String, body: JSONObject): AuthSession {
            val http = connection("auth/v1/token?grant_type=$grant")
            try {
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                if (http.responseCode !in 200..299) throw SyncFailure.http(http.responseCode, true)
                val json = JSONObject(http.inputStream.bufferedReader().use { it.readText() })
                return AuthSession(json.getJSONObject("user").getString("id"), json.getString("access_token"), json.getString("refresh_token"))
            } catch (e: org.json.JSONException) {
                throw SyncFailure(SyncFailure.Action.CONFIGURE)
            } finally {
                http.disconnect()
            }
        }
    }
}
