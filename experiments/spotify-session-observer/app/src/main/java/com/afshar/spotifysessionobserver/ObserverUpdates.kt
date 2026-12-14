package com.afshar.spotifysessionobserver

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONArray
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest

internal data class ObserverUpdate(
    val version: Long, val url: URI, val size: Long, val digest: String,
    val versionName: String? = null, val notes: List<String> = emptyList(),
)

internal class ObserverUpdates(private val context: Context) {
    fun check(): ObserverUpdate? {
        // The repo also ships the unrelated Windows installer. Never use /releases/latest.
        var newest: ObserverUpdate? = null
        for (page in 1..3) {
            val releases = request(URI("https://api.github.com/repos/$REPO/releases?per_page=30&page=$page"),
                setOf("api.github.com"), "application/vnd.github+json") { input ->
                JSONArray(input.readBounded(8 * 1024 * 1024).toString(Charsets.UTF_8))
            }
            val minimum = newest?.version ?: BuildConfig.VERSION_CODE.toLong()
            selectObserverUpdate(releases, minimum)?.let { newest = it }
            if (releases.length() < 30) break
        }
        return newest
    }

    fun download(update: ObserverUpdate, progress: (Int) -> Unit): File {
        val dir = File(context.cacheDir, "observer-updates")
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Could not create update cache.")
        dir.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 86_400_000L }
            ?.forEach { it.delete() }
        val file = File.createTempFile("observer-", ".apk", dir)
        try {
            request(update.url, DOWNLOAD_HOSTS, "application/octet-stream") { input ->
                file.outputStream().use { output ->
                    val digest = MessageDigest.getInstance("SHA-256")
                    val buffer = ByteArray(32 * 1024)
                    var total = 0L
                    var lastPercent = -1
                    while (true) {
                        if (Thread.currentThread().isInterrupted) throw IOException("Download cancelled.")
                        val count = input.read(buffer)
                        if (count < 0) break
                        total += count
                        if (total > update.size) throw IOException("Unexpected APK size.")
                        digest.update(buffer, 0, count)
                        output.write(buffer, 0, count)
                        val percent = (total * 100 / update.size).toInt()
                        if (percent != lastPercent) {
                            progress(percent)
                            lastPercent = percent
                        }
                    }
                    val actual = digest.digest().joinToString("") { "%02x".format(it) }
                    if (total != update.size || actual != update.digest) throw IOException("APK checksum mismatch.")
                }
            }
            verifyPackage(file, update.version)
            return file
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(file: File, version: Long) {
        val manager = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
            else PackageManager.GET_SIGNATURES
        val installed = manager.getPackageInfo(context.packageName, flags)
        val candidate = manager.getPackageArchiveInfo(file.absolutePath, flags)
            ?: throw IOException("Invalid APK.")
        val installedSigners = installed.signers()
        if (!validUpdateIdentity(installed.packageName, PackageInfoCompat.getLongVersionCode(installed),
                installedSigners, candidate.packageName, PackageInfoCompat.getLongVersionCode(candidate),
                candidate.signers(), version)) {
            throw IOException("APK does not match the installed Observer version or signing key.")
        }
    }

    @Suppress("DEPRECATION")
    private fun PackageInfo.signers(): Set<String> {
        val certificates = if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures
        return certificates.orEmpty().map { it.toCharsString() }.toSet()
    }

    private fun <T> request(url: URI, hosts: Set<String>, accept: String, read: (InputStream) -> T): T {
        var next = url
        repeat(5) {
            if (!safeReleaseUrl(next, hosts)) throw IOException("Unexpected GitHub download location.")
            val connection = next.toURL().openConnection() as HttpURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 12_000
                connection.readTimeout = 20_000
                connection.setRequestProperty("Accept", accept)
                connection.setRequestProperty("User-Agent", "Spotify-Observer")
                when (connection.responseCode) {
                    HttpURLConnection.HTTP_OK -> return connection.inputStream.use(read)
                    301, 302, 303, 307, 308 -> next = next.resolve(connection.getHeaderField("Location")
                        ?: throw IOException("Missing download location."))
                    else -> throw IOException("GitHub returned HTTP ${connection.responseCode}.")
                }
            } finally {
                connection.disconnect()
            }
        }
        throw IOException("Too many download redirects.")
    }
}

