package com.afshar.spotifysessionobserver

import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class InsightsCacheTest {
    private val owner = BackupIdentity("test-owner", "session-one")
    private val snapshot = InsightsSnapshot(
        InsightsOverview(null, null, 0, 0.0, 0, emptyMap(), emptyList()),
        InsightsFavorites(null, null, emptyList()),
    )
    private var now = 1234L
    private val cache = InsightsCache<InsightsSnapshot> { now }

    @Test fun warmReadDoesNotExtendOneHour() {
        cache.store(owner, snapshot)
        now += 60 * 60 * 1000L - 1
        assertSame(snapshot, cache.fresh(owner))
        now += 1
        assertNull(cache.fresh(owner))
    }

    @Test fun successfulRefreshReplacesWholeSnapshotAndRenewsTtl() {
        cache.store(owner, snapshot)
        now += 59 * 60 * 1000L
        val updated = snapshot.copy(overview = snapshot.overview.copy(musicRecords = 9))
        cache.store(owner, updated)
        now += 59 * 60 * 1000L
        assertSame(updated, cache.fresh(owner))
        now += 60 * 1000L
        assertNull(cache.fresh(owner))
    }

    @Test fun cacheCannotCrossSignInGenerationsOrAccountChanges() {
        cache.store(owner, snapshot)
        assertNull(cache.fresh(owner.copy(generation = "re-authenticated")))
        assertNull(cache.fresh(owner))

        cache.store(owner, snapshot)
        assertNull(cache.fresh(BackupIdentity("different-test-owner", owner.generation)))
        assertNull(cache.fresh(owner))
    }

    @Test fun signOutAndAccessLossEraseSnapshot() {
        cache.store(owner, snapshot)
        cache.retain(null)
        assertNull(cache.fresh(owner))

        cache.store(owner, snapshot)
        cache.invalidate(owner)
        assertNull(cache.fresh(owner))
    }
}
