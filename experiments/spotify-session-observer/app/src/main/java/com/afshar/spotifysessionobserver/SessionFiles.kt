package com.afshar.spotifysessionobserver

import android.content.Context
import android.content.pm.PackageInfo
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Android-side details of an exported session: where the file lives, its name,
 * and the environment metadata written into the header.
 *
 * The directory is app-specific external storage, so no storage permission is
 * required on any supported release. It is not user-visible in most file
 * managers on Android 11+, which is why the app also shares the file through a
 * `FileProvider` (see `README.md` for the `adb pull` alternative).
 */
object SessionFiles {

    const val SPOTIFY_PACKAGE = "com.spotify.music"

    private val sessionIdTime =
        DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'", java.util.Locale.US)

    fun sessionDirectory(context: Context): File =
        (context.getExternalFilesDir(null) ?: context.filesDir).resolve("sessions")

    fun sessionFile(context: Context, sessionId: String): File =
        sessionDirectory(context).resolve("$sessionId.ndjson")

    /**
     * Sortable, collision-resistant file name stem: UTC time plus a random
     * suffix, e.g. `20261201T101500Z-4f2a`.
     */
    fun newSessionId(nowMs: Long, randomSuffix: Int): String {
        val stamp = sessionIdTime.format(
            Instant.ofEpochMilli(nowMs).atOffset(ZoneOffset.UTC).toLocalDateTime(),
        )
        val suffix = (randomSuffix and 0xFFFF).toString(16).padStart(4, '0')
        return "$stamp-$suffix"
    }

    /** Offset used for the record timestamps of this session. */
    fun offsetFor(zoneId: ZoneId, nowMs: Long): ZoneOffset =
        zoneId.rules.getOffset(Instant.ofEpochMilli(nowMs))

    fun header(
        context: Context,
        sessionId: String,
        startedAtMs: Long,
        zoneId: ZoneId,
    ): SessionHeader = SessionHeader(
        sessionId = sessionId,
        startedAtMs = startedAtMs,
        zoneId = zoneId.id,
        app = SessionHeader.AppInfo(
            versionName = appVersionName(context),
            versionCode = appVersionCode(context),
        ),
        device = SessionHeader.DeviceInfo(
            manufacturer = Build.MANUFACTURER,
            model = Build.MODEL,
            androidRelease = Build.VERSION.RELEASE,
            sdkInt = Build.VERSION.SDK_INT,
        ),
        spotifyApp = spotifyAppInfo(context),
    )

    private fun packageInfo(context: Context, packageName: String): PackageInfo? =
        runCatching {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(packageName, 0)
        }.getOrNull()

    private fun appVersionName(context: Context): String =
        packageInfo(context, context.packageName)?.versionName ?: "unknown"

    private fun appVersionCode(context: Context): Int =
        packageInfo(context, context.packageName)?.let { PackageInfoCompat.getLongVersionCode(it) }
            ?.toInt() ?: 0

    /**
     * Spotify's version is recorded because field drift between Spotify releases
     * is a primary risk for this experiment. It is null when the package is not
     * visible, which is expected before `queries` is honoured or when Spotify is
     * not installed.
     */
    private fun spotifyAppInfo(context: Context): SessionHeader.SpotifyAppInfo? =
        packageInfo(context, SPOTIFY_PACKAGE)?.let { info ->
            SessionHeader.SpotifyAppInfo(
                versionName = info.versionName ?: "unknown",
                versionCode = PackageInfoCompat.getLongVersionCode(info),
            )
        }
}
