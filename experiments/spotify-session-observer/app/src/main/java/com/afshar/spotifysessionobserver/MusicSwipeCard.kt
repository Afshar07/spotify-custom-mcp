package com.afshar.spotifysessionobserver

import android.annotation.SuppressLint
import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.min

/**
 * A right-only, finger-tracked queue gesture. Keeps the normal selection and
 * Queue buttons accessible; vertical scrolling and incomplete swipes do not append.
 */
internal class MusicSwipeCard(
    context: Context,
    private val card: View,
    private val onQueue: () -> Unit,
) : FrameLayout(context) {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
    private val threshold: Float get() = min(dp(78f), width * 0.28f)
    private val maxShift: Float get() = min(dp(112f), width * 0.40f)
    private var downX = 0f
    private var downY = 0f
    private var rejected = false
    private var dragging = false
    private var armed = false
    private var settling: ValueAnimator? = null
    var swipeEnabled = false
        set(value) {
            field = value
            if (!value) reset()
        }

    private val reveal = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        addView(ImageView(context).apply {
            setImageResource(R.drawable.ic_observer_queue_add)
            imageTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.BLACK)
        }, LinearLayout.LayoutParams(dp(28f).toInt(), dp(28f).toInt()))
        addView(TextView(context).apply {
            text = context.getString(R.string.music_queue)
            textSize = 12f
            gravity = Gravity.CENTER
            setTextColor(android.graphics.Color.BLACK)
        }, LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    }
    @SuppressLint("RtlHardcoded") // A physical right swipe reveals the left edge in any locale.
    private val underlay = FrameLayout(context).apply {
        background = GradientDrawable().apply {
            cornerRadius = dp(16f)
            setColor(context.getColor(R.color.observer_accent))
        }
        addView(reveal, LayoutParams(dp(72f).toInt(), LayoutParams.MATCH_PARENT, Gravity.LEFT or Gravity.CENTER_VERTICAL))
        visibility = INVISIBLE
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }

    init {
        clipChildren = true
        background = GradientDrawable().apply {
            cornerRadius = dp(16f)
            setColor(android.graphics.Color.TRANSPARENT)
        }
        clipToOutline = true
        addView(underlay, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(card, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
    }

    private fun dp(value: Float): Float = value * resources.displayMetrics.density

    private fun start(event: MotionEvent) {
        downX = event.x
        downY = event.y
        rejected = false
        armed = false
    }

    private fun detect(event: MotionEvent): Boolean {
        if (rejected || !swipeEnabled || event.pointerCount != 1) return false
        val dx = event.x - downX
        val dy = event.y - downY
        // Once a scroll or leftward gesture begins, leave it with the original child/parent.
        if ((abs(dy) > slop && abs(dy) >= abs(dx)) || dx < -slop) {
            rejected = true
            return false
        }
        if (dx > slop && dx > abs(dy) * 1.25f) {
            dragging = true
            parent?.requestDisallowInterceptTouchEvent(true)
            return true
        }
        return false
    }

    private fun follow(event: MotionEvent) {
        val distance = (event.x - downX).coerceAtLeast(0f)
        val limit = maxShift
        // Track the finger directly until the action threshold, then apply gentle resistance.
        val shift = if (distance <= threshold) distance else threshold + (distance - threshold) * 0.35f
        card.translationX = shift.coerceAtMost(limit)
        underlay.visibility = if (card.translationX > 0f) VISIBLE else INVISIBLE
        reveal.alpha = (card.translationX / dp(56f)).coerceIn(0f, 1f)
        val nowArmed = distance >= threshold && threshold > 0f
        if (nowArmed && !armed) performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
        armed = nowArmed
    }

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        if (settling != null) return true
        if (!swipeEnabled) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> { start(event); return false }
            MotionEvent.ACTION_MOVE -> {
                if (detect(event)) { follow(event); return true }
            }
            MotionEvent.ACTION_POINTER_DOWN -> rejected = true
        }
        return false
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (settling != null) return true
        if (!swipeEnabled) return super.onTouchEvent(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> { start(event); return true }
            MotionEvent.ACTION_MOVE -> {
                if (dragging || detect(event)) follow(event)
                return true
            }
            MotionEvent.ACTION_POINTER_DOWN -> {
                rejected = true
                if (dragging) finish(false)
                return true
            }
            MotionEvent.ACTION_UP -> {
                if (dragging) {
                    // Re-evaluate the release position; crossing then backing up does not queue.
                    follow(event)
                    finish(armed && !rejected)
                } else if (!rejected) performClick()
                return true
            }
            MotionEvent.ACTION_CANCEL -> {
                if (dragging) finish(false)
                return true
            }
        }
        return super.onTouchEvent(event)
    }

    override fun performClick(): Boolean = super.performClick()

    private fun finish(commit: Boolean) {
        dragging = false
        armed = false
        parent?.requestDisallowInterceptTouchEvent(false)
        val animator = ValueAnimator.ofFloat(card.translationX, 0f).apply {
            duration = 180L
            interpolator = DecelerateInterpolator(1.6f)
            addUpdateListener { card.translationX = it.animatedValue as Float }
            addListener(object : AnimatorListenerAdapter() {
                private var cancelled = false
                override fun onAnimationCancel(animation: Animator) { cancelled = true }
                override fun onAnimationEnd(animation: Animator) {
                    settling = null
                    card.translationX = 0f
                    underlay.visibility = INVISIBLE
                    if (!cancelled && commit && swipeEnabled && isAttachedToWindow) onQueue()
                }
            })
        }
        settling = animator
        animator.start()
    }

    private fun reset() {
        settling?.cancel()
        settling = null
        dragging = false
        armed = false
        rejected = true
        card.translationX = 0f
        underlay.visibility = INVISIBLE
        parent?.requestDisallowInterceptTouchEvent(false)
    }

    override fun onDetachedFromWindow() {
        reset()
        super.onDetachedFromWindow()
    }
}
