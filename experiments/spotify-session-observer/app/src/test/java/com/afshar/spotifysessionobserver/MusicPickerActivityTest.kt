package com.afshar.spotifysessionobserver

import android.view.View
import android.widget.Button
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "w393dp-h873dp-xhdpi")
class MusicPickerActivityTest {
    @Test fun homeNavigationAndDisconnectedState() {
        val intent = Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            home.findViewById<View>(R.id.open_music).performClick()
            shadowOf(home).nextStartedActivity
        }
        assertEquals(MusicPickerActivity::class.java.name, intent.component?.className)
        Robolectric.buildActivity(MusicPickerActivity::class.java, intent).setup().use { controller ->
            val picker = controller.get()
            assertFalse(picker.findViewById<Button>(R.id.music_queue_selected).isEnabled)
            val connect = picker.findViewById<Button>(R.id.music_refresh)
            assertEquals(picker.getString(R.string.music_connect), connect.text)
            connect.performClick()
            val dialog = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(dialog.isShowing)
            dialog.dismiss()
        }
    }
    @Test fun parsesOnlyUniqueValidTrackUrisAndHandlesNoActiveDevice() {
        val uri = "spotify:track:" + "a".repeat(22)
        val row = """{"uri":"$uri","title":"Fixture track","artist":"Fixture artist","reason":"Session flow"}"""
        val parsed = parseMusicList(JSONObject("""{"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","device":null,"tracks":[$row,$row,{"uri":"spotify:episode:bad"}]}"""))
        assertNull(parsed.deviceId)
        assertEquals(1, parsed.tracks.size)
        assertEquals(uri, parsed.tracks.single().uri)
    }
    @Test fun scopedReadAndQueueAccessAreDifferent() {
        val key = "a".repeat(64)
        val read = musicScopedAccess(key, "observer-drive-picker-v1")
        val queue = musicScopedAccess(key, "observer-music-queue-v1")
        assertEquals(64, read.length)
        assertEquals(64, queue.length)
        assertNotEquals(read, queue)
        assertNotEquals(key, queue)
    }
}
