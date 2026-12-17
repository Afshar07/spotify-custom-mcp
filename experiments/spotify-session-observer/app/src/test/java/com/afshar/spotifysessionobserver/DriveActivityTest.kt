package com.afshar.spotifysessionobserver

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.os.Looper
import android.widget.ImageView
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.Locale
import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.RadioGroup
import android.widget.TextView
import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowAlertDialog

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], qualifiers = "w393dp-h873dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DriveActivityTest {
    @Test fun opensFromHomeAndDisclosesKeyOnlyAfterConnect() {
        val intent = Robolectric.buildActivity(MainActivity::class.java).create().use { controller ->
            val home = controller.get()
            home.findViewById<View>(R.id.open_drive).performClick()
            shadowOf(home).nextStartedActivity
        }
        assertEquals(DriveActivity::class.java.name, intent.component?.className)
        Robolectric.buildActivity(DriveActivity::class.java, intent).setup().use { controller ->
            val picker = controller.get()
            val connect = picker.findViewById<Button>(R.id.drive_get)
            assertEquals(picker.getString(R.string.drive_connect), connect.text)
            assertEquals(View.GONE, picker.findViewById<View>(R.id.drive_result).visibility)
            assertEquals(View.GONE, picker.findViewById<View>(R.id.drive_preferences).visibility)
            render(picker, "picker-connect")
            assertFalse(visibleText(picker.findViewById(android.R.id.content)).contains(picker.getString(R.string.drive_key)))
            connect.performClick()
            val dialog = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(dialog.isShowing)
            assertTrue(visibleText(dialog.window!!.decorView).contains(picker.getString(R.string.drive_key)))
            dialog.dismiss()
        }
    }

    @Test fun episodeLeadsAndProgressActionsStayInMoreOptions() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            picker.getSharedPreferences("drive-picker", Context.MODE_PRIVATE).edit().putString("access", "fixture").apply()
            picker.showPick(null)
            assertEquals(View.VISIBLE, picker.findViewById<View>(R.id.drive_preferences).visibility)
            assertEquals(picker.getString(R.string.drive_find), picker.findViewById<Button>(R.id.drive_get).text)
            render(picker, "picker-ready")
            picker.showPick(fixture())
            assertEquals(View.GONE, picker.findViewById<View>(R.id.drive_empty_card).visibility)
            val root = picker.findViewById<View>(android.R.id.content)
            assertTrue(visibleText(root).contains("How a team built its internal AI tools"))
            assertTrue(visibleText(root).contains("Start at the beginning"))
            assertFalse(visibleText(root).contains("Save my place"))
            render(picker, "picker-episode")
            picker.findViewById<Button>(R.id.drive_more).performClick()
            assertTrue(ShadowAlertDialog.getLatestAlertDialog().isShowing)
            ShadowAlertDialog.getLatestAlertDialog().dismiss()
        }
    }

    @Test @Config(qualifiers = "w320dp-h640dp-xhdpi")
    fun compactPhoneKeepsTheEpisodeReadable() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            picker.showPick(fixture().put("startSeconds", 1600))
            val root = picker.findViewById<View>(android.R.id.content)
            assertTrue(visibleText(root).contains("Resume at 26:40"))
            render(picker, "picker-episode-compact", 320, 640)
        }
    }

    @Test
    @Config(qualifiers = "w320dp-h640dp-xhdpi")
    fun spotifyProgressShowsTimelineAndContinueActionThenClearsForFreshPick() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            val episodeId = "d".repeat(22)
            picker.showPick(fixture().put("spotifyEpisodeId", episodeId).put("minutes", 43).put("startSeconds", 984)
                .put("spotifyProgress", JSONObject().put("positionSeconds", 984).put("totalSeconds", 2551)))
            val root = picker.findViewById<View>(android.R.id.content)
            assertTrue(visibleText(root).contains("Continue listening"))
            assertTrue(visibleText(root).contains("16:24 of 42:31 · 26:07 left"))
            assertFalse(visibleText(root).contains("Start at the beginning"))
            val open = picker.findViewById<Button>(R.id.drive_open)
            assertEquals("Continue in Spotify", open.text.toString())
            render(picker, "picker-spotify-progress", 320, 640)
            open.performClick()
            assertEquals("spotify:episode:$episodeId", shadowOf(picker).nextStartedActivity.dataString)
            picker.showPick(fixture().put("spotifyEpisodeId", episodeId))
            assertTrue(visibleText(root).contains("Start at the beginning"))
            assertFalse(visibleText(root).contains("26:07 left"))
        }
    }

    @Test fun usesEpisodeArtFirstAndFallsBackToShowArt() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            val episodeArt = "https://i.scdn.co/image/mockepisode"
            val showArt = "https://i.scdn.co/image/mockshow"
            val cache = ArtworkDiskCache(File(picker.cacheDir, "spotify-cover-previews-v1"))
            fun seed(url: String, color: Int) {
                val bitmap = Bitmap.createBitmap(20, 20, Bitmap.Config.ARGB_8888).apply { eraseColor(color) }
                ByteArrayOutputStream().use { out ->
                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
                    cache.write(url, out.toByteArray())
                }
                bitmap.recycle()
            }
            fun assertArt(color: Int) {
                val art = (picker.findViewById<ViewGroup>(R.id.drive_card).getChildAt(0) as ObserverMediaCard).art
                val deadline = System.nanoTime() + 2_000_000_000L
                fun pixel() = (art.drawable as? BitmapDrawable)?.bitmap?.getPixel(0, 0)
                while (pixel() != color && System.nanoTime() < deadline) {
                    Thread.sleep(10)
                    shadowOf(Looper.getMainLooper()).idle()
                }
                assertEquals(color, pixel())
                assertEquals(ImageView.ScaleType.FIT_CENTER, art.scaleType)
            }
            try {
                seed(episodeArt, Color.BLUE)
                seed(showArt, Color.MAGENTA)
                picker.showPick(fixture().put("artworkUrl", episodeArt).put("showArtworkUrl", showArt))
                assertArt(Color.BLUE)
                picker.showPick(fixture().put("showArtworkUrl", showArt))
                assertArt(Color.MAGENTA)
            } finally {
                cache.remove(episodeArt)
                cache.remove(showArt)
            }
        }
    }

    @Test fun missingArtworkUsesSpotifyMetadataAndDateOnTheCard() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val activity = controller.get()
            val card = activity.findViewById<PodcastRecommendationCard>(R.id.drive_card)
            val art = (card.getChildAt(0) as ObserverMediaCard).art
            val episodeId = "6XIpElH43NYNdARg5GShHh"
            val imageUrl = "https://image-cdn-fa.spotifycdn.com/image/ab6772ab000015be87c9a28c6b02b7eb1e6ae8d1"
            val so = "h".repeat(22)
            val fixtureBitmap = Bitmap.createBitmap(20, 20, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.CYAN) }
            val imageBytes = ByteArrayOutputStream().use { out ->
                fixtureBitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
                out.toByteArray()
            }
            fixtureBitmap.recycle()
            val requested = java.util.concurrent.CopyOnWriteArrayList<String>()
            HistoryArtwork(fetch = { url, _ ->
                requested.add(url.toExternalForm())
                when {
                    url.host == "open.spotify.com" && Uri.parse(url.toExternalForm()).getQueryParameter("url")
                        == "https://open.spotify.com/episode/$episodeId" -> throw IOException("Episode thumbnail unavailable")
                    url.host == "open.spotify.com" && Uri.parse(url.toExternalForm()).getQueryParameter("url")
                        == "https://open.spotify.com/show/$so" -> JSONObject().put("thumbnail_url", imageUrl)
                            .toString().toByteArray()
                    url.toExternalForm() == imageUrl -> imageBytes
                    else -> throw IOException("Unexpected artwork request")
                }
            }).use { loader ->
                card.bind(fixture().put("spotifyEpisodeId", episodeId).put("spotifyShowId", so)
                    .put("releaseDate", "2026-11-20"), loader)
                val deadline = System.nanoTime() + 2_000_000_000L
                fun pixel() = (art.drawable as? BitmapDrawable)?.bitmap?.getPixel(0, 0)
                while (pixel() != Color.CYAN && System.nanoTime() < deadline) {
                    Thread.sleep(10)
                    shadowOf(Looper.getMainLooper()).idle()
                }
                assertEquals(Color.CYAN, pixel())
                assertEquals(listOf(
                    "https://open.spotify.com/oembed?url=" + Uri.encode("https://open.spotify.com/episode/$episodeId"),
                    "https://open.spotify.com/oembed?url=" + Uri.encode("https://open.spotify.com/show/$so"),
                    imageUrl,
                ), requested.toList())
                assertTrue(visibleText(card).contains("Nov 20, 2026"))
            }
        }
        assertEquals("Nov 2026", formatDriveReleaseDate("2026-11", Locale.US))
        assertEquals("2026", formatDriveReleaseDate("2026", Locale.US))
        assertNull(formatDriveReleaseDate("2026-02-31", Locale.US))
        assertNull(formatDriveReleaseDate("", Locale.US))
    }

    @Test fun pickerUsesCachedPublisherArtAndClearsItForUnknownEpisodes() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            val episode = "https://changelog.com/podcast/201"
            val source = publisherPodcastCovers(episode).first().toExternalForm()
            val cachedArt = System.getenv("OBSERVER_SHOW_ART_SAMPLE")?.let { File(it).readBytes() }
                ?: ByteArrayOutputStream().use { out ->
                    val image = Bitmap.createBitmap(40, 40, Bitmap.Config.ARGB_8888)
                    image.eraseColor(Color.MAGENTA)
                    image.compress(Bitmap.CompressFormat.PNG, 100, out)
                    image.recycle()
                    out.toByteArray()
                }
            val cache = ArtworkDiskCache(File(picker.cacheDir, "spotify-cover-previews-v1"))
            cache.write(source, cachedArt)
            try {
                picker.showPick(fixture().put("url", episode)
                    .put("title", "Why SQLite succeeded as a database")
                    .put("show", "Changelog Interviews").put("minutes", 79)
                    .put("description", "Richard Hipp explains how SQLite began, and how it became a widely used database.")
                    .put("reason", "A builder explains the decisions behind a tool engineers use every day."))
                val card = picker.findViewById<ViewGroup>(R.id.drive_card)
                val art = (card.getChildAt(0) as ObserverMediaCard).art
                val deadline = System.nanoTime() + 5_000_000_000L
                while (art.drawable !is BitmapDrawable && System.nanoTime() < deadline) {
                    Thread.sleep(10)
                    shadowOf(Looper.getMainLooper()).idle()
                }
                assertTrue(art.drawable is BitmapDrawable)
                assertEquals(ImageView.ScaleType.FIT_CENTER, art.scaleType)
                if (System.getenv("OBSERVER_SHOW_ART_SAMPLE") != null) render(picker, "picker-real-cover")
                picker.showPick(fixture().put("url", "https://example.com/new"))
                assertEquals(ImageView.ScaleType.CENTER_INSIDE, art.scaleType)
                assertNull(art.tag)
            } finally {
                cache.remove(source)
            }
        }
    }

    @Test fun opensTheExactCatalogEpisodeAndShowsOfflineInstructions() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            picker.showPick(fixture().put("url", "https://changelog.com/podcast/201"))
            picker.findViewById<Button>(R.id.drive_open).performClick()
            val intent = shadowOf(picker).nextStartedActivity
            assertEquals("com.spotify.music", intent.getPackage())
            assertEquals("spotify:episode:0UZ6mJUgl2qZkKWvfpatdY", intent.dataString)
            render(picker, "picker-spotify-actions")
            picker.findViewById<Button>(R.id.drive_download).performClick()
            val download = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(visibleText(download.window!!.decorView).contains(picker.getString(R.string.drive_download_help)))
            download.dismiss()
            picker.findViewById<Button>(R.id.drive_save_episode).performClick()
            val manualSave = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(visibleText(manualSave.window!!.decorView).contains(picker.getString(R.string.drive_save_manual)))
            assertFalse(visibleText(manualSave.window!!.decorView).contains(picker.getString(R.string.drive_enable_direct_save)))
            manualSave.dismiss()
            picker.showPick(fixture().put("url", "https://changelog.com/podcast/201"), saveAvailable = true)
            picker.findViewById<Button>(R.id.drive_save_episode).performClick()
            val save = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(visibleText(save.window!!.decorView).contains(picker.getString(R.string.drive_enable_direct_save)))
            save.dismiss()
            picker.findViewById<Button>(R.id.drive_more).performClick()
            val options = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(visibleText(options.window!!.decorView).contains(picker.getString(R.string.drive_options_listening)))
            assertTrue(visibleText(options.window!!.decorView).contains(picker.getString(R.string.drive_options_recommendations)))
            renderView(options.findViewById<View>(R.id.picker_sheet_root)!!, "picker-more-options", 360, 640)
            options.dismiss()
            picker.showPick(fixture().put("spotifyEpisodeId", "https://example.com"))
            assertEquals(View.GONE, picker.findViewById<Button>(R.id.drive_download).visibility)
            assertEquals(picker.getString(R.string.drive_open_publisher), picker.findViewById<Button>(R.id.drive_open).text)
        }
    }

    @Test
    @Config(qualifiers = "w320dp-h640dp-xhdpi")
    fun tuneDriveLetsYouChooseOrEnterATopicWithOptionalTime() {
        Robolectric.buildActivity(DriveActivity::class.java).setup().use { controller ->
            val picker = controller.get()
            val form = TuneDriveForm(picker, "", null)
            val range = form.view.getChildAt(1) as RadioGroup
            val group = form.view.getChildAt(3) as RadioGroup
            val custom = form.view.getChildAt(4) as EditText
            val time = form.view.getChildAt(6) as EditText
            range.getChildAt(1).performClick()
            assertEquals(DriveReleaseRange.MONTH, form.selection()?.releaseRange)
            range.getChildAt(2).performClick()
            assertEquals(DriveReleaseRange.TWO_MONTHS, form.selection()?.releaseRange)
            range.getChildAt(0).performClick()
            assertEquals(DriveReleaseRange.ANY, form.selection()?.releaseRange)
            assertEquals(DriveReleaseRange.TWO_MONTHS,
                TuneDriveForm(picker, "", null, DriveReleaseRange.fromApi("two_months")).selection()?.releaseRange)
            assertEquals(DriveTuning("", null), form.selection())
            assertEquals(View.GONE, custom.visibility)
            group.getChildAt(1).performClick()
            assertEquals(DriveTuning("MCP AI tools", null), form.selection())
            time.setText("35")
            assertEquals(DriveTuning("MCP AI tools", 35), form.selection())
            group.getChildAt(group.childCount - 1).performClick()
            assertEquals(View.VISIBLE, custom.visibility)
            assertNull(form.selection())
            custom.setText("  systems in practice  ")
            time.setText("1441")
            assertNull(form.selection())
            time.setText("")
            assertEquals(DriveTuning("systems in practice", null), form.selection())
            group.getChildAt(0).performClick()
            assertEquals(DriveTuning("", null), form.selection())

            picker.showPick(fixture())
            picker.findViewById<Button>(R.id.drive_more).performClick()
            val more = ShadowAlertDialog.getLatestAlertDialog()
            val rows = more.findViewById<ViewGroup>(R.id.picker_sheet_rows)!!
            val option = (0 until rows.childCount).map(rows::getChildAt).first {
                it.contentDescription?.startsWith(picker.getString(R.string.drive_preferences)) == true
            }
            option.performClick()
            val tune = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(tune.isShowing)
            assertEquals(android.view.Gravity.BOTTOM, tune.window!!.attributes.gravity)
            val title = tune.findViewById<TextView>(R.id.picker_sheet_title)!!
            assertEquals(picker.getString(R.string.drive_preferences), title.text)
            val sheet = tune.findViewById<ViewGroup>(R.id.picker_sheet_root)!!
            assertTrue(visibleText(sheet).contains(picker.getString(R.string.drive_range_month)))
            assertTrue(visibleText(sheet).contains(picker.getString(R.string.drive_range_two_months)))
            renderView(sheet, "tune-this-drive-compact", 308, 590)
            val submit = sheet.findViewById<View>(R.id.picker_sheet_primary)
            assertTrue(submit.isShown)
            val bounds = android.graphics.Rect(0, 0, submit.width, submit.height)
            sheet.offsetDescendantRectToMyCoords(submit, bounds)
            assertTrue(bounds.top >= 0)
            assertTrue(bounds.bottom <= sheet.height)
            assertTrue(submit.height >= 48 * sheet.resources.displayMetrics.density)
            tune.dismiss()
        }
    }

    @Test fun positionUsesMinutesAndSeconds() {
        assertEquals(1600, parsePodcastPosition("26:40"))
        assertEquals(0, parsePodcastPosition("0:00"))
        assertNull(parsePodcastPosition("12:72"))
        assertNull(parsePodcastPosition("2"))
        assertNull(parsePodcastPosition("-1:15"))
        assertNull(parsePodcastPosition("1440:01"))
    }

    private fun fixture() = JSONObject()
        .put("pickId", "fixture")
        .put("title", "How a team built its internal AI tools")
        .put("show", "Engineering in Practice")
        .put("minutes", 94)
        .put("description", "An engineering lead explains what the team built, what broke, and how they knew it was helping.")
        .put("reason", "A practical AI story, not a product pitch.")
        .put("durationLabel", "Good across a few drives")
        .put("startSeconds", 0)

    private fun visibleText(view: View): String {
        if (view.visibility != View.VISIBLE) return ""
        if (view is TextView) return view.text.toString().ifEmpty { view.hint?.toString().orEmpty() }
        return if (view is ViewGroup) (0 until view.childCount).joinToString("\n") { visibleText(view.getChildAt(it)) } else ""
    }

    private fun render(picker: DriveActivity, name: String, widthDp: Int = 393, heightDp: Int = 873) {
        val root = picker.findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
        renderView(root, name, widthDp, heightDp)
    }

    private fun renderView(root: View, name: String, widthDp: Int, heightDp: Int) {
        val width = (widthDp * root.resources.displayMetrics.density).toInt()
        val height = (heightDp * root.resources.displayMetrics.density).toInt()
        root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        root.layout(0, 0, width, height)
        val target = System.getenv("OBSERVER_PICKER_PREVIEW_DIR") ?: return
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        try {
            root.draw(Canvas(bitmap))
            File(target, "$name.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally {
            bitmap.recycle()
        }
    }
}
