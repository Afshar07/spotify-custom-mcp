package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.text.InputType
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.work.WorkManager
import java.util.UUID

internal fun showBackupSettings(activity: Activity, reauthenticate: Boolean = false) {
    val state = BackupState(activity)
    val dialog = AlertDialog.Builder(activity).setTitle("Capture backup")
    val owner = state.user
    val generation = state.prefs.getString("generation", null)
    if (owner != null && !reauthenticate) {
        val status = state.prefs.getString("status", "Waiting for sync.")
        dialog.setMessage("$status Pending captures stay protected while backup is on. Turning backup off restores normal retention.")
            .setNeutralButton("Sign in again") { _, _ -> showBackupSettings(activity, true) }
            .setPositiveButton("Turn off") { _, _ ->
                synchronized(BackupWorker.settingsLock) {
                    state.prefs.edit().remove("user").remove("refresh").remove("generation").remove("status").remove("paused").commit()
                    WorkManager.getInstance(activity).cancelUniqueWork(BackupWorker.WORK)
                }
            }.setNegativeButton("Close", null).show()
        return
    }
    if (BuildConfig.PROJECT_REF.isBlank() || BuildConfig.PUBLISHABLE_KEY.isBlank()) {
        dialog.setMessage("Backup is off. Complete the manual restore check and configure this build as described in the Observer README.")
            .setPositiveButton("Close", null).show()
        return
    }
    val email = EditText(activity).apply {
        hint = "Supabase email"
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
    }
    val password = EditText(activity).apply {
        hint = "Password"
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
    }
    val inputs = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        addView(email)
        addView(password)
    }
    dialog.setMessage(if (reauthenticate) "Sign in with the original backup account. Pending captures remain protected." else "Enable only after verifying a manual restore. All existing and future closed captures, including interrupted recordings, will sync to this account.")
        .setView(inputs).setNegativeButton("Cancel", null)
        .setPositiveButton(if (reauthenticate) "Sign in again" else "Enable backup") { _, _ ->
            val address = email.text.toString().trim()
            val secret = password.text.toString()
            Thread {
                val result = runCatching { SupabaseStorage.signIn(address, secret) }
                activity.runOnUiThread {
                    if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                    val session = result.getOrNull()
                    if (state.prefs.getString("generation", null) != generation) return@runOnUiThread
                    if (session != null && (owner == null || session.user == owner)) {
                        synchronized(BackupWorker.settingsLock) {
                            state.prefs.edit().putString("user", session.user).putString("refresh", session.refresh)
                                .putString("generation", UUID.randomUUID().toString()).remove("paused")
                                .putString("status", "Waiting for sync.").apply()
                        }
                        BackupWorker.schedule(activity)
                    } else {
                        Toast.makeText(activity, "Sign-in failed. Use the original account and check the connection.", Toast.LENGTH_LONG).show()
                    }
                }
            }.start()
        }.show()
}
