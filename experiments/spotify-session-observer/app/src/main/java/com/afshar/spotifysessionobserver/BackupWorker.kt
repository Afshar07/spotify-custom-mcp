package com.afshar.spotifysessionobserver

import android.content.Context
import androidx.work.*
import java.io.File
import java.io.IOException

internal class BackupState(context: Context) {
    val prefs = context.getSharedPreferences("observer-backup-${BuildConfig.PROJECT_REF}", Context.MODE_PRIVATE)
    val user: String? get() = prefs.getString("user", null)
    val enabled get() = user != null
    fun receipt(owner: String, file: File) = "${BuildConfig.PROJECT_REF}/$owner/${file.name}"
    fun confirmed(file: File): Boolean {
        val hash = user?.let { prefs.getString(receipt(it, file), null) } ?: return false
        return hash == CaptureBackup.sha256(file.inputStream())
    }
}

class BackupWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val state = BackupState(applicationContext)
        val owner = state.user ?: return Result.success()
        val generation = state.prefs.getString("generation", null)
        fun current() = !isStopped && state.user == owner && state.prefs.getString("generation", null) == generation
        return try {
            val files = CaptureBackup.closedFiles(SessionFiles.sessionDirectory(applicationContext)) { activeFile }
            val pending = files.filterNot(state::confirmed)
            if (pending.isEmpty() || !current()) return Result.success()
            val refresh = state.prefs.getString("refresh", null) ?: return Result.failure()
            val session = SupabaseStorage.refresh(refresh)
            synchronized(settingsLock) {
                if (!current()) return Result.success()
                if (session.user != owner) return Result.failure()
                if (!state.prefs.edit().putString("refresh", session.refresh).commit()) return Result.retry()
            }
            val storage = SupabaseStorage(session.access)
            var needsRetry = false
            for (file in pending) {
                if (!current()) return Result.success()
                if (!file.exists() || file == activeFile) continue
                try {
                    val hash = CaptureBackup.upload(file, owner, storage)
                    if (!state.prefs.edit().putString(state.receipt(owner, file), hash).commit()) needsRetry = true
                } catch (e: IOException) {
                    needsRetry = true
                }
            }
            if (needsRetry) Result.retry() else Result.success()
        } catch (e: IOException) {
            Result.retry()
        }
    }

    companion object {
        // Service and workers run in the default app process. Process death closes every writer.
        @Volatile internal var activeFile: File? = null
        internal val settingsLock = Any()
        internal const val WORK = "observer-backup"
        internal fun schedule(context: Context) {
            if (!BackupState(context).enabled) return
            val request = OneTimeWorkRequestBuilder<BackupWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.APPEND_OR_REPLACE, request)
        }
    }
}
