package com.afshar.spotifysessionobserver

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.isVisible
import java.text.NumberFormat
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Renders a [DashboardData] snapshot into the dashboard content column. Pure
 * presentation: it never touches the network, the repository, or account state,
 * so it is covered by [DashboardPresentationTest] with in-memory fixtures.
 */
internal class DashboardContent(
    private val context: Context,
    private val content: LinearLayout,
    private val openTrack: (String) -> Unit,
) {
    var bindCover: ((ImageView, String?) -> Unit)? = null
    private val textColor = color(R.color.observer_text)
    private val muted = color(R.color.observer_muted)
    private val green = color(R.color.observer_accent)
    private val estimate = color(R.color.dashboard_estimate)
    private val podcast = color(R.color.dashboard_podcast)
    private val chartTrack = color(R.color.insights_chart_track)
    private val headings = context.resources.getFont(R.font.insights_figtree)
    private val whole = NumberFormat.getIntegerInstance()

    fun render(data: DashboardData) {
        content.removeAllViews()
        if (data.totalMs == 0L) {
            empty(data)
            return
        }
        hero(data)
        sources(data)
        media(data)
        trend(data)
        topTracks(data)
        coverage(data)
    }

    private fun empty(data: DashboardData) {
        content.addView(column().apply {
            background = context.getDrawable(R.drawable.observer_surface)
            setPadding(dp(18), dp(18), dp(18), dp(18))
            addView(heading(str(R.string.dashboard_no_data_title), 20f), spacing(bottom = 4))
            addView(text(str(R.string.dashboard_no_data), 14f, muted))
        })
        coverage(data)
    }

    private fun hero(data: DashboardData) = with(content) {
        section(this, R.string.dashboard_hero_kicker)
        addView(heading(duration(data.totalMs), 64f, 900), spacing(bottom = 2))
        addView(heading(str(if (data.estimatedMs > 0) R.string.dashboard_total_estimated
            else R.string.dashboard_total_reported), 20f), spacing(bottom = 6))
        val observed = data.observedThrough?.let(::insightsDate)
        addView(text(if (observed != null) str(R.string.dashboard_observed_through, observed)
            else str(R.string.dashboard_observed_missing), 13f, muted), spacing(bottom = 12))
    }

    private fun sources(data: DashboardData) = with(content) {
        divider(this)
        section(this, R.string.dashboard_sources_kicker)
        legend(data.reportedMs, R.string.dashboard_reported, green)
        legend(data.estimatedMs, R.string.dashboard_estimated, estimate)
        addView(text(str(R.string.dashboard_sources_scope), 12f, muted), spacing(top = 10))
    }

    private fun media(data: DashboardData) = with(content) {
        divider(this)
        section(this, R.string.dashboard_media_kicker)
        legend(data.musicMs, R.string.dashboard_music, green)
        legend(data.podcastMs, R.string.dashboard_podcasts, podcast)
    }

    private fun trend(data: DashboardData) = with(content) {
        if (data.daily.isEmpty()) return@with
        divider(this)
        section(this, R.string.dashboard_trend_kicker)
        addView(heading(str(R.string.dashboard_trend_title), 24f), spacing(bottom = 12))
        val recent = data.daily.takeLast(7)
        val max = recent.maxOf { it.totalMs }.coerceAtLeast(1)
        recent.forEach { day ->
            val line = row().apply { minimumHeight = dp(34) }
            line.addView(text(dayLabel(day.date), 13f, textColor, true).apply {
                minWidth = dp(44)
            }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = dp(8) })
            val bar = View(context).apply {
                val fill = ClipDrawable(rounded(green, 10), Gravity.START, ClipDrawable.HORIZONTAL)
                background = LayerDrawable(arrayOf(rounded(chartTrack, 10), fill))
                fill.level = ((day.totalMs.toDouble() / max).coerceIn(0.0, 1.0) * 10_000).toInt()
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
                contentDescription = str(R.string.dashboard_trend_day, dayLabel(day.date),
                    duration(day.totalMs), duration(day.musicMs), duration(day.podcastMs))
            }
            line.addView(bar, LinearLayout.LayoutParams(0, dp(12), 1f))
            line.addView(text(duration(day.totalMs), 13f, muted).apply {
                gravity = Gravity.END
                minWidth = dp(64)
                setPaddingRelative(dp(8), 0, 0, 0)
            }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
            addView(line, spacing())
        }
        if (data.daily.size > 7) {
            addView(text(str(R.string.dashboard_trend_recent), 12f, muted), spacing(top = 8))
        }
        disclosure(this, R.id.dashboard_day_details, R.string.dashboard_day_details) { details ->
            data.daily.forEach { day ->
                details.addView(text(str(R.string.dashboard_day_breakdown, dayLabel(day.date),
                    duration(day.reportedMs), duration(day.estimatedMs),
                    duration(day.musicMs), duration(day.podcastMs)), 13f, muted), spacing(bottom = 6))
            }
        }
    }

    private fun topTracks(data: DashboardData) = with(content) {
        if (data.topTracks.isEmpty()) return@with
        divider(this)
        section(this, R.string.dashboard_top_kicker)
        addView(heading(str(R.string.dashboard_top_title), 24f), spacing(bottom = 12))
        data.topTracks.forEachIndexed { index, track ->
            val title = track.title?.takeIf { it.isNotBlank() } ?: str(R.string.dashboard_untitled)
            val artist = track.artist?.takeIf { it.isNotBlank() && it != title }
            val meta = listOf(
                str(R.string.dashboard_reported_short, duration(track.reportedMs)),
                str(R.string.dashboard_estimated_short, duration(track.estimatedMs)),
            ).joinToString(" · ")
            addView(ObserverMediaCard(context, bindCover).apply {
                bind(str(R.string.dashboard_track_rank, count(index + 1)), title, artist, meta, track.uri)
                if (spotifyItemUrl(track.uri) != null) {
                    isFocusable = true
                    setOnClickListener { openTrack(track.uri) }
                    contentDescription = str(R.string.dashboard_track_open,
                        listOfNotNull(title, artist, meta).joinToString(". "))
                    for (i in 0 until childCount) getChildAt(i).importantForAccessibility =
                        View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                }
            }, spacing(bottom = 12))
        }
        addView(text(str(R.string.dashboard_top_scope), 12f, muted), spacing(top = 8))
    }

    private fun coverage(data: DashboardData) = with(content) {
        divider(this)
        section(this, R.string.dashboard_coverage_kicker)
        addView(heading(str(R.string.dashboard_coverage_title), 20f), spacing(bottom = 8))
        val notes = mutableListOf<String>()
        notes.add(str(R.string.dashboard_coverage_utc))
        notes.add(str(R.string.dashboard_coverage_missing_days))
        notes.add(str(R.string.dashboard_coverage_today_partial))
        data.musicCutoff?.let { notes.add(str(R.string.dashboard_coverage_music_cutoff, insightsDate(it))) }
        data.podcastCutoff?.let { notes.add(str(R.string.dashboard_coverage_podcast_cutoff, insightsDate(it))) }
        data.observedThrough?.let { notes.add(str(R.string.dashboard_coverage_observed, insightsDate(it))) }
        notes.forEach { note -> addView(text("• $note", 13f, muted), spacing(bottom = 6)) }
    }

    private fun legend(value: Long, label: Int, color: Int) {
        content.addView(row().apply {
            minimumHeight = dp(30)
            addView(View(context).apply {
                background = rounded(color, 2)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }, LinearLayout.LayoutParams(dp(8), dp(8)).apply { marginEnd = dp(6) })
            addView(text(str(label), 13f), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(text(duration(value), 14f, textColor, true))
        })
    }

    private fun disclosure(parent: LinearLayout, id: Int, label: Int, populate: (LinearLayout) -> Unit) {
        val details = column().apply { isVisible = false }
        val toggle = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            this.id = id
            setText(label)
            setTextColor(textColor)
            isAllCaps = false
            minimumHeight = dp(48)
            setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.ic_insights_chevron, 0)
            compoundDrawablePadding = dp(6)
            setOnClickListener {
                if (details.childCount == 0) populate(details)
                details.isVisible = !details.isVisible
                setExpanded(this, details.isVisible)
            }
            setExpanded(this, false)
        }
        parent.addView(toggle, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        parent.addView(details, spacing())
    }

    private fun setExpanded(view: View, expanded: Boolean) = ViewCompat.setStateDescription(view,
        str(if (expanded) R.string.dashboard_expanded else R.string.dashboard_collapsed))

    private fun divider(parent: LinearLayout) = parent.addView(View(context).apply {
        setBackgroundColor(chartTrack)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }, LinearLayout.LayoutParams(MATCH_PARENT, dp(1)).apply { topMargin = dp(20); bottomMargin = dp(22) })

    private fun section(parent: LinearLayout, label: Int) =
        parent.addView(text(str(label), 12f, green, true).apply { letterSpacing = 0.08f }, spacing(bottom = 12))

    private fun heading(value: String, size: Float, weight: Int = 800) =
        text(value, size, textColor, true).apply {
            typeface = headings
            fontVariationSettings = "'wght' $weight"
            ViewCompat.setAccessibilityHeading(this, true)
        }

    private fun text(value: String, size: Float, color: Int = textColor, bold: Boolean = false) =
        TextView(context).apply {
            text = value
            textSize = size
            setTextColor(color)
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }

    private fun row() = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
    private fun column() = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    private fun spacing(top: Int = 0, bottom: Int = 0) = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
        topMargin = dp(top); bottomMargin = dp(bottom)
    }
    private fun rounded(fill: Int, radius: Int) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(radius).toFloat()
    }
    private fun color(id: Int) = context.getColor(id)
    private fun dp(value: Int) = (value * context.resources.displayMetrics.density + 0.5f).toInt()
    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)
    private fun count(value: Number) = whole.format(value)
    private fun duration(ms: Long): String {
        if (ms in 1..59_999) return str(R.string.dashboard_under_minute)
        val minutes = ms.coerceAtLeast(0) / 60_000
        val hours = minutes / 60
        return if (hours > 0) str(R.string.dashboard_duration_hours, count(hours), count(minutes % 60))
            else str(R.string.dashboard_duration_minutes, count(minutes))
    }
    private fun dayLabel(date: String): String = runCatching {
        LocalDate.parse(date).format(DateTimeFormatter.ofPattern("MMM d", Locale.getDefault()))
    }.getOrDefault(date)
}
