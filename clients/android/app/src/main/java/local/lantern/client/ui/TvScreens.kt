package local.lantern.client.ui

import android.view.View
import android.widget.LinearLayout
import local.lantern.client.model.CatchupException
import local.lantern.client.model.CatchupPage
import local.lantern.client.model.CatchupView
import local.lantern.client.model.Recording
import local.lantern.client.model.Recordings
import local.lantern.client.model.TvChannel
import local.lantern.client.model.TvGuide
import local.lantern.client.model.TvProgramme
import local.lantern.client.model.clock
import local.lantern.client.net.ApiException
import local.lantern.client.playback.PlayerScreen
import java.text.DateFormat
import java.util.Date

private fun programmeLine(prefix: String, p: TvProgramme?): String? = p?.let {
    if (it.restricted) "$prefix: Restricted for this profile" else "$prefix: ${it.title}"
}

fun MainActivity.channels(query: String = "") {
    val p = app.profile ?: return profiles()
    val page = page("Live TV", back = { go { library() } }, menu = true)
    val search = ui.field(page.content, "Search channels")
    search.setText(query)
    ui.button(page.content, "Search channels") { go { channels(search.text.toString().trim()) } }
    ui.text(page.content, "Live TV can be paused and rewound when this Lantern server keeps a pause buffer for the channel and your profile has no content limits. Otherwise channels play live, and the player says why.", small = true, color = ui.muted)
    val list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    page.content.addView(list)
    val path = "tv?limit=100" + if (query.isNotEmpty()) "&q=" + enc(query) else ""
    load(page, "channels", retry = { go { channels(query) } }) {
        val guide = call(page, p.id) { api -> TvGuide.read(api.obj(path, profile = p.id)) }
        if (!page.live) return@load
        guide.warning?.let { ui.text(list, it, small = true, color = ui.muted) }
        when {
            guide.source == "not-configured" -> ui.text(list, "Live TV is not configured on this Lantern server.")
            guide.channels.isEmpty() -> ui.text(list, if (query.isEmpty()) "No channels are available for this profile." else "No channels match.")
        }
        for (c in guide.channels) {
            val caption = listOfNotNull(
                if (c.number > 0) "Channel ${c.number}" else null,
                c.group.takeIf { it.isNotBlank() },
                programmeLine("Now", c.now),
                if (!c.available) "Unavailable" else if (!c.playbackAllowed) "Not available for this profile now" else null,
            ).joinToString(" · ")
            card(page, list, c.name, caption, null) { go { channel(c.id) } }
        }
        if (guide.more) ui.text(list, "Showing the first ${guide.channels.size} of ${guide.total} channels. Search to narrow the list.", small = true, color = ui.muted)
        focusFirst(page)
    }
}

fun MainActivity.channel(channelId: String, notice: String? = null) {
    val p = app.profile ?: return profiles()
    val page = page("Channel", back = { go { channels() } }, menu = true)
    if (notice != null) page.say(notice)
    load(page, "the channel", retry = { go { channel(channelId) } }) {
        val c = call(page, p.id) { api -> TvChannel.read(api.obj("tv/channel/" + enc(channelId), profile = p.id)) }
        if (!page.live) return@load
        ui.heading(page.content, c.name)
        programmeLine("Now", c.now)?.let { ui.text(page.content, it) }
        c.now?.takeIf { !it.restricted && it.description.isNotBlank() }?.let { ui.text(page.content, it.description, small = true, color = ui.muted) }
        programmeLine("Next", c.next)?.let { ui.text(page.content, it, small = true, color = ui.muted) }
        when {
            !c.available -> ui.text(page.content, "This channel is unavailable right now.")
            !c.playbackAllowed -> ui.text(page.content, "This programme is not available for this profile right now.")
            else -> ui.button(page.content, "Watch live") { go { PlayerScreen.live(this, c) } }
        }
        // Past programmes (docs/provider-catchup.md). An older server (404) shows nothing.
        if (!c.sample) {
            val past = try {
                call(page, p.id) { api -> CatchupPage.read(api.obj("tv/catchup/" + enc(c.id), profile = p.id), c.id) }
            } catch (e: ApiException) {
                if (e.status != 404) ui.text(page.content, messageOf(e), small = true, color = ui.muted)
                null
            } catch (e: CatchupException) {
                ui.text(page.content, e.message ?: "", small = true, color = ui.muted)
                null
            }
            if (!page.live) return@load
            if (past != null) {
                if (past.status.available) {
                    val view = CatchupView(p.id, c, past.status, past.programmes, past.next, -1)
                    ui.button(page.content, "Earlier programmes") { go { catchup(c, view) } }
                } else past.status.message?.let { ui.text(page.content, it, small = true, color = ui.muted) }
            }
        }
        focusFirst(page)
    }
}

fun catchupTime(iso: String): String = try {
    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(java.time.Instant.parse(iso).toEpochMilli()))
} catch (_: Exception) {
    iso
}

