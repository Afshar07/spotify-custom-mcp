package com.afshar.spotifysessionobserver

import android.view.View
import android.widget.Button
import android.widget.TextView
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class DriveActivityTest {
    @Test fun opensPickerFromObserverAndDisplaysAccessState() {
        val home = Robolectric.buildActivity(MainActivity::class.java).setup().get()
        home.findViewById<Button>(R.id.open_drive).performClick()
        val intent = shadowOf(home).nextStartedActivity
        assertEquals(DriveActivity::class.java.name, intent.component?.className)
        val picker = Robolectric.buildActivity(DriveActivity::class.java, intent).setup().get()
        picker.findViewById<Button>(R.id.drive_get).performClick()
        assertEquals(picker.getString(R.string.drive_wait), picker.findViewById<TextView>(R.id.drive_status).text)
        assertFalse(picker.findViewById<Button>(R.id.drive_dislike).isEnabled)
        assertEquals(View.GONE, picker.findViewById<View>(R.id.drive_card).visibility)
    }
}
