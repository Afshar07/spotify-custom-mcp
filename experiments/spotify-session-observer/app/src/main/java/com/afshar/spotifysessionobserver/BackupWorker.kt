package com.afshar.spotifysessionobserver

import android.content.Context
import androidx.core.content.ContextCompat
import androidx.work.*
import java.io.File
import java.io.IOException
import java.util.UUID

internal class BackupState(context: Context) {
    val prefs = context.getSharedPreferences("observer-backup-${BuildConfig.PROJECT_REF}", Context.MODE_PRIVATE)
    val user: String? get() = prefs.getString("user", null)
    val enabled get() = user != null
    fun recordFailure(action: SyncFailure.Action) {
        val edit = prefs.edit().putString("status", action.message)
        if (action != SyncFailure.Action.RETRY) edit.putString("paused", action.name)
        edit.apply()
    }

    fun acceptSession(session: AuthSession, expectedGeneration: String?): Boolean = synchronized(BackupWorker.settingsLock) {
        if (prefs.getString("generation", null) != expectedGeneration || (enabled && session.user != user)) {
            return@synchronized false
        }
        prefs.edit().putString("user", session.user).putString("refresh", session.refresh)
            .putString("generation", java.util.UUID.randomUUID().toString()).remove("paused")
            .putString("status", "Waiting for sync.").apply()
        true
    }

    fun canPrune(file: File) = !enabled || confirmed(file)

    fun receipt(owner: String, file: File) = "${BuildConfig.PROJECT_REF}/$owner/${file.name}"
    fun confirmed(file: File): Boolean {
        val hash = user?.let { prefs.getString(receipt(it, file), null) } ?: return false
        return hash == CaptureBackup.sha256(file.inputStream())
    }
}

class BackupWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    // A replacement may start before Android has stopped the previous Worker.
    // The existing upload may finish and save its receipt, but never overlaps the new scan.
    override fun doWork(): Result = synchronized(uploadLock) { runBackup() }

    private fun runBackup(): Result {
        val state = BackupState(applicationContext)
        val owner = state.user ?: return Result.success()
        val generation = state.prefs.getString("generation", null)
        fun current() = !isStopped && state.user == owner && state.prefs.getString("generation", null) == generation
        if (!current() || state.prefs.contains("paused")) return Result.success()
        fun status(message: String) {
            synchronized(settingsLock) {
                if (current()) state.prefs.edit().putString("status", message).apply()
            }
        }
        return try {
            val files = CaptureBackup.closedFiles(SessionFiles.sessionDirectory(applicationContext)) { activeFile }
            val pending = files.filterNot(state::confirmed)
            if (!current()) return Result.success()
            if (pending.isEmpty()) {
                status(COMPLETE_STATUS)
                return Result.success()
            }
            status("Syncing closed captures.")
            var lastPercent = -1
            var verified = 0
            fun publishProgress() {
                val progress = SyncProgress(verified, pending.size)
                if (progress.percent == lastPercent) return
                lastPercent = progress.percent
                setProgressAsync(progress.toData())
            }
            publishProgress()
            val session = BackupSessions.refresh(state, BackupIdentity(owner, generation), ::current)
                ?: return Result.success()
            val storage = SupabaseStorage(session.access)
            var failure: IOException? = null
            for (file in pending) {
                if (!current()) return Result.success()
                if (!file.exists() || file == activeFile) continue
                try {
                    val hash = CaptureBackup.upload(file, owner, storage)
                    if (!state.prefs.edit().putString(state.receipt(owner, file), hash).commit()) throw IOException("Cannot save verification receipt")
                    if (!current()) return Result.success()
                    verified++
                    publishProgress()
                } catch (e: IOException) {
                    if (e is SyncFailure && e.action != SyncFailure.Action.RETRY) throw e
                    failure = e
                }
            }
            failure?.let { throw it }
            status(COMPLETE_STATUS)
            Result.success()
        } catch (e: IOException) {
            val action = SyncFailure.after(e, runAttemptCount)
            synchronized(settingsLock) {
                if (!current()) return Result.success()
                state.recordFailure(action)
            }
            if (action == SyncFailure.Action.RETRY) Result.retry() else Result.success()
        }
    }

    companion object {
        // Service and workers run in the default app process. Process death closes every writer.
        @Volatile internal var activeFile: File? = null
        internal val settingsLock = Any()
        private val uploadLock = Any()
        // Restart requests are checked on main, including across Activity recreation.
        private var replacementFor: UUID? = null
        internal const val WORK = "observer-backup"
        internal const val COMPLETE_STATUS = "All closed captures are backed up."
        internal fun schedule(context: Context) {
            val state = BackupState(context)
            if (!state.enabled || state.prefs.contains("paused")) return
            WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.APPEND_OR_REPLACE, request())
        }

        internal fun retryNow(context: Context, expectedId: UUID, onComplete: (error: Boolean) -> Unit) {
            val app = context.applicationContext
            val executor = ContextCompat.getMainExecutor(app)
            val manager = WorkManager.getInstance(app)
            val identity = BackupIdentity.read(BackupState(app))
            if (identity == null) {
                onComplete(false)
                return
            }
            val work = manager.getWorkInfosForUniqueWork(WORK)
            work.addListener({
                val replacement = runCatching {
                    val items = work.get() // The future has already completed.
                    synchronized(settingsLock) {
                        val state = BackupState(app)
                        if (!identity.matches(state) || state.prefs.contains("paused") ||
                            pendingBackupRetry(items)?.id != expectedId || replacementFor == expectedId
                        ) {
                            null
                        } else {
                            // Each execution scans all closed files, so replacing blocked
                            // successors doesn't lose work. Verified receipts still win.
                            manager.enqueueUniqueWork(WORK, ExistingWorkPolicy.REPLACE, request()).result.also {
                                replacementFor = expectedId
                            }
                        }
                    }
                }
                val result = replacement.getOrNull()
                if (result == null) onComplete(replacement.isFailure) else {
                    result.addListener({
                        val failed = runCatching { result.get() }.isFailure
                        if (failed && replacementFor == expectedId) replacementFor = null
                        onComplete(failed)
                    }, executor)
                }
            }, executor)
        }

        private fun request() = OneTimeWorkRequestBuilder<BackupWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
    }
}
