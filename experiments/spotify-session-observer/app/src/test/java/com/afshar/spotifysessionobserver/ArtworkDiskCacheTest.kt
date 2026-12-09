package com.afshar.spotifysessionobserver

import java.io.File
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ArtworkDiskCacheTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun coverPersistsAcrossInstancesWithoutWritingTheItemUrl() {
        val dir = folder.newFolder()
        val cover = byteArrayOf(1, 2, 3)
        val link = "https://open.spotify.com/track/0000000000000000000001"
        ArtworkDiskCache(dir).write(link, cover)
        assertArrayEquals(cover, ArtworkDiskCache(dir).read(link))
        assertTrue(dir.listFiles()!!.single().name.matches(Regex("[A-Za-z0-9_-]{43}\\.cover")))
        assertNull(ArtworkDiskCache(dir).read(link.replace("track", "episode")))
    }

    @Test fun cacheReadDoesNotExtendTheFixedExpiryAndRemovesExpiredBytes() {
        val dir = folder.newFolder()
        var now = 100_000L
        val cache = ArtworkDiskCache(dir, now = { now }, ttlMs = 10L)
        cache.write("first", byteArrayOf(1))
        now += 9
        assertArrayEquals(byteArrayOf(1), cache.read("first"))
        now++
        assertNull(cache.read("first"))
        assertTrue(dir.listFiles()!!.isEmpty())
    }

    @Test fun byteBudgetKeepsNewestEntriesAcrossCacheInstances() {
        val dir = folder.newFolder()
        var now = 100_000L
        val cache = ArtworkDiskCache(dir, now = { now }, maxBytes = 5)
        cache.write("first", byteArrayOf(1, 1, 1))
        now++
        cache.write("second", byteArrayOf(2, 2, 2))
        val reopened = ArtworkDiskCache(dir, now = { now }, maxBytes = 5)
        assertNull(reopened.read("first"))
        assertArrayEquals(byteArrayOf(2, 2, 2), reopened.read("second"))
        assertEquals(3L, dir.listFiles()!!.sumOf(File::length))
    }

    @Test fun entryBudgetKeepsNewestFilesAndOversizeWritesAreIgnored() {
        val dir = folder.newFolder()
        var now = 100_000L
        val cache = ArtworkDiskCache(dir, now = { now }, maxEntries = 1)
        cache.write("first", byteArrayOf(1))
        now++
        cache.write("second", byteArrayOf(2))
        now++
        cache.write("oversize", ByteArray(MAX_ARTWORK_BYTES + 1))
        cache.write("empty", byteArrayOf())
        assertNull(cache.read("first"))
        assertArrayEquals(byteArrayOf(2), cache.read("second"))
        assertNull(cache.read("oversize"))
        assertNull(cache.read("empty"))
        assertEquals(1, dir.listFiles()!!.size)
    }

    @Test fun firstUsePrunesOrphanTempFilesAndCorruptSizeEntries() {
        val dir = folder.newFolder()
        val source = ArtworkDiskCache(dir)
        source.write("first", byteArrayOf(1))
        dir.listFiles()!!.single().writeBytes(ByteArray(MAX_ARTWORK_BYTES + 1))
        File(dir, "orphan.tmp").writeText("incomplete")
        assertNull(ArtworkDiskCache(dir).read("first"))
        assertTrue(dir.listFiles()!!.isEmpty())
    }
}
