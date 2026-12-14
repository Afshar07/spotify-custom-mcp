package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.Dialog
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.text.format.Formatter
import android.view.View
import android.view.Window
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView

internal class ObserverUpdateDialog(
    activity: Activity,
    update: ObserverUpdate,
    primaryAction: () -> Unit,
    dismissed: () -> Unit,
) {
    private val dialog = Dialog(activity)
    internal val content: View = activity.layoutInflater.inflate(R.layout.dialog_observer_update, null)
    private val meter = content.findViewById<ProgressBar>(R.id.update_transfer_bar)
    private val work = content.findViewById<View>(R.id.update_transfer)
    private val label = content.findViewById<TextView>(R.id.update_transfer_label)
    private val action = content.findViewById<Button>(R.id.update_sheet_primary)
    private val later = content.findViewById<Button>(R.id.update_sheet_later)
    private val width = minOf(
        activity.resources.displayMetrics.widthPixels - dp(activity, 32),
        dp(activity, 420),
    )

    init {
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setContentView(content)
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        dialog.setOnDismissListener { dismissed() }
        content.findViewById<TextView>(R.id.update_badge).setText(R.string.update_badge)
        content.findViewById<TextView>(R.id.update_title).setText(R.string.update_offer_title)
        val size = Formatter.formatShortFileSize(activity, update.size)
        content.findViewById<TextView>(R.id.update_size).text = update.versionName?.let {
            activity.getString(R.string.update_version_size, it, size)
        } ?: activity.getString(R.string.update_build_size, update.version, size)
        val highlights = content.findViewById<LinearLayout>(R.id.update_highlights_list)
        val notes = update.notes.ifEmpty { listOf(activity.getString(R.string.update_no_notes)) }
        notes.forEach { note ->
            val row = TextView(activity).apply {
                textSize = 15f
                setTextColor(activity.getColor(R.color.observer_text))
                text = if (update.notes.isEmpty()) note else activity.getString(R.string.update_highlight_bullet, note)
                setLineSpacing(dp(activity, 2).toFloat(), 1f)
            }
            highlights.addView(row, LinearLayout.LayoutParams(-1, -2).apply {
                topMargin = dp(activity, 8)
            })
        }
        action.setOnClickListener { primaryAction() }
        later.setOnClickListener { dialog.dismiss() }
        render(ObserverDownloadState.Offer)
    }

    fun show() {
        dialog.show()
        dialog.window?.setLayout(width.coerceAtLeast(1), -2)
    }

    fun dismiss() = dialog.dismiss()

    fun render(state: ObserverDownloadState) {
        val downloading = state is ObserverDownloadState.Downloading
        val busy = downloading || state == ObserverDownloadState.Verifying
        work.visibility = if (state == ObserverDownloadState.Offer) View.GONE else View.VISIBLE
        meter.visibility = if (busy || state == ObserverDownloadState.Ready) View.VISIBLE else View.GONE
        meter.progress = if (state is ObserverDownloadState.Downloading) state.percent.coerceIn(0, 100) else 100
        label.text = when (state) {
            ObserverDownloadState.Offer -> ""
            is ObserverDownloadState.Downloading -> content.context.getString(R.string.update_percent, meter.progress)
            ObserverDownloadState.Verifying -> content.context.getString(R.string.update_verifying)
            ObserverDownloadState.Ready -> content.context.getString(R.string.update_verified)
            ObserverDownloadState.Failed -> content.context.getString(R.string.update_download_failed)
        }
        action.setText(when (state) {
            ObserverDownloadState.Offer -> R.string.update_download
            ObserverDownloadState.Ready -> R.string.update_install
            ObserverDownloadState.Failed -> R.string.update_retry
            else -> R.string.update_download
        })
        action.visibility = if (busy) View.GONE else View.VISIBLE
        later.visibility = if (busy) View.GONE else View.VISIBLE
        dialog.setCancelable(!busy)
        dialog.setCanceledOnTouchOutside(!busy)
    }

    private fun dp(activity: Activity, value: Int): Int =
        (value * activity.resources.displayMetrics.density + 0.5f).toInt()
}

internal sealed interface ObserverDownloadState {
    data object Offer : ObserverDownloadState
    data class Downloading(val percent: Int) : ObserverDownloadState
    data object Verifying : ObserverDownloadState
    data object Ready : ObserverDownloadState
    data object Failed : ObserverDownloadState
}
