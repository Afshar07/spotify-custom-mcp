package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.Button
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.Executors

internal class ObserverUpdateUi(private val activity: Activity, private val button: Button) {
    private val worker = Executors.newSingleThreadExecutor()
    private val updates = ObserverUpdates(activity.applicationContext)
    private var dialog: AlertDialog? = null
    private var updateDialog: ObserverUpdateDialog? = null
    private var pendingUpdate: ObserverUpdate? = null
    private var pendingApk: File? = null
    private var downloadState: ObserverDownloadState = ObserverDownloadState.Offer
    private var busy = false
    private var resumed = false
    private var showUpdateOnResume = false
    private var installOnResume = false

    init {
        button.setOnClickListener {
            when {
                pendingApk?.isFile == true -> install()
                else -> check()
            }
        }
    }

    private fun check() {
        if (busy) return
        setBusy(true, R.string.update_checking)
        worker.execute {
            try {
                val update = updates.check()
                post {
                    setBusy(false)
                    if (update == null) {
                        pendingUpdate = null
                        message(R.string.update_current)
                    } else {
                        pendingUpdate = update
                        downloadState = ObserverDownloadState.Offer
                        if (resumed) showUpdate() else showUpdateOnResume = true
                    }
                }
            } catch (_: Exception) {
                post {
                    setBusy(false)
                    message(R.string.update_failed)
                }
            }
        }
    }

    private fun showUpdate() {
        val update = pendingUpdate ?: return
        if (updateDialog != null) return
        val view = ObserverUpdateDialog(activity, update, {
            if (pendingApk?.isFile == true) install() else download()
        }, { updateDialog = null })
        updateDialog = view
        view.render(downloadState)
        view.show()
    }

    private fun download() {
        val update = pendingUpdate ?: return
        if (busy) return
        setBusy(true, R.string.update_downloading)
        updateState(ObserverDownloadState.Downloading(0))
        worker.execute {
            try {
                val apk = updates.download(update) { percent ->
                    post { updateState(if (percent < 100) ObserverDownloadState.Downloading(percent)
                        else ObserverDownloadState.Verifying) }
                }
                post {
                    pendingApk = apk
                    setBusy(false)
                    updateState(ObserverDownloadState.Ready)
                }
            } catch (_: Exception) {
                post {
                    setBusy(false)
                    updateState(ObserverDownloadState.Failed)
                }
            }
        }
    }

    private fun updateState(state: ObserverDownloadState) {
        downloadState = state
        updateDialog?.render(state)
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
        if (showUpdateOnResume) {
            showUpdateOnResume = false
            showUpdate()
        }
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
        updateDialog?.dismiss()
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
