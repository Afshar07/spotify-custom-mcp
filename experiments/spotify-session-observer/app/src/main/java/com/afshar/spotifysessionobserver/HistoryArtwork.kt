package com.afshar.spotifysessionobserver

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.LruCache
import android.widget.ImageView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

private val supportedUri = Regex("spotify:(track|episode):([A-Za-z0-9]{22})")
internal fun spotifyItemUrl(value: String?): String? =
    value?.let(supportedUri::matchEntire)?.let { "https://open.spotify.com/${it.groupValues[1]}/${it.groupValues[2]}" }

internal fun spotifyThumbnailUrl(value: String): URL? {
    val parsed = Uri.parse(value)
    if (parsed.scheme != "https" || parsed.host !in setOf("i.scdn.co","image-cdn-ak.spotifycdn.com") ||
        parsed.userInfo != null || parsed.port != -1 || parsed.query != null || parsed.fragment != null ||
        parsed.path?.matches(Regex("/image/[A-Za-z0-9]+")) != true) return null
    return URL(value)
}

/** Optional thumbnails; no token, WebView, external dependency, or disk cache. */
internal class HistoryArtwork : AutoCloseable {
    private val cache=LruCache<String,Bitmap>(48)
    private val failed=LruCache<String,Boolean>(48)
    private val worker=ThreadPoolExecutor(2,2,0L,TimeUnit.MILLISECONDS,ArrayBlockingQueue(24),
        ThreadPoolExecutor.DiscardPolicy())
    private val main=Handler(Looper.getMainLooper())
    @Volatile private var closed=false

    fun bind(view: ImageView, uri: String?) {
        val link=spotifyItemUrl(uri)
        view.tag=link
        view.setImageResource(R.drawable.ic_observer_history)
        view.scaleType=ImageView.ScaleType.CENTER_INSIDE
        if(link==null || closed) return
        cache.get(link)?.let { set(view,it);return }
        if(failed.get(link)==true) return
        val target=java.lang.ref.WeakReference(view)
        worker.execute {
            if (closed) return@execute
            val bitmap=cache.get(link) ?: runCatching { fetch(link) }.getOrNull()
            if (bitmap==null) failed.put(link,true) else cache.put(link,bitmap)
            if(bitmap!=null) main.post {
                val row=target.get()
                if(!closed && row?.tag==link) set(row,bitmap)
            }
        }
    }

    private fun set(view:ImageView,bitmap:Bitmap){
        view.scaleType=ImageView.ScaleType.FIT_CENTER
        view.setImageBitmap(bitmap)
    }

    private fun get(url:URL,limit:Int):ByteArray {
        val c=url.openConnection() as HttpURLConnection
        try {
            c.connectTimeout=4000
            c.readTimeout=5000
            c.instanceFollowRedirects=false
            if(c.responseCode!=200) throw java.io.IOException("Artwork unavailable")
            return c.inputStream.use { it.readBounded(limit) }
        } finally { c.disconnect() }
    }

    private fun fetch(link:String):Bitmap? {
        val doc=JSONObject(get(URL("https://open.spotify.com/oembed?url="+Uri.encode(link)),64*1024).toString(Charsets.UTF_8))
        val image=spotifyThumbnailUrl(doc.optString("thumbnail_url")) ?: return null
        val bytes=get(image,600*1024)
        val options=BitmapFactory.Options().apply {inJustDecodeBounds=true}
        BitmapFactory.decodeByteArray(bytes,0,bytes.size,options)
        val side=maxOf(options.outWidth,options.outHeight)
        if(options.outWidth<=0 || options.outHeight<=0 || side>4096) return null
        options.inJustDecodeBounds=false
        options.inSampleSize= Integer.highestOneBit(maxOf(1,side/160))
        return BitmapFactory.decodeByteArray(bytes,0,bytes.size,options)
    }

    override fun close() { closed=true; worker.shutdownNow(); cache.evictAll(); failed.evictAll() }
}
