package com.afshar.spotifysessionobserver;

import java.io.IOException;
import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class SyncFailureTest {
    @Test public void distinguishesCredentialsFromStorageConfiguration() {
        assertEquals(SyncFailure.Action.SIGN_IN, SyncFailure.after(SyncFailure.http(400, true), 0));
        assertEquals(SyncFailure.Action.SIGN_IN, SyncFailure.after(SyncFailure.http(401, false), 0));
        assertEquals(SyncFailure.Action.CONFIGURE, SyncFailure.after(SyncFailure.http(403, false), 0));
        assertEquals(SyncFailure.Action.CONFIGURE, SyncFailure.after(SyncFailure.http(404, false), 4));
    }

    @Test public void transientErrorsStopAfterFiveAttempts() {
        for (IOException error : new IOException[]{new IOException(), SyncFailure.http(429, true), SyncFailure.http(503, false)}) {
            for (int previous = 0; previous < 4; previous++)
                assertEquals(SyncFailure.Action.RETRY, SyncFailure.after(error, previous));
            assertEquals(SyncFailure.Action.EXHAUSTED, SyncFailure.after(error, 4));
        }
    }
}
