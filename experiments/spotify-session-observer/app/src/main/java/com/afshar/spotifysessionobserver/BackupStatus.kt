package com.afshar.spotifysessionobserver

import androidx.work.Data
import androidx.work.WorkInfo
import androidx.work.workDataOf

internal enum class BackupStage { UNAVAILABLE, OFF, PAUSED, SYNCING, RETRYING, QUEUED, IDLE }

internal fun backupStage(
    configured: Boolean,
    enabled: Boolean,
    paused: Boolean,
    work: List<WorkInfo.State>,
    retrying: Boolean,
): BackupStage = when {
    !configured -> BackupStage.UNAVAILABLE
    !enabled -> BackupStage.OFF
    paused -> BackupStage.PAUSED
    WorkInfo.State.RUNNING in work -> BackupStage.SYNCING
    work.any { it == WorkInfo.State.ENQUEUED || it == WorkInfo.State.BLOCKED } ->
        if (retrying) BackupStage.RETRYING else BackupStage.QUEUED
    else -> BackupStage.IDLE
}

/** Counts only files whose downloaded checksum and local receipt have been verified. */
internal data class SyncProgress(val verified: Int, val total: Int) {
    val percent: Int get() = (verified.toLong() * 100 / total).toInt()
    fun toData(): Data = workDataOf(VERIFIED to verified, TOTAL to total)
}

internal fun readSyncProgress(data: Data): SyncProgress? {
    val verified = data.getInt(VERIFIED, -1)
    val total = data.getInt(TOTAL, 0)
    return if (total > 0 && verified in 0..total) SyncProgress(verified, total) else null
}

private const val VERIFIED = "verified_captures"
private const val TOTAL = "pending_captures"

/** A successor blocked behind another job isn't the backed-off work. */
internal fun pendingBackupRetry(work: List<WorkInfo>): WorkInfo? {
    if (work.any { it.state == WorkInfo.State.RUNNING }) return null
    return work.firstOrNull { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount > 0 }
}
