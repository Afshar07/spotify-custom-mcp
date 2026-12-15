package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.Service
import android.content.ComponentName
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import android.widget.Button
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.Observer
import androidx.work.WorkInfo
import java.io.File
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "w360dp-h640dp")
class ObserverHomeTest {
    @Test fun homeShowsRecordingAndBackupWithDiagnosticsTuckedAway() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            assertEquals(home.getString(R.string.capture_connecting), home.findViewById<TextView>(R.id.status).text.toString())
            assertEquals(View.GONE, home.findViewById<View>(R.id.log_scroll).visibility)
            assertEquals(View.GONE, home.findViewById<View>(R.id.log_toggle).visibility)
            assertEquals(100, home.findViewById<ProgressBar>(R.id.sync_progress).max)
            assertEquals(home.getString(R.string.home_more), home.findViewById<View>(R.id.more_button).contentDescription)
        }
    }

    @Test fun homeCanStopCaptureAndItStaysStoppedUntilExplicitStart() {
        val serviceController = Robolectric.buildService(ObserverService::class.java).create()
        try {
            val service = serviceController.get()
            Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
                val home = controller.get()
                val automaticStart = checkNotNull(shadowOf(home).nextStartedService)
                assertEquals(Service.START_STICKY, service.onStartCommand(automaticStart, 0, 1))
                val connection = ReflectionHelpers.getField<ServiceConnection>(home, "connection")
                connection.onServiceConnected(
                    ComponentName(home, ObserverService::class.java), service.onBind(automaticStart),
                )
                val button = home.findViewById<Button>(R.id.capture_control)
                assertEquals(home.getString(R.string.capture_stop_recording), button.text.toString())
                home.sendBroadcast(Intent(SpotifyActions.METADATA_CHANGED).putExtra("track", "Fixture track"))
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals(1, service.eventCount)
                val file = checkNotNull(service.currentFile)
                val stoppedSession = service.currentSessionId

                assertTrue(button.performClick())
                assertFalse(service.isObserving)
                assertNull(BackupWorker.activeFile)
                val end = JSONObject(file.readLines().last())
                assertEquals("session_end", end.getString("kind"))
                assertEquals("service_stopped", end.getString("reason"))
                assertEquals(home.getString(R.string.capture_start_recording), button.text.toString())
                assertEquals(Service.START_NOT_STICKY, service.onStartCommand(null, 0, 2))
                assertFalse(service.isObserving)
                // Robolectric shares service intents across activity shadows and also records the initial bind.
                while (shadowOf(home).nextStartedService != null) Unit

                Robolectric.buildActivity(MainActivity::class.java).create().use { reopened ->
                    val newHome = reopened.get()
                    val newButton = newHome.findViewById<Button>(R.id.capture_control)
                    assertEquals(newHome.getString(R.string.capture_start_recording), newButton.text.toString())
                    assertNull(shadowOf(newHome).nextStartedService)
                    newButton.performClick()
                    val explicitStart = checkNotNull(shadowOf(newHome).nextStartedService)
                    assertEquals(ObserverService.ACTION_START, explicitStart.action)
                    assertEquals(Service.START_STICKY, service.onStartCommand(explicitStart, 0, 3))
                    assertTrue(service.isObserving)
                    assertFalse(ObserverService.isCaptureStopped(newHome))
                    assertNotEquals(stoppedSession, service.currentSessionId)
                    assertEquals(0, service.eventCount)
                }
            }
        } finally {
            serviceController.destroy()
        }
    }

    @Test fun notificationStopAlsoRemainsStoppedAfterReopening() {
        val serviceController = Robolectric.buildService(ObserverService::class.java).create()
        try {
            val service = serviceController.get()
            service.onStartCommand(null, 0, 1)
            assertTrue(service.isObserving)
            val stop = Intent(service, ObserverService::class.java).setAction(ObserverService.ACTION_STOP)
            assertEquals(Service.START_NOT_STICKY, service.onStartCommand(stop, 0, 2))
            Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
                val home = controller.get()
                assertEquals(home.getString(R.string.capture_stopped), home.findViewById<TextView>(R.id.status).text.toString())
                assertNull(shadowOf(home).nextStartedService)
            }
        } finally {
            serviceController.destroy()
        }
    }

    @Test fun backupStartsWithoutAnInventedPercentage() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            assertEquals(View.GONE, home.findViewById<View>(R.id.sync_progress).visibility)
            val button = home.findViewById<Button>(R.id.sync_button)
            val enabled = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
            assertEquals(if (enabled) View.VISIBLE else View.GONE, button.visibility)
            if (enabled) assertEquals(home.getString(R.string.backup_setup), button.text.toString())
        }
    }

    @Test fun workProgressShowsOnlyVerifiedPercentageAndClearsWhenFinished() {
        assumeTrue(BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank())
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            val prefs = BackupState(home).prefs
            prefs.edit().putString("user", "fixture-owner").apply()
            val observer = ReflectionHelpers.getField<Observer<List<WorkInfo>>>(home, "backupWorkObserver")
            val id = UUID.randomUUID()
            val bar = home.findViewById<ProgressBar>(R.id.sync_progress)
            val button = home.findViewById<Button>(R.id.sync_button)
            val title = home.findViewById<TextView>(R.id.backup_status)

            observer.onChanged(listOf(WorkInfo(id, WorkInfo.State.RUNNING, emptySet())))
            assertEquals(View.GONE, bar.visibility)
            assertFalse(button.isEnabled)
            observer.onChanged(listOf(WorkInfo(id, WorkInfo.State.RUNNING, emptySet(), progress = SyncProgress(2, 3).toData())))
            assertEquals(View.VISIBLE, bar.visibility)
            assertEquals(66, bar.progress)
            assertEquals(home.getString(R.string.backup_sync_percent, 66), button.text.toString())
            assertEquals(home.getString(R.string.backup_verified, 2, 3), home.findViewById<TextView>(R.id.backup_detail).text.toString())

            prefs.edit().putString("status", BackupWorker.COMPLETE_STATUS).apply()
            observer.onChanged(listOf(WorkInfo(id, WorkInfo.State.SUCCEEDED, emptySet())))
            assertEquals(View.GONE, bar.visibility)
            assertTrue(button.isEnabled)
            assertEquals(home.getString(R.string.backup_up_to_date), title.text.toString())
        }
    }

    @Test fun homeDestinationsStayOneTapAway() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            val destinations = listOf(
                R.id.open_drive to DriveActivity::class.java,
                R.id.open_history to HistoryActivity::class.java,
                R.id.open_insights to DashboardActivity::class.java,
            )
            for ((id, destination) in destinations) {
                assertTrue(home.findViewById<View>(id).performClick())
                assertEquals(destination.name, shadowOf(home).nextStartedActivity.component?.className)
            }
            val picker = home.findViewById<View>(R.id.open_drive)
            assertEquals(Button::class.java.name, picker.createAccessibilityNodeInfo().className)
            assertEquals(home.getString(R.string.home_drive_accessibility), picker.contentDescription)
            assertTrue(picker.isClickable)
            assertTrue(picker.isFocusable)
        }
    }

    @Test
    @Config(qualifiers = "w393dp-h873dp-xhdpi")
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun stoppedHomeHasClearPickerSpacing() = checkLayout(393, 873, "home-stopped", false)

    @Test
    @Config(qualifiers = "w320dp-h640dp-xhdpi")
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun compactHomeKeepsControlsVisible() = checkLayout(320, 640, "home-recording-compact", true)

    private fun checkLayout(widthDp: Int, heightDp: Int, name: String, recording: Boolean) {
        val serviceController = Robolectric.buildService(ObserverService::class.java).create()
        try {
            val service = serviceController.get()
            if (!recording) service.onStartCommand(Intent(service, ObserverService::class.java)
                .setAction(ObserverService.ACTION_STOP), 0, 1)
            Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
                val home = controller.get()
                if (recording) {
                    val intent = checkNotNull(shadowOf(home).nextStartedService)
                    service.onStartCommand(intent, 0, 1)
                    ReflectionHelpers.getField<ServiceConnection>(home, "connection").onServiceConnected(
                        ComponentName(home, ObserverService::class.java), service.onBind(intent),
                    )
                }
                val backup = BackupState(home).prefs
                backup.edit().putString("user", "fixture-owner")
                    .putString("status", BackupWorker.COMPLETE_STATUS).apply()
                ReflectionHelpers.callInstanceMethod<Unit>(home, "renderBackupStatus")

                val root = home.findViewById<ScrollView>(R.id.root)
                val density = home.resources.displayMetrics.density
                val width = (widthDp * density).toInt()
                val height = (heightDp * density).toInt()
                root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
                root.layout(0, 0, width, height)
                val picker = home.findViewById<View>(R.id.open_drive)
                val history = home.findViewById<View>(R.id.open_history)
                val dashboard = home.findViewById<View>(R.id.open_insights)
                val above = home.findViewById<View>(R.id.capture_control)
                assertEquals(View.VISIBLE, above.visibility)
                val historyRow = history.parent as View
                assertTrue(historyRow.top - picker.bottom >= (16 * density).toInt())
                assertTrue(picker.top - (above.parent as View).bottom >= (16 * density).toInt())
                assertTrue(picker.height >= (48 * density).toInt())
                assertTrue(history.height >= (48 * density).toInt())
                assertTrue(dashboard.left >= history.right)
                assertTrue(picker.bottom < height)
                assertTrue(home.findViewById<Button>(R.id.update_button).isClickable)
                System.getenv("OBSERVER_HOME_PREVIEW_DIR")?.let { target ->
                    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                    try {
                        root.draw(Canvas(bitmap))
                        File(target, "$name.png").outputStream().use {
                            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
                        }
                    } finally {
                        bitmap.recycle()
                    }
                }
            }
        } finally {
            BackupState(serviceController.get()).prefs.edit().remove("user").apply()
            serviceController.destroy()
        }
    }

    @Test fun overflowContainsSessionUtilities() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val context = controller.get()
            val popup = PopupMenu(context, View(context))
            popup.menuInflater.inflate(R.menu.observer_actions, popup.menu)
            assertNotNull(popup.menu.findItem(R.id.action_share))
            assertNotNull(popup.menu.findItem(R.id.action_copy))
            assertNotNull(popup.menu.findItem(R.id.action_clear))
            assertNotNull(popup.menu.findItem(R.id.action_backup_settings))
        }
    }
}