/** Finished airings of one channel; the view (and focus) survives Back from the player. */
fun MainActivity.catchup(channel: TvChannel, view: CatchupView? = null, notice: String? = null) {
    val p = app.profile ?: return profiles()
    val page = page("Earlier on ${channel.name}", back = { go { channel(channel.id) } }, menu = true)
    if (notice != null) page.say(notice)
    load(page, "past programmes", retry = { go { catchup(channel) } }) {
        val current = view?.takeIf { it.profileId == p.id && it.channel.id == channel.id } ?: run {
            val first = call(page, p.id) { api -> CatchupPage.read(api.obj("tv/catchup/" + enc(channel.id), profile = p.id), channel.id) }
            CatchupView(p.id, channel, first.status, first.programmes, first.next, -1)
        }
        if (!page.live) return@load
        if (!current.status.available) ui.text(page.content, current.status.message ?: "Catch-up is not available for this channel.")
        else if (current.items.isEmpty()) ui.text(page.content, "No finished programmes are available for catch-up right now.")
        val shown = mutableListOf<View>()
        current.items.forEachIndexed { index, item ->
            val button = ui.button(page.content, "${catchupTime(item.start)} · ${item.title}") {
                go { PlayerScreen.catchup(this, channel, item, current.copy(focus = index)) }
            }
            if (!item.playable) {
                button.isEnabled = false
                item.message?.let { ui.text(page.content, it, small = true, color = ui.muted) }
            }
            shown += button
        }
        current.next?.let { cursor ->
            ui.button(page.content, "Older programmes") {
                go {
                    val more = try {
                        call(page, p.id) { api ->
                            CatchupPage.read(api.obj("tv/catchup/" + enc(channel.id) + "?cursor=" + enc(cursor), profile = p.id), channel.id)
                        }
                    } catch (e: ApiException) {
                        if (e.status == 409) return@go catchup(channel, null, "The past programme list changed. Showing the newest programmes again.")
                        throw e
                    }
                    catchup(channel, current.copy(items = current.items + more.programmes, next = more.next, focus = current.items.size))
                }
            }
        }
        ui.button(page.content, "Back to channel") { go { channel(channel.id) } }
        val focus = shown.getOrNull(current.focus)
        if (focus != null && focus.isEnabled) focus.requestFocus() else focusFirst(page)
    }
}

fun recordingCaption(r: Recording): String = listOfNotNull(
    r.channelName.takeIf { it.isNotBlank() },
    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(r.startsAt)),
    r.state.replaceFirstChar { it.uppercase() },
    when {
        !r.available -> "Not playable"
        r.completed -> "Watched"
        r.position > 0 -> "Resume at ${clock(r.position)}"
        else -> null
    },
).joinToString(" · ")

fun MainActivity.recordings(cursor: String? = null) {
    val p = app.profile ?: return profiles()
    val page = page("Recordings", back = { go { if (cursor != null) recordings() else library() } }, menu = true)
    val list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    page.content.addView(list)
    val path = "recordings?limit=50" + (cursor?.let { "&cursor=" + enc(it) } ?: "")
    load(page, "recordings", retry = { go { recordings(cursor) } }) {
        val result = call(page, p.id) { api -> Recordings.read(api.obj(path, profile = p.id)) }
        if (!page.live) return@load
        if (!result.configured) ui.text(list, "Recordings are not configured on this Lantern server.")
        else if (result.items.isEmpty()) ui.text(list, if (cursor == null) "No recordings yet." else "No older recordings.")
        for (r in result.items) card(page, list, if (r.restricted) "Restricted recording" else r.title, recordingCaption(r), null) {
            go { recording(r.id) }
        }
        if (cursor != null) ui.button(list, "Newest recordings") { go { recordings() } }
        if (result.more && result.nextCursor != null) {
            val next = result.nextCursor
            ui.button(list, "Older recordings") { go { recordings(next) } }
        }
        focusFirst(page)
    }
}

fun MainActivity.recording(recordingId: String, notice: String? = null) {
    val p = app.profile ?: return profiles()
    val page = page("Recording", back = { go { recordings() } }, menu = true)
    if (notice != null) page.say(notice)
    load(page, "the recording", retry = { go { recording(recordingId) } }) {
        val r = call(page, p.id) { api -> Recording.read(api.obj("recordings/" + enc(recordingId), profile = p.id)) }
        if (!page.live) return@load
        ui.heading(page.content, if (r.restricted) "Restricted recording" else r.title)
        ui.text(page.content, recordingCaption(r), small = true, color = ui.muted)
        if (!r.restricted && r.description.isNotBlank()) ui.text(page.content, r.description)
        if (r.message.isNotBlank()) ui.text(page.content, r.message, small = true, color = ui.muted)
        if (!r.own && r.ownerName.isNotBlank() && !r.restricted) ui.text(page.content, "Scheduled by ${r.ownerName}", small = true, color = ui.muted)
        when {
            r.restricted -> ui.text(page.content, "This recording is restricted for this profile.")
            !r.available -> ui.text(page.content, "This recording cannot be played right now.")
            else -> {
                val resume = if (r.completed) 0.0 else r.position
                if (resume > 0) {
                    ui.button(page.content, "Resume at ${clock(resume)}") { go { PlayerScreen.recording(this, r, resume) } }
                    ui.button(page.content, "Play from the beginning") { go { PlayerScreen.recording(this, r, 0.0) } }
                } else ui.button(page.content, "Play") { go { PlayerScreen.recording(this, r, 0.0) } }
            }
        }
        focusFirst(page)
    }
}
