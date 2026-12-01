package com.afshar.spotifysessionobserver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle

/**
 * Receives the three Spotify media broadcasts. The receiver is registered
 * dynamically with [androidx.core.content.ContextCompat.RECEIVER_EXPORTED]
 * because the broadcasts originate in the Spotify app.
 */
class SpotifyBroadcastReceiver(
    private val onEvent: (SpotifyEvent) -> Unit,
) : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val receivedAtMs = System.currentTimeMillis()
        onEvent(
            SpotifyEventParser.parse(
                action = intent.action,
                extras = intent.extras.toMap(),
                receivedAtMs = receivedAtMs,
            ),
        )
    }
}

@Suppress("DEPRECATION") // No untyped replacement exists; extras are parsed centrally.
private fun Bundle?.toMap(): Map<String, Any?> =
    if (this == null) emptyMap() else keySet().associateWith { get(it) }
