package com.afshar.spotifysessionobserver

import androidx.work.WorkInfo.State
import org.junit.Assert.assertEquals
import org.junit.Test

class BackupStatusTest {
    @Test fun queuedJobOverridesAnEarlierCompletedJob() {
        assertEquals(BackupStage.QUEUED, backupStage(true, true, false, listOf(State.SUCCEEDED, State.ENQUEUED), false))
    }

    @Test fun runningJobOverridesQueuedWorkAndStaleRetryStatus() {
        assertEquals(BackupStage.SYNCING, backupStage(true, true, false, listOf(State.RUNNING, State.BLOCKED), true))
    }

    @Test fun delayedRetryIsNotReportedAsSynced() {
        assertEquals(BackupStage.RETRYING, backupStage(true, true, false, listOf(State.ENQUEUED), true))
    }

    @Test fun pausedOrDisabledBackupOverridesOldWork() {
        val running = listOf(State.RUNNING)
        assertEquals(BackupStage.PAUSED, backupStage(true, true, true, running, false))
        assertEquals(BackupStage.OFF, backupStage(true, false, false, running, false))
        assertEquals(BackupStage.UNAVAILABLE, backupStage(false, false, false, emptyList(), false))
    }

    @Test fun finishedWorkAllowsTheLastResultToBeDisplayed() {
        assertEquals(BackupStage.IDLE, backupStage(true, true, false, listOf(State.SUCCEEDED), false))
    }
}
