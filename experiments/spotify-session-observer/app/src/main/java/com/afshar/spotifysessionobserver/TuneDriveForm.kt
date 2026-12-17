package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.res.ColorStateList
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.core.view.ViewCompat

internal enum class DriveReleaseRange(val apiValue: String, val label: Int) {
    ANY("any", R.string.drive_range_any),
    MONTH("month", R.string.drive_range_month),
    TWO_MONTHS("two_months", R.string.drive_range_two_months);

    companion object {
        fun fromApi(value: String?) = entries.firstOrNull { it.apiValue == value } ?: ANY
    }
}

internal data class DriveTuning(
    val topic: String, val minutes: Int?, val releaseRange: DriveReleaseRange = DriveReleaseRange.ANY,
)

internal class TuneDriveForm(
    private val activity: Activity, topic: String, minutes: Int?,
    releaseRange: DriveReleaseRange = DriveReleaseRange.ANY,
) {
    // Broad public subjects, not work excerpts. Only the chosen query is sent.
    private val suggestions = listOf(
        R.string.drive_topic_any to "",
        R.string.drive_topic_mcp to "MCP AI tools",
        R.string.drive_topic_design to "mobile app design",
        R.string.drive_topic_business to "Persian startup stories",
    )
    private val labels = suggestions.map { it.first } + R.string.drive_topic_custom
    private val group = RadioGroup(activity)
    private val rangeGroup = RadioGroup(activity).apply { orientation = LinearLayout.HORIZONTAL }
    private val rangeIds = DriveReleaseRange.entries.associateWith { View.generateViewId() }
    private val topicInput = field(R.string.drive_custom_hint, InputType.TYPE_CLASS_TEXT, 120)
    private val timeInput = field(R.string.drive_budget, InputType.TYPE_CLASS_NUMBER, 4)
    private val customId: Int
    private val idsToQuery = mutableMapOf<Int, String>()
    val view = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

    init {
        view.addView(heading(R.string.drive_range_heading))
        rangeIds.entries.forEachIndexed { index, (range, id) ->
            rangeGroup.addView(RadioButton(activity).apply {
                this.id = id
                setText(range.label)
                textSize = 13f
                gravity = Gravity.CENTER
                minHeight = dp(48)
                buttonDrawable = null
                background = activity.getDrawable(R.drawable.drive_topic_choice)
                setPaddingRelative(dp(4), dp(6), dp(4), dp(6))
                setTextColor(ColorStateList(
                    arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
                    intArrayOf(activity.getColor(R.color.observer_accent), activity.getColor(R.color.observer_text)),
                ))
            }, RadioGroup.LayoutParams(0, -1, 1f).apply {
                if (index > 0) marginStart = dp(5)
            })
        }
        rangeGroup.check(rangeIds.getValue(releaseRange))
        view.addView(rangeGroup, LinearLayout.LayoutParams(-1, -2))
        view.addView(heading(R.string.drive_suggested_topics),
            LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(14) })
        labels.forEachIndexed { index, label ->
            val id = View.generateViewId()
            suggestions.getOrNull(index)?.let { idsToQuery[id] = it.second }
            group.addView(RadioButton(activity).apply {
                this.id = id
                setText(label)
                textSize = 14f
                setTextColor(ColorStateList(
                    arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
                    intArrayOf(activity.getColor(R.color.observer_accent), activity.getColor(R.color.observer_text)),
                ))
                buttonTintList = textColors
                background = activity.getDrawable(R.drawable.drive_topic_choice)
                gravity = Gravity.CENTER_VERTICAL
                minHeight = dp(48)
                setPaddingRelative(dp(8), dp(4), dp(12), dp(4))
            }, RadioGroup.LayoutParams(-1, -2).apply { bottomMargin = dp(5) })
        }
        customId = group.getChildAt(group.childCount - 1).id
        view.addView(group, LinearLayout.LayoutParams(-1, -2))
        view.addView(topicInput, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(4) })
        view.addView(heading(R.string.drive_time_heading), LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(12) })
        view.addView(timeInput, LinearLayout.LayoutParams(-1, -2))
        view.addView(TextView(activity).apply {
            setText(R.string.drive_preferences_help)
            textSize = 13f
            setTextColor(activity.getColor(R.color.observer_muted))
            setPaddingRelative(dp(4), dp(6), dp(4), 0)
        })
        val selected = idsToQuery.entries.firstOrNull { it.value == topic }?.key ?: customId
        topicInput.setText(if (selected == customId) topic else "")
        timeInput.setText(minutes?.toString().orEmpty())
        group.setOnCheckedChangeListener { _, checked -> updateCustom(checked) }
        group.check(selected)
        updateCustom(selected)
    }

    fun selection(): DriveTuning? {
        val rawMinutes = timeInput.text.toString().trim()
        val minutes = rawMinutes.toIntOrNull()
        if (rawMinutes.isNotEmpty() && minutes !in 1..1440) {
            timeInput.error = activity.getString(R.string.drive_budget_invalid)
            timeInput.requestFocus()
            return null
        }
        val checked = group.checkedRadioButtonId
        val topic = if (checked == customId) topicInput.text.toString().trim() else idsToQuery[checked].orEmpty()
        if (checked == customId && topic.isEmpty()) {
            topicInput.error = activity.getString(R.string.drive_custom_invalid)
            topicInput.requestFocus()
            return null
        }
        val range = rangeIds.entries.firstOrNull { it.value == rangeGroup.checkedRadioButtonId }?.key
            ?: DriveReleaseRange.ANY
        return DriveTuning(topic, minutes, range)
    }

    private fun updateCustom(checked: Int) {
        topicInput.visibility = if (checked == customId) View.VISIBLE else View.GONE
        if (checked != customId) topicInput.clearFocus()
    }

    private fun field(label: Int, type: Int, maximum: Int) = EditText(activity).apply {
        hint = activity.getString(label)
        inputType = type
        setSingleLine()
        textSize = 14f
        minHeight = dp(48)
        background = activity.getDrawable(R.drawable.observer_log_background)
        setPaddingRelative(dp(12), dp(8), dp(12), dp(8))
        setTextColor(activity.getColor(R.color.observer_text))
        setHintTextColor(activity.getColor(R.color.observer_muted))
        filters = arrayOf(InputFilter.LengthFilter(maximum))
        isSaveEnabled = false
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
    }

    private fun heading(label: Int) = TextView(activity).apply {
        setText(label)
        textSize = 13f
        setTextColor(activity.getColor(R.color.observer_muted))
        setPaddingRelative(dp(4), 0, dp(4), dp(6))
        ViewCompat.setAccessibilityHeading(this, true)
    }

    private fun dp(value: Int) = (value * activity.resources.displayMetrics.density + 0.5f).toInt()
}
