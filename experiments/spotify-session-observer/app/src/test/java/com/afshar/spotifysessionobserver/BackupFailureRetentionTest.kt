package com.afshar.spotifysessionobserver

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class BackupFailureRetentionTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun terminalFailuresKeepTheOwnerAndPendingCaptureAcrossRestart() {
        val context = RuntimeEnvironment.getApplication()
        val state = BackupState(context)
        state.prefs.edit().putString("user", "original").apply()
        val pending = temp.newFile("pending.ndjson").apply { writeText("synthetic"); setLastModified(1) }
        for (action in listOf(SyncFailure.Action.SIGN_IN, SyncFailure.Action.CONFIGURE, SyncFailure.Action.EXHAUSTED)) {
            state.recordFailure(action)
            val reopened = BackupState(context)
            assertEquals("original", reopened.user)
            assertEquals(action.name, reopened.prefs.getString("paused", null))
            assertEquals(0, SessionRetention.prune(temp.root, System.currentTimeMillis(), maxTotalBytes = 0, canDelete = reopened::canPrune))
            assertTrue(pending.exists())
        }
        assertFalse(state.acceptSession(AuthSession("other", "test", "test"), null))
        assertTrue(state.prefs.contains("paused"))
        assertFalse(state.canPrune(pending))
        assertTrue(state.acceptSession(AuthSession("original", "test", "test"), null))
        assertFalse(state.prefs.contains("paused"))
        assertTrue(state.enabled)
        assertFalse(state.canPrune(pending))
    }
}
