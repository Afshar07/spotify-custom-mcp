package com.afshar.spotifysessionobserver

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.view.Gravity
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat

internal class PickerSheet(
    private val activity: Activity, title: Int, context: String,
    private val bottom: Boolean = false,
) {
    internal val content: View = activity.layoutInflater.inflate(R.layout.dialog_picker_sheet, null)
    private val rows = content.findViewById<LinearLayout>(R.id.picker_sheet_rows)
    private val dialog = AlertDialog.Builder(activity).setView(content).create()

    init {
        content.findViewById<TextView>(R.id.picker_sheet_title).setText(title)
        content.findViewById<TextView>(R.id.picker_sheet_context).text = context
        content.findViewById<Button>(R.id.picker_sheet_close).setOnClickListener { dismiss() }
    }

    fun form(view: View, submit: () -> Unit) {
        rows.addView(view)
        content.findViewById<Button>(R.id.picker_sheet_primary).apply {
            visibility = View.VISIBLE
            setOnClickListener { submit() }
        }
    }

    fun group(label: Int) {
        rows.addView(TextView(activity).apply {
            text = activity.getString(label)
            textSize = 13f
            setTextColor(activity.getColor(R.color.observer_muted))
            setPadding(dp(4), dp(8), dp(4), dp(6))
            ViewCompat.setAccessibilityHeading(this, true)
        })
    }

    fun row(label: Int, hint: Int?, warning: Boolean = false, action: () -> Unit) {
        val row = LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(48)
            background = activity.getDrawable(R.drawable.observer_log_background)
            val ripple = android.content.res.ColorStateList.valueOf(0x221ED760)
            foreground = android.graphics.drawable.RippleDrawable(ripple, null,
                activity.getDrawable(R.drawable.observer_log_background))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            isFocusable = true
            contentDescription = listOfNotNull(label, hint).joinToString(". ") { activity.getString(it) }
            accessibilityDelegate = object : View.AccessibilityDelegate() {
                override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                    super.onInitializeAccessibilityNodeInfo(host, info)
                    info.className = Button::class.java.name
                }
            }
            setOnClickListener { dismiss(); action() }
        }
        val words = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            addView(TextView(activity).apply {
                setText(label)
                textSize = 15f
                setTextColor(activity.getColor(if (warning) R.color.observer_warning else R.color.observer_text))
            })
            hint?.let { subtitle -> addView(TextView(activity).apply {
                setText(subtitle)
                textSize = 12f
                setTextColor(activity.getColor(R.color.observer_muted))
            }) }
        }
        row.addView(words, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(ImageView(activity).apply {
            setImageResource(R.drawable.ic_observer_forward)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LinearLayout.LayoutParams(dp(18), dp(18)).apply { marginStart = dp(8) })
        rows.addView(row, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(4) })
    }

    fun show() {
        if (bottom) {
            content.isFocusableInTouchMode = true
            content.requestFocus()
        }
        dialog.show()
        dialog.window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            if (bottom) {
                setGravity(Gravity.BOTTOM)
                setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or
                    android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
            }
            setLayout(minOf(activity.resources.displayMetrics.widthPixels - dp(24), dp(420)).coerceAtLeast(1), -2)
        }
    }

    fun dismiss() = dialog.dismiss()
    private fun dp(value: Int) = (value * activity.resources.displayMetrics.density + 0.5f).toInt()
}
