package com.afshar.spotifysessionobserver

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.concurrent.Executors

class HistoryActivity : Activity() {
    private val state by lazy { BackupState(this) }
    private val repository by lazy { HistoryRepository(state) }
    private val requests = Executors.newSingleThreadExecutor()
    private val artwork by lazy { HistoryArtwork(applicationContext) }
    private lateinit var title: TextView
    private lateinit var description: TextView
    private lateinit var status: TextView
    private lateinit var action: Button
    private lateinit var sections: LinearLayout
    private lateinit var filters: LinearLayout
    private lateinit var list: ListView
    private lateinit var briefFilter: Switch
    private val rows = mutableListOf<HistoryRow>()
    private var cards = emptyList<HistoryCard>()
    private val expanded = mutableSetOf<String>()
    private var pageLoaded = false
    private var hasMore = false
    private val isArchive get() = mode != HistoryMode.SESSIONS && mode != HistoryMode.SESSION_PLAYS
    private val configured get() = BuildConfig.PROJECT_REF.isNotBlank() && BuildConfig.PUBLISHABLE_KEY.isNotBlank()
    private var mode=HistoryMode.ARCHIVE
    private var archiveFilter=HistoryMode.ARCHIVE
    private var minutes: Int?=null
    private var detail: HistoryRow?=null
    private var identity: BackupIdentity?=null
    @Volatile private var revision=0
    private val accountListener=SharedPreferences.OnSharedPreferenceChangeListener { _,key ->
        if(key==null || key=="user" || key=="generation") {
            if(identity!=BackupIdentity.read(state)) {
                detail=null
                if(mode==HistoryMode.SESSION_PLAYS) mode=HistoryMode.SESSIONS
                reset()
            }
        }
    }

