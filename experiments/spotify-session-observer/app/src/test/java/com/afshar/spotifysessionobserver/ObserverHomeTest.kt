package com.afshar.spotifysessionobserver

import android.app.Activity
import android.view.View
import android.widget.Button
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.TextView
import androidx.lifecycle.Observer
import androidx.work.WorkInfo
import java.util.UUID
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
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