private const val REPO = "Afshar07/spotify-custom-mcp"
private const val ASSET = "spotify-observer-release.apk"
private const val MAX_APK = 64L * 1024 * 1024
internal val DOWNLOAD_HOSTS = setOf("github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com")
private val TAG = Regex("observer-android-([1-9][0-9]{0,9})")
private val DIGEST = Regex("sha256:([a-f0-9]{64})")

internal fun safeReleaseUrl(url: URI, hosts: Set<String>): Boolean =
    url.scheme == "https" && url.host in hosts && url.userInfo == null &&
        (url.port == -1 || url.port == 443) && url.fragment == null

internal fun selectObserverUpdate(releases: JSONArray, installed: Long): ObserverUpdate? {
    var selected: ObserverUpdate? = null
    for (i in 0 until releases.length()) {
        val release = releases.optJSONObject(i) ?: continue
        if (release.optBoolean("draft") || release.optBoolean("prerelease")) continue
        val tag = release.optString("tag_name")
        val version = TAG.matchEntire(tag)?.groupValues?.get(1)?.toLongOrNull() ?: continue
        if (version <= installed || version <= (selected?.version ?: 0L)) continue
        val assets = release.optJSONArray("assets") ?: continue
        for (j in 0 until assets.length()) {
            val asset = assets.optJSONObject(j) ?: continue
            if (asset.optString("name") != ASSET || asset.optString("state") != "uploaded") continue
            val size = asset.optLong("size")
            if (size !in 1..MAX_APK) continue
            val url = "https://github.com/$REPO/releases/download/$tag/$ASSET"
            if (asset.optString("browser_download_url") != url) continue
            val digest = DIGEST.matchEntire(asset.optString("digest"))?.groupValues?.get(1) ?: continue
            selected = ObserverUpdate(version, URI(url), size, digest,
                RELEASE_VERSION.find(release.optString("name"))?.groupValues?.get(1),
                observerReleaseHighlights(release.optString("body")),
            )
            break
        }
    }
    return selected
}

private val RELEASE_VERSION = Regex("""\bv?(\d{1,3}\.\d{1,3}\.\d{1,3})\b""")
private val MARKDOWN_LINK = Regex("""\[([^\]\n]+)\]\([^\n)]+\)""")
private val LIST_MARKER = Regex("""^(?:[-*+]\s+|\d+\.\s+)""")

/** Render release information as bounded plain text, never as HTML or clickable markdown. */
internal fun observerReleaseHighlights(body: String): List<String> {
    var fenced = false
    val lines = body.take(9_000).lineSequence().map(String::trim).filter {
        if (it.startsWith("```")) { fenced = !fenced; false } else !fenced
    }.toList()
    val headings = lines.indices.filter { lines[it].startsWith("#") }
    val focus = headings.firstOrNull { i ->
        val heading = lines[i].trimStart('#', ' ').lowercase().replace('’', '\'')
        heading == "what's new" || heading == "highlights" || heading == "new in observer"
    }
    val scope = if (focus == null) lines else lines.subList(focus + 1,
        headings.firstOrNull { it > focus && lines[it].takeWhile { it == '#' }.length <=
            lines[focus].takeWhile { it == '#' }.length } ?: lines.size)
    val bullets = scope.filter { LIST_MARKER.containsMatchIn(it) }
    return (if (focus == null && bullets.isEmpty()) scope else bullets).asSequence()
        .mapNotNull { line ->
            if (line.isBlank() || line.startsWith("#") || line.startsWith(">") || line.startsWith("!") ||
                line.startsWith("Signed Observer APK", ignoreCase = true) ||
                line.startsWith("Install in place", ignoreCase = true) ||
                line.startsWith("Full Changelog", ignoreCase = true) || line.startsWith("http")) return@mapNotNull null
            val text = MARKDOWN_LINK.replace(LIST_MARKER.replace(line, ""), "$" + "1")
                .replace("**", "").replace("`", "").replace(Regex("""<[^>]*>"""), "").trim()
            if (text.isBlank()) null else if (text.length <= 200) text else text.take(199).trimEnd() + "…"
        }.distinct().take(5).toList()
}

internal fun validUpdateIdentity(
    installedPackage: String, installedVersion: Long, installedSigners: Set<String>,
    packageName: String, version: Long, signers: Set<String>, expectedVersion: Long,
): Boolean = installedPackage == packageName && version == expectedVersion && version > installedVersion &&
    installedSigners.isNotEmpty() && installedSigners == signers
