package com.afshar.spotifysessionobserver

import android.content.Context
import android.content.res.ColorStateList
import android.util.AttributeSet
import android.view.LayoutInflater
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.core.view.isVisible

/** One card template for destinations and status. Navigation and work stay with the screen. */
class HomeCard @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : LinearLayout(context, attrs) {
    internal val title: TextView
    internal val detail: TextView
    internal val action: Button
    internal val progress: ProgressBar
    private val label: TextView
    private val icon: ImageView
    private val art: ImageView
    private val arrow: ImageView

    init {
        orientation = VERTICAL
        LayoutInflater.from(context).inflate(R.layout.component_observer_home_card, this, true)
        title = findViewById(R.id.home_card_title)
        detail = findViewById(R.id.home_card_detail)
        action = findViewById(R.id.home_card_action)
        progress = findViewById(R.id.home_card_progress)
        label = findViewById(R.id.home_card_label)
        icon = findViewById(R.id.home_card_icon)
        art = findViewById(R.id.home_card_art)
        arrow = findViewById(R.id.home_card_arrow)
    }

    internal fun render(state: HomeCardContent) {
        label.showText(state.label)
        title.showText(state.title)
        title.setTextColor(context.getColor(if (state.warning) R.color.observer_warning else R.color.observer_text))
        detail.showText(state.detail)
        icon.isVisible = state.icon != null
        state.icon?.let(icon::setImageResource)
        icon.imageTintList = ColorStateList.valueOf(context.getColor(when {
            state.warning -> R.color.observer_warning
            state.muted -> R.color.observer_muted
            else -> R.color.observer_accent
        }))
        action.showText(state.action)
        if (state.action != null) action.isEnabled = state.actionEnabled
        progress.isVisible = state.progress != null
        progress.progress = state.progress ?: 0
    }

    internal fun asDestination(
        state: HomeCardContent,
        description: String,
        artwork: Int? = null,
        onOpen: () -> Unit,
    ) {
        setBackgroundResource(if (artwork != null) R.drawable.observer_drive_tile else R.drawable.observer_home_shortcut)
        if (artwork == null) title.textSize = 15f
        render(state)
        art.isVisible = artwork != null
        artwork?.let(art::setImageResource)
        arrow.isVisible = true
        // The entire card is one target. Its decorative children aren't separate stops.
        getChildAt(0).importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        contentDescription = description
        isFocusable = true
        setOnClickListener { onOpen() }
    }

    override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
        super.onInitializeAccessibilityNodeInfo(info)
        if (isClickable) info.className = Button::class.java.name
    }

    private fun TextView.showText(value: String?) {
        if (text.toString() != value.orEmpty()) text = value.orEmpty()
        if (isVisible != (value != null)) isVisible = value != null
    }
}

internal data class HomeCardContent(
    val title: String,
    val label: String? = null,
    val detail: String? = null,
    val icon: Int? = null,
    val action: String? = null,
    val actionEnabled: Boolean = true,
    val progress: Int? = null,
    val warning: Boolean = false,
    val muted: Boolean = false,
)
