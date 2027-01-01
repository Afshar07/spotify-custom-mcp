package com.afshar.spotifysessionobserver

import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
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
    @Test fun launcherShowsMusicPickerAndDisconnectedStateWithoutNavigation() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            assertEquals(View.VISIBLE, home.findViewById<View>(R.id.home_music_panel).visibility)
            assertEquals(View.GONE, home.findViewById<View>(R.id.root).visibility)
            assertFalse(home.findViewById<Button>(R.id.music_queue_selected).isEnabled)
            val connect = home.findViewById<Button>(R.id.music_refresh)
            assertEquals(home.getString(R.string.music_connect), connect.text)
            connect.performClick()
            val dialog = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(dialog.isShowing)
            dialog.dismiss()
            home.findViewById<View>(R.id.home_tools_tab).performClick()
            assertEquals(View.VISIBLE, home.findViewById<View>(R.id.root).visibility)
            assertEquals(View.GONE, home.findViewById<View>(R.id.home_music_panel).visibility)
            home.findViewById<View>(R.id.home_music_tab).performClick()
            assertEquals(View.VISIBLE, home.findViewById<View>(R.id.home_music_panel).visibility)
            assertNull(shadowOf(home).nextStartedActivity)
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
    @Test fun selectionWorksWithoutPlaybackAndQueueUnavailableLooksDisabled() {
        Robolectric.buildActivity(MusicPickerActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            val one = MusicTrack("fixture:first", "First", "Artist", "Favorite")
            val two = MusicTrack("fixture:second", "Second", "Artist", "Fresh")
            val batch = MusicList("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", null, null, listOf(one, two), "no_device")
            val listField = MusicPickerController::class.java.getDeclaredField("list").apply { isAccessible = true }
            listField.set(picker.picker, batch)
            val render = MusicPickerController::class.java.getDeclaredMethod("render").apply { isAccessible = true }
            render.invoke(picker.picker)
            val rows = picker.findViewById<LinearLayout>(R.id.music_rows)
            val row = rows.getChildAt(0)
            val checked = row.findViewById<CheckBox>(R.id.music_select)
            assertTrue(checked.isEnabled)
            assertFalse(checked.isChecked)
            row.findViewById<View>(R.id.music_track_select_area).performClick()
            assertTrue(checked.isChecked)
            assertTrue(row.isSelected)
            assertEquals(picker.getString(R.string.music_selected), checked.text)
            assertFalse(row.findViewById<Button>(R.id.music_queue_one).isEnabled)
            assertEquals(picker.getString(R.string.music_open_spotify), picker.findViewById<Button>(R.id.music_queue_selected).text)
            listField.set(picker.picker, batch.copy(deviceId = "device", deviceName = "Spotify", queueState = "ready"))
            render.invoke(picker.picker)
            assertTrue(picker.findViewById<Button>(R.id.music_queue_selected).isEnabled)
            assertEquals(picker.getString(R.string.music_queue_count, 1), picker.findViewById<Button>(R.id.music_queue_selected).text)
            val first = rows.getChildAt(0)
            assertSame(row, first) // Rechecks must not recreate artwork or swipe views.
            first.findViewById<CheckBox>(R.id.music_select).performClick()
            assertFalse(picker.findViewById<Button>(R.id.music_queue_selected).isEnabled)
            assertEquals(0.42f, picker.findViewById<Button>(R.id.music_queue_selected).alpha, 0.01f)
        }
    }
    @Test fun launcherKeepsRowsAndSelectionWhenSwitchingPanelsAndReordering() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            val picker = home.musicPicker
            val list = MusicPickerController::class.java.getDeclaredField("list").apply { isAccessible = true }
            val busy = MusicPickerController::class.java.getDeclaredField("busy").apply { isAccessible = true }
            val render = MusicPickerController::class.java.getDeclaredMethod("render").apply { isAccessible = true }
            val first = MusicTrack("fixture:first", "First", "Artist", "Reason")
            val second = MusicTrack("fixture:second", "Second", "Artist", "Reason")
            val batch = MusicList("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "device", "Spotify", listOf(first, second), "ready")
            list.set(picker, batch); render.invoke(picker)
            val rows = home.findViewById<LinearLayout>(R.id.music_rows)
            val firstView = rows.getChildAt(0)
            val secondView = rows.getChildAt(1)
            firstView.findViewById<CheckBox>(R.id.music_select).performClick()
            home.findViewById<View>(R.id.home_tools_tab).performClick()
            home.findViewById<View>(R.id.home_music_tab).performClick()
            assertSame(firstView, rows.getChildAt(0))
            assertTrue(firstView.findViewById<CheckBox>(R.id.music_select).isChecked)
            busy.setBoolean(picker, true); render.invoke(picker)
            assertSame(firstView, rows.getChildAt(0))
            assertFalse(firstView.findViewById<Button>(R.id.music_queue_one).isEnabled)
            assertFalse(home.findViewById<Button>(R.id.music_queue_selected).isEnabled)
            busy.setBoolean(picker, false)
            list.set(picker, batch.copy(tracks = listOf(second, first))); render.invoke(picker)
            assertSame(secondView, rows.getChildAt(0))
            assertSame(firstView, rows.getChildAt(1))
            assertTrue(firstView.findViewById<CheckBox>(R.id.music_select).isChecked)
            assertEquals(home.getString(R.string.music_rank, 2),
                firstView.findViewById<android.widget.TextView>(R.id.music_track_rank).text.toString())
            list.set(picker, batch.copy(expiresAt = 0)); render.invoke(picker)
            assertFalse(home.findViewById<Button>(R.id.music_queue_selected).isEnabled)
            assertFalse(firstView.findViewById<Button>(R.id.music_queue_one).isEnabled)
        }
    }
    @Test
    @Config(qualifiers = "w320dp-h640dp-xhdpi")
    fun compactLauncherKeepsQueueOutsideTheScrollableTrackList() {
        Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            val root = home.findViewById<View>(R.id.home_root)
            val density = home.resources.displayMetrics.density
            val width = (320 * density).toInt()
            val height = (640 * density).toInt()
            root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            root.layout(0, 0, width, height)
            val scroll = home.findViewById<View>(R.id.music_scroll)
            val queue = home.findViewById<Button>(R.id.music_queue_selected)
            assertSame(scroll.parent, queue.parent)
            assertTrue(scroll.height > 0)
            assertTrue(queue.top >= scroll.bottom)
            assertTrue(queue.bottom <= (queue.parent as View).height)
            assertTrue(queue.height >= (48 * density).toInt())
        }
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
