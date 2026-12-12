package com.afshar.spotifysessionobserver

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/** Artwork-led card shared by History and Insights. */
internal class ObserverMediaCard(
    context: Context,
    private val loadCover: ((ImageView, String?) -> Unit)? = null,
) : LinearLayout(context) {
    val art = ImageView(context).apply {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        setBackgroundResource(R.drawable.observer_icon_background)
        clipToOutline = true
        setImageResource(R.drawable.ic_observer_history)
        scaleType = ImageView.ScaleType.CENTER_INSIDE
    }
    private val label = text(12f, R.color.observer_accent, true)
    private val title = text(21f, R.color.observer_text, true).apply {
        maxLines = 4
        ellipsize = TextUtils.TruncateAt.END
    }
    private val creator = text(16f, R.color.observer_muted).apply {
        maxLines = 3
        ellipsize = TextUtils.TruncateAt.END
    }
    private val details = text(13f, R.color.observer_muted)

    init {
        orientation = VERTICAL
        setPaddingRelative(dp(14), dp(14), dp(14), dp(14))
        background = GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(context.getColor(R.color.observer_tint_surface), context.getColor(R.color.observer_surface)),
        ).apply { cornerRadius = dp(20).toFloat() }
        val ripple = TypedValue()
        if (context.theme.resolveAttribute(android.R.attr.selectableItemBackground, ripple, true) && ripple.resourceId != 0) {
            foreground = context.getDrawable(ripple.resourceId)
        }
        // Keep the text column usable on narrow screens and at larger font scales.
        val stack = resources.configuration.screenWidthDp in 1..340 || resources.configuration.fontScale >= 1.4f
        val cover = dp(if (stack) 124 else 104)
        addView(LinearLayout(context).apply {
            orientation = if (stack) VERTICAL else HORIZONTAL
            gravity = if (stack) Gravity.START else Gravity.CENTER_VERTICAL
            addView(art, LayoutParams(cover, cover).apply {
                if (stack) bottomMargin = dp(12) else marginEnd = dp(14)
            })
            addView(LinearLayout(context).apply {
                orientation = VERTICAL
                addView(label)
                addView(title, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(3)
                })
                addView(creator, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(3)
                })
            }, if (stack) LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
                else LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
        }, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        addView(details, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(12)
        })
    }

    fun bind(
        category: String,
        name: String,
        byline: String?,
        metadata: String? = null,
        uri: String? = null,
        nested: Boolean = false,
    ) {
        setPaddingRelative(dp(if (nested) 22 else 14), dp(14), dp(14), dp(14))
        loadCover?.invoke(art, uri)
        label.text = category
        title.text = name
        creator.text = byline
        creator.visibility = if (byline.isNullOrBlank()) GONE else VISIBLE
        details.text = metadata
        details.visibility = if (metadata.isNullOrBlank()) GONE else VISIBLE
    }

    private fun text(size: Float, color: Int, bold: Boolean = false) = TextView(context).apply {
        textSize = size
        setTextColor(context.getColor(color))
        if (bold) typeface = Typeface.create("sans-serif", Typeface.BOLD)
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density + 0.5f).toInt()
}
