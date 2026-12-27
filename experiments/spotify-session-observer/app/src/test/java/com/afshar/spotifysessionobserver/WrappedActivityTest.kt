package com.afshar.spotifysessionobserver

import android.net.Uri
import android.content.Intent
import android.view.View
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class WrappedActivityTest {
    @Test fun privatePayloadRequiredAndNoSampleFallback() {
        val real = """{"timeZone":"Asia/Tehran","integrity":{"datasetMode":"real_local_disk","totalMusicPlays":1,"totalPodcastPlays":0},"eras":{},"galaxy":{},"clock":{},"shuffleParadox":{},"forgotten":{},"podcasts":{},"unexpectedConnections":[]}"""
        assertNotNull(privateWrappedPayload(real))
        assertNull(privateWrappedPayload(real.replace("real_local_disk", "sample_preview")))
        assertNull(privateWrappedPayload(real.replace("Asia/Tehran", "UTC")))
        assertNull(privateWrappedPayload("{}"))
        assertNull(privateWrappedPayload("x".repeat(513 * 1024)))
    }
    @Test fun onlyEmbeddedAssetsAndStoryCanLoad() {
        assertEquals("/api/wrapped/story", wrappedLocalPath(Uri.parse("https://appassets.androidplatform.net/api/wrapped/story")))
        assertEquals("/index.html", wrappedLocalPath(Uri.parse("https://appassets.androidplatform.net/index.html?observer=1")))
        assertNull(wrappedLocalPath(Uri.parse("https://evil.example/api/wrapped/story")))
        assertNull(wrappedLocalPath(Uri.parse("https://appassets.androidplatform.net.evil.example/app.js")))
        assertNull(wrappedLocalPath(Uri.parse("https://appassets.androidplatform.net:444/app.js")))
        assertNull(wrappedLocalPath(Uri.parse("file:///data/data/app")))
        assertNull(wrappedLocalPath(Uri.parse("https://appassets.androidplatform.net/other")))
    }
    @Test fun homeOpensWrapped() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            home.findViewById<View>(R.id.open_wrapped).performClick()
            assertEquals(WrappedActivity::class.java.name, shadowOf(home).nextStartedActivity.component?.className)
        }
    }
}
