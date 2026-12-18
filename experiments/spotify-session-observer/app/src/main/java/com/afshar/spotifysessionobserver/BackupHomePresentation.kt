package com.afshar.spotifysessionobserver

import android.content.res.Resources

/** Home only exposes actions that are valid for the current backup state. */
internal enum class BackupHomeAction { SET_UP, SIGN_IN, SYNC, RETRY }

internal data class BackupHomePresentation(
    val content: HomeCardContent,
    val action: BackupHomeAction?,
)

internal fun backupHomePresentation(
    resources: Resources,
    stage: BackupStage,
    backedUp: Boolean,
    paused: String?,
    progress: SyncProgress?,
    submitting: Boolean,
): BackupHomePresentation {
    val title = when (stage) {
        BackupStage.UNAVAILABLE -> R.string.backup_unavailable_title
        BackupStage.OFF -> R.string.backup_off_title
        BackupStage.QUEUED -> R.string.backup_queued_title
        BackupStage.SYNCING -> R.string.backup_syncing_title
        BackupStage.RETRYING -> R.string.backup_retrying_title
        BackupStage.PAUSED -> R.string.backup_paused_title
        BackupStage.IDLE -> if (backedUp) R.string.backup_up_to_date else R.string.backup_ready_title
    }
    val detail = when (stage) {
        BackupStage.UNAVAILABLE -> resources.getString(R.string.backup_unavailable)
        BackupStage.OFF -> resources.getString(R.string.backup_off)
        BackupStage.QUEUED -> resources.getString(R.string.backup_queued)
        BackupStage.SYNCING -> progress?.let { resources.getString(R.string.backup_verified, it.verified, it.total) }
            ?: resources.getString(R.string.backup_preparing)
        BackupStage.RETRYING -> resources.getString(R.string.backup_retrying)
        BackupStage.PAUSED -> resources.getString(when (paused) {
            SyncFailure.Action.SIGN_IN.name -> R.string.backup_expired
            SyncFailure.Action.EXHAUSTED.name -> R.string.backup_check_connection
            else -> R.string.backup_paused
        })
        BackupStage.IDLE -> if (backedUp) null else resources.getString(R.string.backup_waiting)
    }
    val action = when (stage) {
        BackupStage.OFF -> BackupHomeAction.SET_UP
        BackupStage.RETRYING -> BackupHomeAction.RETRY
        BackupStage.PAUSED -> if (paused == SyncFailure.Action.SIGN_IN.name) BackupHomeAction.SIGN_IN else BackupHomeAction.SYNC
        BackupStage.IDLE -> if (backedUp) null else BackupHomeAction.SYNC
        else -> null
    }
    val actionLabel = when (action) {
        BackupHomeAction.SET_UP -> R.string.backup_setup
        BackupHomeAction.SIGN_IN -> R.string.backup_sign_in
        BackupHomeAction.SYNC -> R.string.backup_sync_now
        BackupHomeAction.RETRY -> R.string.backup_retry_now
        null -> null
    }
    val warning = stage == BackupStage.PAUSED
    return BackupHomePresentation(
        HomeCardContent(
            label = resources.getString(R.string.backup_card_label),
            title = resources.getString(title),
            detail = detail,
            icon = when {
                warning -> R.drawable.ic_observer_warning
                backedUp -> R.drawable.ic_observer_check
                else -> R.drawable.ic_observer_cloud
            },
            action = actionLabel?.let { resources.getString(it) },
            actionEnabled = !submitting,
            progress = if (stage == BackupStage.SYNCING) progress?.percent else null,
            warning = warning,
            muted = stage == BackupStage.OFF || stage == BackupStage.UNAVAILABLE,
        ),
        action,
    )
}
