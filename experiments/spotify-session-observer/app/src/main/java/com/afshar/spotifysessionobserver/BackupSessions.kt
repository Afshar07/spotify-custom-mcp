package com.afshar.spotifysessionobserver

import java.io.IOException

internal data class BackupIdentity(val user: String, val generation: String?) {
    fun matches(state: BackupState): Boolean = state.user == user &&
        state.prefs.getString("generation", null) == generation

    companion object {
        fun read(state: BackupState): BackupIdentity? = synchronized(BackupWorker.settingsLock) {
            state.user?.let { BackupIdentity(it, state.prefs.getString("generation", null)) }
        }
    }
}

/** History and WorkManager must not rotate the same refresh token concurrently. */
internal object BackupSessions {
    private val refreshLock = Any()

    fun refresh(state: BackupState, identity: BackupIdentity, active: () -> Boolean): AuthSession? =
        synchronized(refreshLock) {
            val token = synchronized(BackupWorker.settingsLock) {
                if (!active() || !identity.matches(state)) return null
                state.prefs.getString("refresh", null) ?: throw SyncFailure(SyncFailure.Action.SIGN_IN)
            }
            val session = SupabaseStorage.refresh(token)
            synchronized(BackupWorker.settingsLock) {
                if (!identity.matches(state)) return null
                if (session.user != identity.user) throw SyncFailure(SyncFailure.Action.SIGN_IN)
                // Persist even if a Worker stopped while HTTP was in flight: the server rotated it.
                if (!state.prefs.edit().putString("refresh", session.refresh).commit()) throw IOException("Cannot save refreshed session")
                if (active()) session else null
            }
        }
}
