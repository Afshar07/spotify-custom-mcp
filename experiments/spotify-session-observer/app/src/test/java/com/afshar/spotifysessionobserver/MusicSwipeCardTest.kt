package com.afshar.spotifysessionobserver

import android.app.Activity
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "w393dp-h873dp-xhdpi")
class MusicSwipeCardTest {
    private class GestureFixture(activity: Activity) {
        var queued = 0
        var taps = 0
        val density = activity.resources.displayMetrics.density
        val content = View(activity).apply { setOnClickListener { taps++ } }
        val row = MusicSwipeCard(activity, content) { queued++ }.apply { swipeEnabled = true }
        private var time = 0L
        init {
            val root = FrameLayout(activity)
            activity.setContentView(root)
            root.addView(row, FrameLayout.LayoutParams((320 * density).toInt(), (120 * density).toInt()))
            root.measure(View.MeasureSpec.makeMeasureSpec((360 * density).toInt(), View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec((200 * density).toInt(), View.MeasureSpec.EXACTLY))
            root.layout(0, 0, root.measuredWidth, root.measuredHeight)
        }

        fun send(action: Int, x: Float, y: Float = 30f) {
            val event = MotionEvent.obtain(0L, time++, action, x * density, y * density, 0)
            row.dispatchTouchEvent(event)
            event.recycle()
        }

        fun settle() = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(400))
        fun swipe(distance: Float, action: Int = MotionEvent.ACTION_UP) {
            send(MotionEvent.ACTION_DOWN, 20f)
            send(MotionEvent.ACTION_MOVE, 20f + distance)
            send(action, 20f + distance)
            settle()
        }
    }

    @Test fun queueRevealLabelSharesIconCenter() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val f = GestureFixture(controller.get())
            val underlay = f.row.getChildAt(0) as FrameLayout
            val reveal = underlay.getChildAt(0) as android.widget.LinearLayout
            val icon = reveal.getChildAt(0)
            val label = reveal.getChildAt(1)
            assertEquals((icon.left + icon.right) / 2f, (label.left + label.right) / 2f, 1f)
        }
    }

    @Test fun followsFingerAndQueuesExactlyOnceAfterFullSwipe() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val f = GestureFixture(controller.get())
            f.send(MotionEvent.ACTION_DOWN, 20f)
            f.send(MotionEvent.ACTION_MOVE, 55f)
            assertEquals(35f * f.density, f.content.translationX, 1f)
            f.send(MotionEvent.ACTION_MOVE, 120f)
            assertTrue(f.content.translationX > 70f * f.density)
            assertEquals(0, f.queued)
            f.send(MotionEvent.ACTION_UP, 120f)
            f.settle()
            assertEquals(1, f.queued)
            assertEquals(0f, f.content.translationX, 0.01f)
            assertEquals(0, f.taps)
        }
    }

    @Test fun incompleteCancelledVerticalAndLeftSwipesNeverQueue() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val f = GestureFixture(controller.get())
            f.swipe(35f)
            assertEquals(0f, f.content.translationX, 0.01f)
            f.swipe(100f, MotionEvent.ACTION_CANCEL)
            f.send(MotionEvent.ACTION_DOWN, 20f)
            f.send(MotionEvent.ACTION_MOVE, 130f)
            f.send(MotionEvent.ACTION_MOVE, 40f)
            f.send(MotionEvent.ACTION_UP, 40f)
            f.settle()
            f.send(MotionEvent.ACTION_DOWN, 20f, 20f)
            f.send(MotionEvent.ACTION_MOVE, 40f, 100f)
            f.send(MotionEvent.ACTION_UP, 40f, 100f)
            f.settle()
            f.send(MotionEvent.ACTION_DOWN, 140f)
            f.send(MotionEvent.ACTION_MOVE, 20f)
            f.send(MotionEvent.ACTION_UP, 20f)
            f.settle()
            assertEquals(0, f.queued)
            assertEquals(0f, f.content.translationX, 0.01f)
        }
    }

    @Test fun disabledSwipeAndNormalTapDoNotQueue() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val f = GestureFixture(controller.get())
            f.row.swipeEnabled = false
            f.swipe(100f)
            assertEquals(0, f.queued)
            assertEquals(0f, f.content.translationX, 0.01f)
            val tapsBefore = f.taps
            f.row.swipeEnabled = true
            f.send(MotionEvent.ACTION_DOWN, 20f)
            f.send(MotionEvent.ACTION_UP, 20f)
            f.settle()
            assertEquals(tapsBefore + 1, f.taps)
            assertEquals(0, f.queued)
        }
    }
}
