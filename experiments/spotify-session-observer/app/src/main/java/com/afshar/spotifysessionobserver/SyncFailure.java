package com.afshar.spotifysessionobserver;

import java.io.IOException;

final class SyncFailure extends IOException {
    enum Action {
        RETRY("Connection or local I/O failed. Retrying automatically."),
        EXHAUSTED("Retries exhausted. Check connectivity and storage space, then choose Sync now."),
        SIGN_IN("Session expired. Sign in again with the same account."),
        CONFIGURE("Sync paused. Check the bucket, access policies and project settings, then choose Sync now.");

        final String message;
        Action(String message) { this.message = message; }
    }

    final Action action;
    SyncFailure(Action action) {
        super(action.message);
        this.action = action;
    }

    static SyncFailure http(int code, boolean tokenEndpoint) {
        if (code == 408 || code == 429 || code >= 500) return new SyncFailure(Action.RETRY);
        if (code == 401 || (tokenEndpoint && (code == 400 || code == 403 || code == 422)))
            return new SyncFailure(Action.SIGN_IN);
        return new SyncFailure(Action.CONFIGURE);
    }

    static Action after(IOException failure, int previousAttempts) {
        Action action = failure instanceof SyncFailure ? ((SyncFailure) failure).action : Action.RETRY;
        return action == Action.RETRY && previousAttempts >= 4 ? Action.EXHAUSTED : action;
    }
}
