package com.afshar.spotifysessionobserver

import androidx.work.WorkInfo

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