    override fun onCreate(savedInstanceState:Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_history)
        title=findViewById(R.id.history_title)
        description=findViewById(R.id.history_description)
        status=findViewById(R.id.history_status)
        action=findViewById(R.id.history_action)
        sections=findViewById(R.id.history_sections)
        filters=findViewById(R.id.history_filters)
        briefFilter=findViewById(R.id.history_hide_brief)
        list=findViewById(R.id.history_list)
        list.adapter=RowAdapter()
        briefFilter.setOnCheckedChangeListener { _, _ ->
            expanded.clear()
            changeRows()
            if (pageLoaded) showPageStatus()
            list.setSelection(0)
        }
        list.setOnItemClickListener { _,_,index,_ ->
            val card=cards.getOrNull(index) ?: return@setOnItemClickListener
            val row=card.row
            if (identity?.matches(state)!=true) { reset();return@setOnItemClickListener }
            if (card.groupSize > 1) {
                if (!expanded.add(row.key)) expanded.remove(row.key)
                changeRows()
            } else if (mode==HistoryMode.SESSIONS && row.session!=null && row.run!=null) {
                detail=row; mode=HistoryMode.SESSION_PLAYS; reset()
            } else {
                val url=spotifyItemUrl(row.uri) ?: return@setOnItemClickListener
                try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                catch (_: ActivityNotFoundException) {
                    Toast.makeText(this,R.string.history_link_unavailable,Toast.LENGTH_SHORT).show()
                }
            }
        }
        findViewById<View>(R.id.history_back).setOnClickListener { goBack() }
        WindowCompat.setDecorFitsSystemWindows(window,false)
        val root=findViewById<View>(R.id.history_root)
        val base=root.paddingLeft to root.paddingRight
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val b=insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(base.first+b.left,b.top,base.second+b.right,b.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    override fun onStart() {
        super.onStart()
        state.prefs.registerOnSharedPreferenceChangeListener(accountListener)
    }
    override fun onStop() {
        state.prefs.unregisterOnSharedPreferenceChangeListener(accountListener)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (revision==0 || identity!=BackupIdentity.read(state)) reset()
    }

    override fun onDestroy() {
        revision++
        requests.shutdownNow()
        artwork.close()
        super.onDestroy()
    }

    @Deprecated("Uses native back handling on older Android versions.")
    override fun onBackPressed() { goBack() }

    private fun goBack() {
        if (mode==HistoryMode.SESSION_PLAYS) { detail=null;mode=HistoryMode.SESSIONS;reset() }
        else finish()
    }

    private fun buttons(group: LinearLayout, items: List<Triple<String,Boolean,()->Unit>>) {
        group.removeAllViews()
        group.isVisible=items.isNotEmpty()
        for ((label,selected,click) in items) {
            group.addView(Button(this,null,android.R.attr.borderlessButtonStyle).apply {
                layoutParams=LinearLayout.LayoutParams(0,LinearLayout.LayoutParams.WRAP_CONTENT,1f).apply {
                    marginEnd=dp(4); bottomMargin=dp(6)
                }
                minWidth=0; minimumWidth=0; minHeight=dp(48); minimumHeight=dp(48)
                setPadding(dp(6),0,dp(6),0)
                background=getDrawable(R.drawable.history_filter)
                text=label; isAllCaps=false; isSelected=selected
                setTextColor(getColor(if(selected) android.R.color.black else R.color.observer_text))
                setOnClickListener { click() }
            })
        }
    }

    private fun reset() {
        revision++
        rows.clear()
        expanded.clear()
        pageLoaded=false
        hasMore=false
        changeRows()
        list.setSelection(0)
        identity=BackupIdentity.read(state)
        briefFilter.isVisible=isArchive && configured && identity!=null
        val inSessions=mode==HistoryMode.SESSIONS || mode==HistoryMode.SESSION_PLAYS
        title.text=detail?.let(::sessionTitle) ?: getString(R.string.history_title)
        description.setText(if(inSessions) R.string.history_sessions_description else R.string.history_archive_description)
        buttons(sections, if(detail!=null) emptyList() else listOf(
            Triple(getString(R.string.history_archive),!inSessions) {mode=archiveFilter;reset()},
            Triple(getString(R.string.history_sessions),inSessions) {mode=HistoryMode.SESSIONS;reset()},
        ))
        buttons(filters, when(mode) {
            HistoryMode.SESSION_PLAYS -> emptyList()
            HistoryMode.SESSIONS -> listOf(5,15,30).map { m ->
                Triple(getString(R.string.history_minutes,m),minutes==m) {minutes=m;reset()}
            }
            else -> listOf(HistoryMode.ARCHIVE to R.string.history_all,
                HistoryMode.MUSIC to R.string.history_music, HistoryMode.PODCAST to R.string.history_podcasts).map { (m,label) ->
                Triple(getString(label),archiveFilter==m) {archiveFilter=m;mode=m;reset()}
            }
        })
        action.isVisible=false
        when {
            !configured -> status.setText(R.string.history_not_configured)
            identity==null -> {
                status.setText(R.string.history_sign_in_description)
                offer(R.string.backup_setup) { showBackupSettings(this) }
            }
            mode==HistoryMode.SESSIONS && minutes==null -> status.setText(R.string.history_choose_window)
            else -> load(false)
        }
    }

    private fun load(more:Boolean) {
        val account=identity ?: return
        val request=HistoryRequest(mode,minutes,detail?.run,detail?.session,if(more) rows.lastOrNull() else null)
        val token=++revision
        pageLoaded=false
        status.setText(R.string.history_loading)
        action.isVisible=false
        requests.execute {
            fun active() = revision==token && !Thread.currentThread().isInterrupted
            if(!active()) return@execute
            val result=runCatching { repository.page(account,request,::active) }
            runOnUiThread {
                if(revision!=token || isFinishing || isDestroyed) return@runOnUiThread
                if(!account.matches(state)){reset();return@runOnUiThread}
                val page=result.getOrNull()
                if(page!=null){
                    rows.addAll(page.take(PAGE_SIZE))
                    hasMore=page.size>PAGE_SIZE
                    pageLoaded=true
                    changeRows()
                    showPageStatus()
                    if(hasMore) offer(R.string.history_more) {load(true)}
                    return@runOnUiThread
                }
                val failure=result.exceptionOrNull()
                when {
                    failure is SyncFailure && failure.action==SyncFailure.Action.SIGN_IN -> {
                        status.setText(R.string.history_sign_in_description)
                        offer(R.string.backup_sign_in) {showBackupSettings(this,true)}
                    }
                    failure is HistoryAccessExpired -> {
                        status.setText(R.string.history_sign_in_description)
                        offer(R.string.backup_sign_in) {showBackupSettings(this,true)}
                    }
                    failure is HistoryAccessDenied -> status.setText(R.string.history_not_enabled)
                    else -> {
                        status.setText(R.string.history_error)
                        offer(R.string.history_retry) {load(more)}
                    }
                }
            }
        }
    }

    private fun offer(label:Int,click:()->Unit) {
        action.setText(label)
        action.isVisible=true
        action.setOnClickListener { click() }
    }

    private fun changeRows() {
        cards = if (isArchive) archiveCards(rows, briefFilter.isChecked, expanded)
            else rows.map { HistoryCard(it) }
        (list.adapter as BaseAdapter).notifyDataSetChanged()
    }

    private fun showPageStatus() {
        status.text = when {
            cards.isNotEmpty() -> ""
            isArchive && briefFilter.isChecked && rows.isNotEmpty() ->
                getString(if (hasMore) R.string.history_filtered_more else R.string.history_filtered_empty)
            else -> getString(R.string.history_empty)
        }
    }
    private fun dp(value:Int)=(value*resources.displayMetrics.density+0.5f).toInt()
    private fun rowDate(row:HistoryRow):String = runCatching {
        val zone = when {
            row.timezone!=null -> ZoneId.of(row.timezone)
            mode==HistoryMode.SESSION_PLAYS && detail?.timezone!=null -> ZoneId.of(detail?.timezone)
            else -> ZoneId.systemDefault()
        }
        val timeStyle = if (isArchive) FormatStyle.MEDIUM else FormatStyle.SHORT
        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM,timeStyle)
            .withZone(zone).format(Instant.parse(row.at))
    }.getOrDefault(row.at)
    private fun duration(ms:Long):String {
        val sec=ms.coerceAtLeast(0)/1000
        return if(sec>=3600) getString(R.string.history_duration_hours,sec/3600,(sec/60)%60)
        else getString(R.string.history_duration,sec/60,sec%60)
    }
    private fun kind(row:HistoryRow):String = getString(when(row.kind) {
        "music" -> R.string.history_music
        "podcast" -> R.string.history_podcast
        "mixed" -> R.string.history_mixed
        "audiobook" -> R.string.history_audiobook
        else -> R.string.history_unknown
    })
    private fun sessionTitle(row:HistoryRow)=getString(when(row.title) {
        "morning" -> R.string.history_morning
        "midday" -> R.string.history_midday
        "afternoon" -> R.string.history_afternoon
        "evening" -> R.string.history_evening
        "night" -> R.string.history_night
        else -> R.string.history_session
    })

