package com.afshar.spotifysessionobserver

import java.net.URI
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ObserverUpdatesTest {
    private val digest = "a".repeat(64)

    @Test
    fun selectsNewestObserverVersionNotWindowsOrOlderApks() {
        val releases = JSONArray().put(release(12)).put(release(11))
            .put(release(25).put("tag_name", "v2.5.0")).put(release(30).put("prerelease", true))
            .put(release(31).put("draft", true))
        assertEquals(12L, selectObserverUpdate(releases, 10)?.version)
        assertNull(selectObserverUpdate(releases, 12))
    }

    @Test
    fun ignoresUnverifiableOrMisnamedAssets() {
        val release = release(12)
        val asset = release.getJSONArray("assets").getJSONObject(0)
        val releases = JSONArray().put(release)
        asset.put("digest", "sha256:invalid")
        assertNull(selectObserverUpdate(releases, 10))
        asset.put("digest", "sha256:$digest").put("browser_download_url", "https://evil.example/observer.apk")
        assertNull(selectObserverUpdate(releases, 10))
        asset.put("browser_download_url", url(12)).put("size", 65L * 1024 * 1024)
        assertNull(selectObserverUpdate(releases, 10))
        asset.put("size", 500L).put("state", "new")
        assertNull(selectObserverUpdate(releases, 10))
        asset.put("state", "uploaded")
        assertEquals(digest, selectObserverUpdate(releases, 10)?.digest)
    }

    @Test
    fun restrictsRedirectsToExactHttpsHosts() {
        assertTrue(safeReleaseUrl(URI("https://release-assets.githubusercontent.com/path?token=temporary"), DOWNLOAD_HOSTS))
        for (url in listOf("https://github.com.evil.example/a", "http://github.com/a",
                "https://github.com:8043/a", "https://user@github.com/a", "https://github.com/a#b")) {
            assertFalse(url, safeReleaseUrl(URI(url), DOWNLOAD_HOSTS))
        }
    }

    @Test
    fun rejectsWrongPackageVersionSignerAndDowngrade() {
        val app = "com.afshar.spotifyobserver"
        val key = setOf("trusted")
        assertTrue(validUpdateIdentity(app, 10, key, app, 11, key, 11))
        assertFalse(validUpdateIdentity(app, 10, key, "wrong.package", 11, key, 11))
        assertFalse(validUpdateIdentity(app, 10, key, app, 12, key, 11))
        assertFalse(validUpdateIdentity(app, 10, key, app, 9, key, 9))
        assertFalse(validUpdateIdentity(app, 10, key, app, 11, setOf("different"), 11))
        assertFalse(validUpdateIdentity(app, 10, emptySet(), app, 11, emptySet(), 11))
    }

    @Test
    fun extractsVersionAndBoundedPlainHighlightsFromSelectedRelease() {
        val next = release(17).put("name", "Spotify Observer Android 0.6.2 (build 17)")
            .put("body", """
                # Observer release
                - Omit this header's older item
                ## What’s new
                - **Real covers** for the picker
                - Read [release highlights](https://example.com)
                - Real download progress
                ## Technical details
                - Omit checksum metadata
            """.trimIndent())
        val update = requireNotNull(selectObserverUpdate(JSONArray().put(next), 16))
        assertEquals("0.6.2", update.versionName)
        assertEquals(listOf("Real covers for the picker", "Read release highlights", "Real download progress"), update.notes)
        assertEquals(emptyList<String>(), observerReleaseHighlights("Signed Observer APK. Install in place over a build signed with the same key."))
        assertEquals(5, observerReleaseHighlights((1..9).joinToString("\n") { "- Item $it" }).size)
    }

    @Test
    fun publisherCoversNeverAcceptUnreviewedLinks() {
        assertTrue(publisherPodcastCovers("https://changelog.com.evil.example/podcast/201").isEmpty())
        assertTrue(publisherPodcastCovers("https://changelog.com/podcast/999").isEmpty())
        val covers = publisherPodcastCovers("https://changelog.com/podcast/201")
        assertEquals(2, covers.size)
        assertTrue(covers.all { it.protocol == "https" && it.host == "cdn.changelog.com" })
        assertEquals(1, publisherPodcastCovers("https://changelog.com/gotime/1").size)
        assertEquals(1, publisherPodcastCovers("https://changelog.com/news/100").size)
        assertEquals(2, publisherPodcastCovers("https://podcasts.apple.com/us/podcast/id1522543116?i=1000803057279").size)
    }

    private fun release(version: Int) = JSONObject().put("tag_name", "observer-android-$version")
        .put("assets", JSONArray().put(JSONObject()
            .put("name", "spotify-observer-release.apk").put("state", "uploaded")
            .put("size", 500L).put("digest", "sha256:$digest").put("browser_download_url", url(version))))

    private fun url(version: Int) =
        "https://github.com/Afshar07/spotify-custom-mcp/releases/download/observer-android-$version/spotify-observer-release.apk"
}
