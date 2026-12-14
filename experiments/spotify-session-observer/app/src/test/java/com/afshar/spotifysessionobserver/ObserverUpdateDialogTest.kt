package com.afshar.spotifysessionobserver

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.widget.Button
import android.widget.ProgressBar
import android.widget.TextView
import java.io.File
import java.net.URI
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "w393dp-h873dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ObserverUpdateDialogTest {
    @Test fun previewsBeforeDownloadAndRendersRealTransferStates() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val activity = controller.get()
            activity.setTheme(R.style.Theme_SpotifySessionObserver)
            val update = ObserverUpdate(17, URI("https://github.com/sample.apk"), 2_487_103,
                "a".repeat(64), "0.6.2", listOf(
                    "Publisher covers on podcast picks",
                    "See what’s new before downloading",
                    "A progress bar follows the actual download",
                ))
            var primaryClicks = 0
            val dlg = ObserverUpdateDialog(activity, update, { primaryClicks++ }, {})
            dlg.show()
            val view = dlg.content
            val primary = view.findViewById<Button>(R.id.update_sheet_primary)
            val meter = view.findViewById<ProgressBar>(R.id.update_transfer_bar)
            val label = view.findViewById<TextView>(R.id.update_transfer_label)
            assertEquals(0, primaryClicks)
            assertEquals(activity.getString(R.string.update_download), primary.text)
            assertEquals(3, view.findViewById<android.widget.LinearLayout>(R.id.update_highlights_list).childCount)
            assertEquals(View.GONE, view.findViewById<View>(R.id.update_transfer).visibility)
            preview(view, "observer-update-offer")
            primary.performClick()
            assertEquals(1, primaryClicks)
            dlg.render(ObserverDownloadState.Downloading(64))
            assertFalse(meter.isIndeterminate)
            assertEquals(64, meter.progress)
            assertEquals(View.GONE, primary.visibility)
            assertTrue(label.text.contains("64%"))
            preview(view, "observer-update-downloading")
            dlg.render(ObserverDownloadState.Verifying)
            assertEquals(activity.getString(R.string.update_verifying), label.text)
            assertEquals(View.GONE, primary.visibility)
            dlg.render(ObserverDownloadState.Ready)
            assertEquals(activity.getString(R.string.update_install), primary.text)
            assertEquals(View.VISIBLE, primary.visibility)
            dlg.render(ObserverDownloadState.Failed)
            assertEquals(activity.getString(R.string.update_retry), primary.text)
            assertEquals(View.GONE, meter.visibility)
            dlg.dismiss()
        }
    }

    private fun preview(view: View, name: String) {
        val target = System.getenv("OBSERVER_PICKER_PREVIEW_DIR") ?: return
        val density = view.resources.displayMetrics.density
        val width = (361 * density).toInt()
        val cap = (800 * density).toInt()
        view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(cap, View.MeasureSpec.AT_MOST))
        view.layout(0, 0, width, view.measuredHeight)
        val bitmap = Bitmap.createBitmap(width, view.measuredHeight, Bitmap.Config.ARGB_8888)
        try {
            view.draw(Canvas(bitmap))
            File(target, "$name.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally {
            bitmap.recycle()
        }
    }
}