    private inner class RowAdapter:BaseAdapter() {
        override fun getCount()=cards.size
        override fun getItem(position:Int)=cards[position]
        override fun getItemId(position:Int)=position.toLong()
        override fun isEnabled(position:Int)=getItem(position).let {
            mode==HistoryMode.SESSIONS || it.groupSize > 1 || spotifyItemUrl(it.row.uri)!=null
        }
        override fun getViewTypeCount() = 2
        override fun getItemViewType(position: Int) = if (isArchive) 0 else 1

        override fun getView(position:Int,convertView:View?,parent:ViewGroup):View {
            val card=getItem(position)
            val row=card.row
            val untitled = getString(R.string.history_untitled)
            if (!isArchive) {
                val sessions = mode == HistoryMode.SESSIONS
                val item = (convertView as? ObserverMediaCard) ?: ObserverMediaCard(this@HistoryActivity).apply {
                    layoutParams = android.widget.AbsListView.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                    )
                }
                val featuredTitle = row.featuredTitle?.takeIf { it.isNotBlank() }
                val name = if (sessions) featuredTitle ?: sessionTitle(row)
                    else row.title?.takeIf { it.isNotBlank() } ?: untitled
                val category = if (sessions && featuredTitle != null) {
                    "${sessionTitle(row)} · ${kind(row)}"
                } else kind(row)
                val byline = if (sessions) row.featuredSubtitle else row.subtitle
                val playCount = row.playCount?.let {
                    resources.getQuantityString(R.plurals.history_group_count, it, it)
                }
                val meta = listOfNotNull(rowDate(row),
                    getString(R.string.history_supported_duration, duration(row.listenedMs)),
                    playCount,
                    row.elapsedMs?.let { getString(R.string.history_elapsed_duration, duration(it)) },
                    if (row.resumed) getString(R.string.history_resumed) else null,
                ).joinToString(" · ")
                item.bind(category, name, byline?.takeUnless { it == name }, meta)
                artwork.bind(item.art, if (sessions) row.featuredUri else row.uri)
                return item
            }
            val item=(convertView as? HistoryItemView) ?: HistoryItemView()
            item.setPaddingRelative(dp(if(card.child) 30 else 12),dp(10),dp(12),dp(10))
            item.name.text=row.title?.takeIf{it.isNotBlank()} ?: untitled
            item.details.text=listOfNotNull(row.subtitle?.takeIf{it.isNotBlank()},kind(row)).joinToString(" · ")
            val groupLabel = if(card.groupSize > 1) resources.getQuantityString(
                R.plurals.history_group_count,card.groupSize,card.groupSize,
            ) else null
            val groupAction = if(card.groupSize <= 1) null else getString(
                if(row.key in expanded) R.string.history_collapse_plays else R.string.history_expand_plays,
            )
            item.meta.text=listOfNotNull(rowDate(row),if(groupLabel==null) duration(row.listenedMs) else null,
                groupLabel,groupAction).joinToString(" · ")
            artwork.bind(item.art,row.uri)
            return item
        }
    }

    private inner class HistoryItemView:LinearLayout(this@HistoryActivity) {
        val art=ImageView(context).apply {
            layoutParams=LayoutParams(dp(54),dp(54)).apply {marginEnd=dp(12)}
            importantForAccessibility=IMPORTANT_FOR_ACCESSIBILITY_NO
            setBackgroundResource(R.drawable.observer_icon_background)
        }
        val name=TextView(context).apply {
            setTextColor(getColor(R.color.observer_text))
            textSize=16f
            typeface=android.graphics.Typeface.create("sans-serif-medium",android.graphics.Typeface.NORMAL)
        }
        val details=TextView(context).apply {setTextColor(getColor(R.color.observer_muted));textSize=13f}
        val meta=TextView(context).apply {setTextColor(getColor(R.color.observer_muted));textSize=12f}
        init {
            orientation=HORIZONTAL
            gravity=android.view.Gravity.CENTER_VERTICAL
            layoutParams=android.widget.AbsListView.LayoutParams(LayoutParams.MATCH_PARENT,LayoutParams.WRAP_CONTENT)
            setBackgroundResource(R.drawable.observer_surface)
            addView(art)
            addView(LinearLayout(context).apply {
                orientation=VERTICAL
                layoutParams=LayoutParams(0,LayoutParams.WRAP_CONTENT,1f)
                addView(name);addView(details);addView(meta)
            })
        }
    }
}
