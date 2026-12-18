package com.afshar.spotifysessionobserver

import android.content.Context
import android.net.ConnectivityManager
import android.os.Looper
import androidx.work.Configuration
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

class RetryFixtureWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = Result.retry()
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class BackupRetrySmokeTest {
    @Test fun queuedRetryIsReplacedByOneFreshNetworkConstrainedJob() {
        val app = RuntimeEnvironment.getApplication()
        // The fixture can run offline. The replacement must wait for a connection.
        shadowOf(app.getSystemService(ConnectivityManager::class.java)).setActiveNetworkInfo(null)
        val manager = runCatching { WorkManager.getInstance(app) }.getOrElse {
            WorkManager.initialize(app, Configuration.Builder().build())
            WorkManager.getInstance(app)
        }
        val state = BackupState(app)
        state.prefs.edit().putString("user", "fixture").putString("generation", "fixture").apply()
        try {
            val job = OneTimeWorkRequestBuilder<RetryFixtureWorker>().build()
            manager.enqueueUniqueWork(BackupWorker.WORK, ExistingWorkPolicy.REPLACE, job).result.get(5, TimeUnit.SECONDS)
            fun work() = manager.getWorkInfosForUniqueWork(BackupWorker.WORK).get(5, TimeUnit.SECONDS)
            fun await(condition: () -> Boolean) {
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
                while (System.nanoTime() < deadline) {
                    shadowOf(Looper.getMainLooper()).idle()
                    if (condition()) return
                    Thread.sleep(25)
                }
                fail("Timed out waiting for WorkManager: ${work()}")
            }
            await { pendingBackupRetry(work())?.id == job.id }
            var completed = 0
            repeat(2) {
                BackupWorker.retryNow(app, job.id) { error ->
                    assertFalse(error)
                    completed++
                }
            }
            await { completed == 2 }
            val fresh = work().single { it.state != WorkInfo.State.CANCELLED }
            assertNotEquals(job.id, fresh.id)
            assertTrue(fresh.tags.contains(BackupWorker::class.java.name))
            assertEquals(androidx.work.NetworkType.CONNECTED, fresh.constraints.requiredNetworkType)
        } finally {
            manager.cancelUniqueWork(BackupWorker.WORK).result.get(5, TimeUnit.SECONDS)
            state.prefs.edit().clear().apply()
        }
    }
}
