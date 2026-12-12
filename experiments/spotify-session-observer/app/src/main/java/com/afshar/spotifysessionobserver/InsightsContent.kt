package com.afshar.spotifysessionobserver

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.isVisible
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.text.NumberFormat

internal class InsightsContent(
    private val context: Context,
    private val content: LinearLayout,
    private val openTrack: (String) -> Unit,
) {
    var bindCover: ((ImageView, String?) -> Unit)? = null
    var loadPodcasts: (((Result<PodcastInsights>) -> Unit) -> Unit)? = null
    var loadMusic: ((String?, (Result<SyncedMusic>) -> Unit) -> Unit)? = null
    private val layoutPreferences = context.getSharedPreferences("insights_presentation", Context.MODE_PRIVATE)
    private var currentLayout = if (layoutPreferences.getBoolean("quick_read", false)) InsightsLayout.QUICK_READ
        else InsightsLayout.EDITORIAL
    private val quickRead get() = currentLayout == InsightsLayout.QUICK_READ
    private val textColor = color(R.color.observer_text)
    private val muted = color(R.color.observer_muted)
    private val green = color(R.color.observer_accent)
    private val chartTrack = color(R.color.insights_chart_track)
    private val headings = context.resources.getFont(R.font.insights_figtree)
    private val whole = NumberFormat.getIntegerInstance()
    private val decimal = NumberFormat.getNumberInstance().apply { maximumFractionDigits = 1 }
    private val cohorts = listOf(
        Cohort("previous", R.string.insights_familiar, R.drawable.ic_insights_repeat, muted),
        Cohort("first", R.string.insights_new, R.drawable.ic_insights_sparkles, green),
        Cohort("unknown", R.string.insights_unknown, R.drawable.ic_insights_unknown, color(R.color.insights_unknown)),
    )

    fun render(overview: InsightsOverview, favorites: InsightsFavorites) {
        content.removeAllViews()
        content.addView(Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            id = R.id.insights_layout_selector
            isAllCaps = false
            minimumHeight = dp(48)
            setTextColor(muted)
            text = str(R.string.insights_layout, str(currentLayout.label))
            setOnClickListener {
                PopupMenu(context, this).apply {
                    InsightsLayout.entries.forEach { option ->
                        menu.add(0, option.ordinal + 1, option.ordinal, str(option.label))
                            .setCheckable(true).isChecked = currentLayout == option
                    }
                    menu.setGroupCheckable(0, true, true)
                    setOnMenuItemClickListener { item ->
                        selectLayout(InsightsLayout.entries[item.itemId - 1], overview, favorites)
                        true
                    }
                    show()
                }
            }
        }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { gravity = Gravity.END })
        loadPodcasts?.let(::addPodcastPanel)
        familiarity(overview, sectionContainer())
        if (overview.years.isNotEmpty()) discovery(overview, sectionContainer())
        revisiting(favorites, sectionContainer(), overview.archiveCutoff, overview.metricVersion)
    }

    internal fun selectLayout(option: InsightsLayout, overview: InsightsOverview, favorites: InsightsFavorites) {
        if (currentLayout == option) return
        currentLayout = option
        layoutPreferences.edit().putBoolean("quick_read", quickRead).apply()
        render(overview, favorites)
        content.findViewById<View>(R.id.insights_layout_selector)?.requestFocus()
    }

    private fun sectionContainer(): LinearLayout {
        if (!quickRead) return content
        return column().apply {
            background = context.getDrawable(R.drawable.observer_surface)
            setPadding(dp(18), dp(18), dp(18), dp(18))
            content.addView(this, spacing(bottom = 12))
        }
    }

    private fun familiarity(overview: InsightsOverview, container: LinearLayout) = with(container) {
        if (quickRead) section(this, R.string.insights_familiar_kicker)
        else section(this, R.string.insights_familiar_kicker)
        if (overview.musicHours > 0 || overview.listenedMs > 0) {
            val score = overview.cohorts["previous"]?.durationPct ?: 0.0
            if (quickRead) {
                val fresh = overview.cohorts["first"]?.durationPct ?: 0.0
                val familiarLabel = str(R.string.insights_quick_familiar, percent(score))
                val freshLabel = str(R.string.insights_quick_new, percent(fresh))
                val answer = android.text.SpannableString("$familiarLabel · $freshLabel").apply {
                    setSpan(android.text.style.ForegroundColorSpan(green),
                        length - freshLabel.length, length, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                addView(heading("", 26f).apply { this.text = answer }, spacing(bottom = 4))
                addView(text(str(R.string.insights_quick_listening_time), 13f, muted), spacing(bottom = 12))
            } else {
                addView(heading(percent(score), 66f, 900), spacing(bottom = 2))
                addView(heading(str(R.string.insights_familiar_statement), 22f), spacing(bottom = 16))
            }
            val visible = cohorts.filter { it.key != "unknown" || (overview.cohorts[it.key]?.durationPct ?: 0.0) > 0 }
            val split = row().apply {
                background = rounded(chartTrack, 12)
                clipToOutline = true
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            visible.forEach { cohort ->
                val weight = overview.cohorts[cohort.key]?.durationPct ?: 0.0
                if (weight.isFinite() && weight > 0) split.addView(View(context).apply {
                    setBackgroundColor(cohort.color)
                }, LinearLayout.LayoutParams(0, MATCH_PARENT, weight.toFloat()))
            }
            addView(split, LinearLayout.LayoutParams(MATCH_PARENT, dp(12)).apply { bottomMargin = dp(12) })
            if (quickRead) {
                addView(row().apply {
                    gravity = Gravity.TOP
                    visible.forEach { cohort ->
                        val share = overview.cohorts[cohort.key]
                        addView(column().apply {
                            setPaddingRelative(0, 0, dp(4), 0)
                            addView(row().apply {
                                addView(View(context).apply {
                                    background = rounded(cohort.color, 2)
                                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                                }, LinearLayout.LayoutParams(dp(8), dp(8)).apply { marginEnd = dp(4) })
                                addView(text(str(cohort.label), 11f, muted))
                            })
                            addView(text(percent(share?.durationPct ?: 0.0), 19f, textColor, true))
                            addView(text(hours((share?.minutes ?: 0.0) / 60), 12f, muted))
                        }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                    }
                }, spacing(bottom = 2))
            } else {
                visible.forEach { cohort ->
                    val share = overview.cohorts[cohort.key]
                    val legend = row().apply { minimumHeight = dp(36) }
                    legend.addView(icon(cohort.icon), LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                        marginEnd = dp(8)
                    })
                    legend.addView(text(str(cohort.label), 14f), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                    legend.addView(text(percent(share?.durationPct ?: 0.0), 16f, textColor, true))
                    legend.addView(text(hours((share?.minutes ?: 0.0) / 60), 13f, muted).apply {
                        minWidth = dp(76)
                        gravity = Gravity.END
                        setPaddingRelative(dp(8), 0, 0, 0)
                    })
                    addView(legend)
                }
            }
        } else {
            addView(text(str(R.string.insights_share_missing), 15f, muted), spacing(bottom = 8))
        }
        addView(text(str(if (overview.metricVersion >= 2) R.string.insights_first_definition_v2
            else R.string.insights_first_definition), 12f, muted), spacing(top = 12))
        addView(text(str(R.string.insights_totals, count(overview.tracks), count(overview.musicRecords),
            hours(overview.musicHours)), 12f, muted), spacing(top = 8))
        if (overview.metricVersion >= 2 && overview.zeroRecords > 0) {
            addView(text(str(R.string.insights_zero_records, count(overview.zeroRecords)), 12f, muted), spacing(top = 4))
        }
        if (overview.cohorts.isNotEmpty()) disclosure(this, R.id.insights_play_details, R.string.insights_play_details) { details ->
            details.addView(text(str(R.string.insights_sustained_definition), 12f, muted), spacing(bottom = 6))
            val hasSustained = overview.cohorts.values.any { it.sustainedRecords > 0 }
            cohorts.forEach { cohort ->
                overview.cohorts[cohort.key]?.let { share ->
                    details.addView(text(str(R.string.insights_cohort_counts, str(cohort.label),
                        count(share.records), percent(share.recordPct), count(share.sustainedRecords),
                        sharePercent(share.sustainedPct, hasSustained)), 13f, muted), spacing(bottom = 6))
                }
            }
        }
    }

    private fun discovery(overview: InsightsOverview, container: LinearLayout) = with(container) {
        if (quickRead) {
            section(this, R.string.insights_discovery_kicker)
            addView(heading(str(R.string.insights_quick_discovery_title), 20f), spacing(bottom = 4))
            addView(text(str(R.string.insights_quick_discovery_subtitle), 12f, muted), spacing(bottom = 10))
        } else {
            divider(this)
            section(this, R.string.insights_discovery_kicker)
            addView(heading(str(R.string.insights_discovery_title), 24f), spacing(bottom = 12))
        }
        val utcCutoff = overview.archiveCutoff?.let {
            runCatching { Instant.parse(it).atOffset(ZoneOffset.UTC) }.getOrNull()
        }
        val partialYear = utcCutoff?.takeUnless { it.monthValue == 12 && it.dayOfMonth == 31 }?.year
        addView(row().apply {
            addView(View(context), LinearLayout.LayoutParams(dp(60), 1))
            addView(row().apply {
                for ((index, label) in listOf("0", "50", "100%").withIndex()) {
                    addView(text(label, 11f, muted).apply {
                        gravity = when (index) { 0 -> Gravity.START; 1 -> Gravity.CENTER; else -> Gravity.END }
                    }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                }
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(View(context), LinearLayout.LayoutParams(dp(60), 1))
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }, spacing(bottom = 2))
        overview.years.sortedBy { it.year }.forEach { year ->
            val pct = year.firstDurationPct?.takeIf { it.isFinite() }?.coerceIn(0.0, 100.0)
            val line = row().apply { minimumHeight = dp(34) }
            val label = text(
                countYear(year.year) + if (year.year == partialYear) "*" else "", 14f, textColor, true,
            ).apply {
                minWidth = dp(52)
                if (year.year == partialYear) contentDescription =
                    str(R.string.insights_partial_year_label, countYear(year.year))
            }
            line.addView(label, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = dp(8) })
            val track = View(context).apply {
                val fill = ClipDrawable(rounded(green, 10), Gravity.START, ClipDrawable.HORIZONTAL)
                background = android.graphics.drawable.LayerDrawable(arrayOf(rounded(chartTrack, 10), fill))
                fill.level = ((pct ?: 0.0) * 100).toInt()
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            line.addView(track, LinearLayout.LayoutParams(0, dp(12), 1f))
            line.addView(text(if (pct != null) percent(pct) else str(R.string.insights_percent_unavailable),
                14f, textColor, pct != null).apply {
                minWidth = dp(60)
                gravity = Gravity.END
                setPaddingRelative(dp(8), 0, 0, 0)
            }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
            addView(line, spacing())
        }
        if (partialYear != null && overview.years.any { it.year == partialYear }) {
            addView(text(str(R.string.insights_partial_year_note, countYear(partialYear),
                insightsDate(overview.archiveCutoff.orEmpty())), 12f, muted), spacing(top = 8))
        }
        disclosure(this, R.id.insights_year_details, R.string.insights_year_details) { details ->
            overview.years.sortedBy { it.year }.forEach { year ->
                details.addView(text(str(R.string.insights_year_counts, countYear(year.year),
                    count(year.firstRecords), count(year.previousRecords), count(year.unknownRecords)),
                    13f, muted), spacing(bottom = 8))
            }
        }
    }

    private fun revisiting(favorites: InsightsFavorites, container: LinearLayout, archiveCutoff: String?, metricVersion: Int) = with(container) {
        if (quickRead) {
            section(this, R.string.insights_revisiting_kicker)
            addView(heading(str(R.string.insights_quick_revisiting_title), 20f), spacing(bottom = 4))
            addView(text(str(if (metricVersion >= 2) R.string.insights_quick_revisiting_subtitle_v2
                else R.string.insights_quick_revisiting_subtitle), 12f, muted), spacing(bottom = 8))
        } else {
            divider(this)
            section(this, R.string.insights_revisiting_kicker)
            addView(heading(str(R.string.insights_revisiting_title), 24f), spacing(bottom = 8))
            addView(text(str(if (metricVersion >= 2) R.string.insights_favorites_description_v2
                else R.string.insights_favorites_description), 14f, muted), spacing(bottom = 12))
        }
        if (favorites.tracks.isEmpty()) {
            addView(column().apply {
                background = context.getDrawable(R.drawable.observer_surface)
                setPadding(dp(18), dp(18), dp(18), dp(18))
                addView(heading(str(R.string.insights_favorites_empty_title), 18f), spacing(bottom = 4))
                addView(text(str(R.string.insights_favorites_empty), 14f, muted))
            })
            return@with
        }

        val list = column()
        fun showTracks(visible: List<InsightTrack>) {
            list.removeAllViews()
            val initialCount = minOf(visible.size, 6)
            visible.take(initialCount).forEachIndexed { index, track ->
                list.addView(favoriteCard(index + 1, track), spacing(bottom = 12))
            }
            if (visible.size > initialCount) {
                val remaining = column().apply { id = R.id.insights_remaining_tracks; isVisible = false }
                list.addView(remaining)
                val button = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
                    id = R.id.insights_show_tracks
                    text = str(R.string.insights_show_tracks, count(visible.size))
                    setTextColor(textColor)
                    isAllCaps = false
                    minimumHeight = dp(48)
                    background = ripple(rounded(Color.TRANSPARENT, 28).apply { setStroke(dp(1), muted) })
                    setOnClickListener {
                        if (remaining.childCount == 0) visible.drop(initialCount).forEachIndexed { index, track ->
                            remaining.addView(favoriteCard(index + initialCount + 1, track), spacing(bottom = 12))
                        }
                        val expanded = !remaining.isVisible
                        remaining.isVisible = expanded
                        text = if (expanded) str(R.string.insights_show_fewer)
                            else str(R.string.insights_show_tracks, count(visible.size))
                        setExpanded(this, expanded)
                    }
                    setExpanded(this, false)
                }
                list.addView(button, spacing(top = 10))
            }
        }

        val summary = column().apply { isVisible = false }
        val checkToggle = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            id = R.id.insights_music_check
            text = str(R.string.insights_music_check)
            setTextColor(green)
            isAllCaps = false
            minimumHeight = dp(48)
            setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.ic_insights_chevron, 0)
            compoundDrawablePadding = dp(8)
            background = ripple(rounded(color(R.color.observer_tint_surface), 20))
        }
        addView(checkToggle, spacing(bottom = 10))
        addView(summary, spacing(bottom = 10))
        addView(list)
        showTracks(favorites.tracks)

        fun checkMusic() {
            val load = loadMusic ?: return
            checkToggle.isEnabled = false
            summary.removeAllViews()
            summary.isVisible = true
            summary.addView(text(str(R.string.insights_music_checking), 14f, muted).apply {
                accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            })
            load(archiveCutoff) { result ->
                if (summary.parent !== container) return@load
                checkToggle.isEnabled = true
                summary.removeAllViews()
                result.fold(onSuccess = { music ->
                    renderMusicSummary(summary, music)
                    val (visible, hidden) = filterObservedTracks(favorites.tracks, music.lastSeenByUri.keys)
                    if (hidden > 0) summary.addView(
                        text(str(R.string.insights_music_filtered, count(hidden)), 13f, muted), spacing(top = 8),
                    )
                    showTracks(visible)
                }, onFailure = { error ->
                    summary.addView(text(str(if (error is InsightsNotReady) R.string.insights_music_not_ready
                        else R.string.insights_music_error), 14f, muted))
                    if (error !is InsightsNotReady) summary.addView(Button(context).apply {
                        setText(R.string.insights_retry)
                        isAllCaps = false
                        minimumHeight = dp(48)
                        setOnClickListener { checkMusic() }
                    }, spacing(top = 8))
                })
            }
        }
        checkToggle.setOnClickListener { checkMusic() }

        addView(text(str(R.string.insights_spotify_note), 12f, muted), spacing(top = 12))
    }

    private fun favoriteCard(rank: Int, track: InsightTrack): View =
        ObserverMediaCard(context, bindCover).apply {
            val title = track.title?.takeIf { it.isNotBlank() } ?: str(R.string.insights_untitled)
            val artist = track.artist?.takeIf { it.isNotBlank() && it != title }
            val days = context.resources.getQuantityString(R.plurals.insights_days, track.sustainedDays, track.sustainedDays)
            val evidence = mutableListOf<String>()
            if (track.sustainedWeeks > 0) evidence.add(context.resources
                .getQuantityString(R.plurals.insights_weeks, track.sustainedWeeks, track.sustainedWeeks))
            evidence.add(days)
            if (track.positiveRecords > 0) evidence.add(str(R.string.insights_positive_plays, count(track.positiveRecords)))
            val meta = str(R.string.insights_track_summary, evidence.joinToString(" · "), insightsDate(track.lastRecordAt))
            bind(str(R.string.insights_favorite_card_rank, count(rank), str(R.string.history_music)), title,
                artist, meta, track.uri)
            if (spotifyItemUrl(track.uri) != null) {
                isFocusable = true
                setOnClickListener { openTrack(track.uri) }
                contentDescription = str(
                    R.string.insights_track_open, listOfNotNull(title, artist, meta).joinToString(". "),
                )
                for (index in 0 until childCount) getChildAt(index).importantForAccessibility =
                    View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            }
        }

    private fun addPodcastPanel(load: ((Result<PodcastInsights>) -> Unit) -> Unit) {
        val panel = column().apply {
            isVisible = false
            background = context.getDrawable(R.drawable.observer_surface)
            setPadding(dp(18), dp(18), dp(18), dp(18))
        }
        var loading = false
        var data: PodcastInsights? = null
        fun fetch() {
            if (loading) return
            loading = true
            panel.removeAllViews()
            panel.addView(text(str(R.string.insights_podcasts_loading), 14f, muted).apply {
                accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            })
            load { result ->
                loading = false
                if (panel.parent !== content) return@load
                panel.removeAllViews()
                result.fold(onSuccess = {
                    data = it
                    renderPodcasts(panel, it)
                }, onFailure = {
                    panel.addView(text(str(if (it is InsightsNotReady) R.string.insights_podcasts_not_ready
                        else R.string.insights_podcasts_error), 14f, muted))
                    if (it !is InsightsNotReady) panel.addView(Button(context).apply {
                        setText(R.string.insights_retry)
                        isAllCaps = false
                        minimumHeight = dp(48)
                        setOnClickListener { fetch() }
                    })
                })
            }
        }
        content.addView(Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            id = R.id.insights_podcast_toggle
            setText(R.string.insights_podcasts_open)
            setTextColor(green)
            isAllCaps = false
            minimumHeight = dp(48)
            setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.ic_insights_chevron, 0)
            compoundDrawablePadding = dp(8)
            background = ripple(rounded(color(R.color.observer_tint_surface), 20))
            setExpanded(this, false)
            setOnClickListener {
                panel.isVisible = !panel.isVisible
                setExpanded(this, panel.isVisible)
                if (panel.isVisible && data == null) fetch()
            }
        }, spacing(bottom = 10))
        content.addView(panel, spacing(bottom = 18))
    }

    private fun renderPodcasts(panel: LinearLayout, data: PodcastInsights) = with(panel) {
        addView(heading(str(R.string.insights_podcasts_title), 24f), spacing(bottom = 8))
        renderSyncedPodcasts(this, data.synced)
        data.archiveCutoff?.let {
            addView(text(str(R.string.insights_podcasts_archive, insightsDate(it)), 12f, muted), spacing(bottom = 8))
        }
        if (data.records == 0L) {
            addView(text(str(R.string.insights_podcasts_missing), 14f, muted))
            return@with
        }
        addView(heading(str(R.string.insights_podcasts_hours, duration(data.listenedMs)), 20f), spacing(bottom = 6))
        addView(text(str(R.string.insights_podcasts_totals, count(data.episodes), count(data.shows),
            count(data.records)), 13f, muted))
        if (data.years.isNotEmpty()) {
            addView(heading(str(R.string.insights_podcasts_years), 17f), spacing(top = 18, bottom = 8))
            val max = data.years.maxOf { it.listenedMs }.coerceAtLeast(1)
            data.years.forEach { year ->
                val bar = View(context).apply {
                    val fill = ClipDrawable(rounded(green, 10), Gravity.START, ClipDrawable.HORIZONTAL)
                    background = android.graphics.drawable.LayerDrawable(arrayOf(rounded(chartTrack, 10), fill))
                    fill.level = ((year.listenedMs.toDouble() / max).coerceIn(0.0, 1.0) * 10_000).toInt()
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                }
                addView(row().apply {
                    minimumHeight = dp(32)
                    addView(text(countYear(year.year), 14f).apply { minWidth = dp(48) })
                    addView(bar, LinearLayout.LayoutParams(0, dp(10), 1f))
                    addView(text(duration(year.listenedMs), 13f, muted).apply {
                        gravity = Gravity.END
                        minWidth = dp(73)
                        setPaddingRelative(dp(8), 0, 0, 0)
                    })
                })
            }
        }
        if (data.topShows.isNotEmpty()) {
            addView(heading(str(R.string.insights_podcasts_top_shows), 17f), spacing(top = 18, bottom = 8))
            data.topShows.forEach { show ->
                addView(ObserverMediaCard(context).apply {
                    bind(str(R.string.history_podcast), show.title, null,
                        str(R.string.insights_podcasts_show_stats, duration(show.listenedMs), count(show.episodes)))
                }, spacing(bottom = 12))
            }
        }
        addView(text(str(R.string.insights_podcasts_scope), 12f, muted), spacing(top = 8))
    }

    private fun renderSyncedPodcasts(panel: LinearLayout, data: SyncedPodcasts?) {
        val recent = column().apply {
            background = rounded(color(R.color.observer_tint_surface), 20)
            setPaddingRelative(dp(14), dp(12), dp(14), dp(12))
        }
        panel.addView(recent, spacing(bottom = 16))
        recent.addView(heading(str(R.string.insights_podcasts_synced), 18f), spacing(bottom = 6))
        if (data == null) {
            recent.addView(text(str(R.string.insights_podcasts_synced_error), 13f, muted))
            return
        }
        if (data.latest.isEmpty() && !data.incomplete) {
            recent.addView(text(str(R.string.insights_podcasts_synced_empty), 13f, muted))
            return
        }
        if (data.latest.isNotEmpty()) recent.addView(text(str(R.string.insights_podcasts_synced_summary,
            count(data.captures), count(data.distinctEpisodes)), 13f, muted))
        data.latest.forEach { session ->
            val label = insightsDate(Instant.ofEpochMilli(session.lastSeenMs).toString())
            recent.addView(text(str(R.string.insights_podcasts_synced_capture, label), 12f, muted, true),
                spacing(top = 12))
            session.episodes.take(3).forEach { episode ->
                val title = episode.title ?: str(R.string.insights_podcasts_unknown_episode)
                recent.addView(ObserverMediaCard(context, bindCover).apply {
                    bind(str(R.string.history_podcast), title, episode.show?.takeUnless { it == title }, uri = episode.uri)
                    isFocusable = true
                    setOnClickListener { openTrack(episode.uri) }
                }, spacing(top = 8))
            }
            if (session.episodes.size > 3) recent.addView(text(str(R.string.insights_podcasts_synced_more,
                count(session.episodes.size - 3)), 12f, muted), spacing(top = 4))
        }
        if (data.incomplete) recent.addView(text(str(R.string.insights_podcasts_synced_partial), 12f, muted), spacing(top = 8))
        recent.addView(text(str(R.string.insights_podcasts_synced_scope), 12f, muted), spacing(top = 8))
    }

    private fun renderMusicSummary(panel: LinearLayout, data: SyncedMusic) = with(panel) {
        if (data.captures == 0 && data.lastSeenByUri.isEmpty()) {
            addView(text(str(R.string.insights_music_empty), 14f, muted))
        } else {
            val latest = data.lastSeenByUri.values.maxOrNull()
            val latestLabel = latest?.let { insightsDate(Instant.ofEpochMilli(it).toString()) }
                ?: str(R.string.insights_unknown_date)
            addView(text(str(R.string.insights_music_summary, count(data.lastSeenByUri.size), count(data.captures),
                latestLabel), 14f, muted))
        }
        if (data.incomplete) addView(text(str(R.string.insights_music_partial), 12f, muted), spacing(top = 6))
        addView(text(str(R.string.insights_music_scope), 12f, muted), spacing(top = 6))
    }

    private fun duration(ms: Long): String = when {
        ms >= 3_600_000 -> hours(ms / 3_600_000.0)
        ms in 1 until 60_000 -> str(R.string.insights_podcasts_under_minute)
        else -> str(R.string.insights_podcasts_minutes, count(ms / 60_000))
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
        str(if (expanded) R.string.insights_expanded else R.string.insights_collapsed))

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

    private fun icon(res: Int) = ImageView(context).apply {
        setImageResource(res)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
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
    private fun ripple(background: GradientDrawable) =
        RippleDrawable(ColorStateList.valueOf(0x30FFFFFF), background, rounded(Color.WHITE, 8))
    private fun color(id: Int) = context.getColor(id)
    private fun dp(value: Int) = (value * context.resources.displayMetrics.density + 0.5f).toInt()
    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)
    private fun count(value: Number) = whole.format(value)
    private fun countYear(year: Int) = year.toString()
    private fun percent(value: Double) = str(R.string.insights_percent, decimal.format(value))
    private fun sharePercent(value: Double, hasDenominator: Boolean): String =
        if (hasDenominator) percent(value) else str(R.string.insights_percent_unavailable)
    private fun hours(value: Double) = str(R.string.insights_hours, decimal.format(value))

    private data class Cohort(val key: String, val label: Int, val icon: Int, val color: Int)
}

internal fun insightsDate(value: String): String = runCatching {
    DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)
        .withZone(ZoneOffset.UTC).format(Instant.parse(value))
}.getOrDefault(value)

internal enum class InsightsLayout(val label: Int) {
    EDITORIAL(R.string.insights_layout_editorial),
    QUICK_READ(R.string.insights_layout_quick),
}
