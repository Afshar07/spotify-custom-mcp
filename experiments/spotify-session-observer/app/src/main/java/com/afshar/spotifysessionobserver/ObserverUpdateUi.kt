package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.Button
import android.widget.ProgressBar
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.Executors

internal class ObserverUpdateUi(private val activity: Activity, private val button: Button) {
    private val worker = Executors.newSingleThreadExecutor()
    private val updates = ObserverUpdates(activity.applicationContext)
    private var dialog: AlertDialog? = null
    private var pendingApk: File? = null
    private var busy = false
    private var resumed = false
    private var installOnResume = false

    init {
        button.setOnClickListener {
            if (pendingApk?.isFile == true) install() else check()
        }
    }

    private fun check() {
        if (busy) return
        setBusy(true, R.string.update_checking)
        worker.execute {
            try {
                val update = updates.check()
                if (update == null) {
                    post {
                        setBusy(false)
                        message(R.string.update_current)
                    }
                } else {
                    post { if (resumed) showDownloadProgress() }
                    val apk = updates.download(update) { percent ->
                        post { updateProgress(percent) }
                    }
                    post {
                        dialog?.dismiss()
                        dialog = null
                        pendingApk = apk
                        setBusy(false)
                        if (resumed) install() else installOnResume = true
                    }
                }
            } catch (_: Exception) {
                post {
                    dialog?.dismiss()
                    dialog = null
                    setBusy(false)
                    message(R.string.update_failed)
                }
            }
        }
    }

    private fun showDownloadProgress() {
        dialog = AlertDialog.Builder(activity)
            .setTitle(R.string.update_downloading)
            .setMessage(activity.getString(R.string.update_percent, 0))
            .setView(ProgressBar(activity).apply { isIndeterminate = true })
            .setCancelable(false)
            .show()
    }

    private fun updateProgress(percent: Int) {
        val label = activity.getString(R.string.update_percent, percent)
        dialog?.setMessage(label)
        button.text = label
    }

    private fun install() {
        val file = pendingApk?.takeIf { it.isFile } ?: return
        if (!ObserverService.isCaptureStopped(activity)) {
            message(R.string.update_stop_first)
            return
        }
        try {
            if (!activity.packageManager.canRequestPackageInstalls()) {
                dialog = AlertDialog.Builder(activity)
                    .setMessage(R.string.update_permission)
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.update_open_settings) { _, _ ->
                        try {
                            @Suppress("DEPRECATION")
                            activity.startActivityForResult(
                                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.fromParts("package", activity.packageName, null)),
                                INSTALL_PERMISSION,
                            )
                        } catch (_: Exception) {
                            message(R.string.update_installer_failed)
                        }
                    }.show()
                return
            }
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
            activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
        } catch (_: Exception) {
            message(R.string.update_installer_failed)
        }
    }

    fun onActivityResult(requestCode: Int) {
        if (requestCode == INSTALL_PERMISSION && activity.packageManager.canRequestPackageInstalls()) {
            installOnResume = true
            if (resumed) onResume()
        }
    }

    fun onResume() {
        resumed = true
        if (installOnResume) {
            installOnResume = false
            install()
        }
    }

    fun onPause() {
        resumed = false
    }

    fun onDestroy() {
        worker.shutdownNow()
        dialog?.dismiss()
    }

    private fun setBusy(value: Boolean, label: Int? = null) {
        busy = value
        button.isEnabled = !value
        button.setText(label ?: if (pendingApk?.isFile == true) R.string.update_install else R.string.update_check)
    }

    private fun message(text: Int) {
        if (!resumed) {
            android.widget.Toast.makeText(activity, text, android.widget.Toast.LENGTH_LONG).show()
            return
        }
        dialog = AlertDialog.Builder(activity).setMessage(text).setPositiveButton(android.R.string.ok, null).show()
    }

    private fun post(action: () -> Unit) = activity.runOnUiThread {
        if (!activity.isFinishing && !activity.isDestroyed) action()
    }

    private companion object {
        const val INSTALL_PERMISSION = 532
    }
}
