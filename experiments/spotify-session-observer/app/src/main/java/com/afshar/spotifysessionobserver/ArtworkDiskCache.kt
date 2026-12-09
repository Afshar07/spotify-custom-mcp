package com.afshar.spotifysessionobserver

import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64

internal const val MAX_ARTWORK_BYTES = 600 * 1024

/**
 * Disposable cover thumbnails only, inside Android's excluded-from-backup cache directory.
 * No URI, Spotify response metadata, or account data is written to the cache.
 */
internal class ArtworkDiskCache(
    private val directory: File,
    private val now: () -> Long = System::currentTimeMillis,
    private val ttlMs: Long = 24 * 60 * 60 * 1000L,
    private val maxBytes: Long = 8 * 1024 * 1024L,
    private val maxEntries: Int = 80,
) {
    private var pruned = false

    @Throws(IOException::class)
    fun read(link: String): ByteArray? = synchronized(diskLock) {
        if (!pruned) {
            prune()
            pruned = true
        }
        val file = fileFor(link)
        if (!file.isFile) return@synchronized null
        if (!fresh(file) || !isBounded(file)) {
            file.delete()
            return@synchronized null
        }
        file.inputStream().use { it.readBounded(MAX_ARTWORK_BYTES) }
    }

    @Throws(IOException::class)
    fun write(link: String, bytes: ByteArray): Unit = synchronized(diskLock) {
        if (bytes.isEmpty() || bytes.size > MAX_ARTWORK_BYTES || bytes.size.toLong() > maxBytes) return@synchronized
        if (!directory.isDirectory && !directory.mkdirs()) return@synchronized
        val temp = File.createTempFile("cover-", ".tmp", directory)
        try {
            temp.writeBytes(bytes)
            if (temp.setLastModified(now()) && temp.renameTo(fileFor(link))) {
                prune()
                pruned = true
            }
        } finally {
            temp.delete()
        }
    }

    fun remove(link: String) {
        synchronized(diskLock) { fileFor(link).delete() }
    }

    private fun fileFor(link: String): File {
        val hash = MessageDigest.getInstance("SHA-256").digest(link.toByteArray(Charsets.UTF_8))
        return File(directory, Base64.getUrlEncoder().withoutPadding().encodeToString(hash) + ".cover")
    }

    private fun fresh(file: File): Boolean = (now() - file.lastModified()) in 0 until ttlMs

    private fun isBounded(file: File): Boolean = file.length() in 1..MAX_ARTWORK_BYTES.toLong()

    private fun prune() {
        // Only this class owns the versioned directory. The lock also protects temp files
        // while different activities hold separate instances of this cache.
        val entries = directory.listFiles() ?: return
        val freshEntries = entries.filter {
            val keep = it.isFile && it.extension == "cover" && isBounded(it) && fresh(it)
            if (!keep && it.isFile) it.delete()
            keep
        }
        var used = 0L
        var count = 0
        for (file in freshEntries.sortedWith(compareByDescending<File> { it.lastModified() }.thenBy { it.name })) {
            if (count < maxEntries && used + file.length() <= maxBytes) {
                used += file.length()
                count++
            } else {
                file.delete()
            }
        }
    }

    private companion object {
        val diskLock = Any()
    }
}
