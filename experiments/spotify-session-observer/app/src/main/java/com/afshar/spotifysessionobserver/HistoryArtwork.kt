package com.afshar.spotifysessionobserver

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.LruCache
import android.widget.ImageView
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

private val supportedUri = Regex("spotify:(track|episode|show):([A-Za-z0-9]{22})")
private val thumbnailHosts = setOf("i.scdn.co", "image-cdn-ak.spotifycdn.com", "image-cdn-fa.spotifycdn.com")
private val thumbnailPath = Regex("/image/[A-Za-z0-9]+")

internal fun spotifyItemUrl(value: String?): String? =
    value?.let(supportedUri::matchEntire)?.let { "https://open.spotify.com/${it.groupValues[1]}/${it.groupValues[2]}" }

internal fun spotifyThumbnailUrl(value: String): URL? {
    val parsed = try {
        URI(value)
    } catch (_: URISyntaxException) {
        return null
    }
    if (parsed.scheme != "https" || parsed.rawAuthority !in thumbnailHosts ||
        parsed.rawQuery != null || parsed.rawFragment != null ||
        parsed.rawPath?.matches(thumbnailPath) != true) return null
    return parsed.toURL()
}

/** Optional native cover previews. Only public Spotify item links are sent to oEmbed. */
internal class HistoryArtwork(
    private val context: Context? = null,
    private val fetch: (URL, Int) -> ByteArray = ::fetchArtwork,
) : AutoCloseable {
    private val cache = object : LruCache<String, Bitmap>(4 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap): Int = value.allocationByteCount
    }
    private val retryAfter = LruCache<String, Long>(48)
    private val disk by lazy {
        context?.let { ArtworkDiskCache(File(it.cacheDir, "spotify-cover-previews-v1")) }
    }
    private val worker = ThreadPoolExecutor(2, 2, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(24))
    private val main = Handler(Looper.getMainLooper())
    private val pending = mutableMapOf<String, MutableList<WeakReference<ImageView>>>()
    @Volatile private var closed = false

    // Activity-owned binder: bind/close and pending map access run on the main thread.
    fun bind(view: ImageView, uri: String?, placeholder: Int = R.drawable.ic_observer_history) {
        val link = spotifyItemUrl(uri)
        bindCover(view, link, placeholder) { loadSpotify(checkNotNull(link)) }
    }

    fun bindDrive(
        view: ImageView, episodeUrl: String?, episodeArt: String, showArt: String,
        episodeId: String?, showId: String?,
    ) {
        val direct = listOfNotNull(spotifyThumbnailUrl(episodeArt), spotifyThumbnailUrl(showArt))
            .distinctBy(URL::toExternalForm)
        val publicLinks = listOfNotNull(spotifyItemUrl(episodeId?.let { "spotify:episode:$it" }),
            spotifyItemUrl(showId?.let { "spotify:show:$it" }))
        val publisher = publisherPodcastCovers(episodeUrl)
        val keys = direct.map(URL::toExternalForm) + publicLinks + publisher.map(URL::toExternalForm)
        val key = keys.takeIf { it.isNotEmpty() }?.joinToString("|", prefix = "drive-art:")
        bindCover(view, key, R.drawable.ic_observer_podcast) {
            // The picker API can omit both URLs. Try the public metadata without
            // sending a Spotify or Observer credential, then use publisher art.
            direct.firstNotNullOfOrNull(::loadDirect)
                ?: publicLinks.firstNotNullOfOrNull { runCatching { loadSpotify(it) }.getOrNull() }
                ?: publisher.firstNotNullOfOrNull(::loadDirect)
        }
    }

    private fun loadDirect(url: URL): Bitmap? =
        runCatching { loadCached(url.toExternalForm()) { url } }.getOrNull()

    private fun bindCover(view: ImageView, link: String?, placeholder: Int, loader: () -> Bitmap?) {
        view.tag = link
        view.setImageResource(placeholder)
        view.scaleType = ImageView.ScaleType.CENTER_INSIDE
        if (link == null || closed) return
        cache.get(link)?.let { show(view, it); return }
        if ((retryAfter.get(link) ?: 0L) > SystemClock.elapsedRealtime()) return

        val target = WeakReference(view)
        pending[link]?.let { targets ->
            targets.removeAll { it.get() == null || it.get() === view || it.get()?.tag != link }
            targets.add(target)
            return
        }
        pending[link] = mutableListOf(target)
        try {
            worker.execute {
                if (closed) return@execute
                val bitmap = runCatching(loader).getOrNull()
                main.post {
                    val targets = pending.remove(link)
                    if (closed) return@post
                    if (bitmap == null) {
                        retryAfter.put(link, SystemClock.elapsedRealtime() + 60_000L)
                        return@post
                    }
                    cache.put(link, bitmap)
                    targets?.forEach { ref ->
                        val row = ref.get()
                        if (row?.tag == link) show(row, bitmap)
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            pending.remove(link)
        }
    }

    private fun show(view: ImageView, bitmap: Bitmap) {
        view.scaleType = ImageView.ScaleType.FIT_CENTER
        view.setImageBitmap(bitmap)
    }

    private fun loadSpotify(link: String): Bitmap? = loadCached(link) {
        val endpoint = URL("https://open.spotify.com/oembed?url=" + Uri.encode(link))
        val response = JSONObject(fetch(endpoint, 64 * 1024).toString(Charsets.UTF_8))
        spotifyThumbnailUrl(response.optString("thumbnail_url"))
    }

    private fun loadCached(link: String, resolve: () -> URL?): Bitmap? {
        val local = disk
        val saved = runCatching { local?.read(link) }.getOrNull()
        if (saved != null) {
            decode(saved)?.let { return it }
            runCatching { local?.remove(link) }
        }
        if (closed) return null
        val image = resolve() ?: return null
        if (closed) return null
        val bytes = fetch(image, MAX_ARTWORK_BYTES)
        val decoded = decode(bytes) ?: return null
        if (!closed) runCatching { local?.write(link, bytes) }
        return decoded
    }

    private fun decode(bytes: ByteArray): Bitmap? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        val side = maxOf(options.outWidth, options.outHeight)
        if (options.outWidth <= 0 || options.outHeight <= 0 || side > 4096) return null
        options.inJustDecodeBounds = false
        options.inSampleSize = Integer.highestOneBit(maxOf(1, side / 256))
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
    }

    override fun close() {
        closed = true
        worker.shutdownNow()
        main.removeCallbacksAndMessages(null)
        pending.clear()
        cache.evictAll()
        retryAfter.evictAll()
    }
}

private fun fetchArtwork(url: URL, limit: Int): ByteArray {
    val connection = url.openConnection() as HttpURLConnection
    try {
        connection.connectTimeout = 4000
        connection.readTimeout = 5000
        connection.instanceFollowRedirects = false
        if (connection.responseCode != 200) throw IOException("Artwork unavailable")
        return connection.inputStream.use { it.readBounded(limit) }
    } finally {
        connection.disconnect()
    }
}
