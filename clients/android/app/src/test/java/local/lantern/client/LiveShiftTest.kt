package local.lantern.client

import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.extractor.TrackOutput
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import local.lantern.client.model.LiveLease
import local.lantern.client.model.TvTimeshift
import local.lantern.client.model.TvTimeshiftView
import local.lantern.client.model.ViewRequest
import local.lantern.client.net.ApiException
import local.lantern.client.playback.LiveShift
import local.lantern.client.playback.LiveShiftHost
import local.lantern.client.playback.LiveVisit
import local.lantern.client.playback.EpochTracker
import local.lantern.client.playback.PlayerClock
import local.lantern.client.playback.SnapshotClock
import local.lantern.client.playback.SnapshotSeeks
import local.lantern.client.playback.SourceProvenance
import local.lantern.client.playback.VideoTap
import local.lantern.client.playback.Shift
import local.lantern.client.playback.TrackCarry
import local.lantern.client.playback.TrackKey
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The live pause/rewind state machine with a scripted host. Statuses and
 * views are recorded production replies (fixtures/timeshift-samples.mts),
 * shifted only where a test needs another window; replies can be held in
 * flight to prove ordering, late discards and late-grant closes.
 */
class LiveShiftTest {
    private fun obj(name: String) = JSONObject(sample("timeshift-$name"))

    private fun leaseFor(view: JSONObject): LiveLease {
        val url = view.getString("streamUrl").substringBefore("&view=")
        val channel = Regex("^/api/tv/stream/([^?]+)\\?").find(url)!!.groupValues[1]
        val id = Regex("session=([a-f0-9]{32})$").find(url)!!.groupValues[1]
        val profile = Regex("profile=([a-f0-9]{32})").find(url)!!.groupValues[1]
        return LiveLease.read(JSONObject().put("id", id).put("channelId", channel).put("streamUrl", url).put("leaseSeconds", 45), channel, profile)
    }

    private val nativeView = obj("native-view-behind")
    private val lease = leaseFor(nativeView)

    /** A real view reply re-pointed at [lease] with the given points (still strictly read). */
    private fun view(start: Double, end: Double, position: Double, live: Double, delay: Double = 0.0, id: String = "1".repeat(32)): TvTimeshiftView {
        val o = JSONObject(nativeView.toString())
            .put("id", id).put("streamUrl", lease.streamUrl + "&view=" + id)
            .put("start", start).put("oldest", start).put("end", end).put("position", position).put("live", live)
            .put("presentationDelay", delay)
        return TvTimeshiftView.read(o, lease, ViewRequest.At(position))
    }

    private fun status(oldest: Double, live: Double): TvTimeshift =
        TvTimeshift.read(JSONObject(sample("timeshift-native-status")).put("window", JSONObject().put("oldest", oldest).put("live", live)))

    private val restricted get() = obj("native-start-restricted").getJSONObject("timeshift").let(TvTimeshift::read)

    private open inner class Host(val scope: CoroutineScope) : LiveShiftHost {
        var live = true
        override val current get() = live
        val log = mutableListOf<String>()
        var statusReply: suspend () -> TvTimeshift = { status(0.0, 100.0) }
        var viewReply: suspend (ViewRequest) -> TvTimeshiftView = { r ->
            when (r) {
                is ViewRequest.At -> view(0.0, 96.0, r.at, 100.0)
                is ViewRequest.Behind -> view(0.0, 96.0, 100.0 - r.behind, 100.0)
                ViewRequest.Oldest -> view(0.0, 96.0, 0.0, 100.0)
            }
        }
        var openReply: suspend () -> Boolean = { true }
        var seconds: Double? = null
        /** Presentation lead the host's renderer epoch proved (SnapshotClock); never the reported delay. */
        var lead = 0.0
        /** Overrides the proven clock, e.g. a pending seek. */
        var clock: PlayerClock? = null
        var seekReply: () -> Deferred<Boolean> = { CompletableDeferred(true) }
        var latency: Double? = null
        val opened = mutableListOf<Pair<TvTimeshiftView, Double>>()
        var lost: ApiException? = null

        override suspend fun status(): TvTimeshift {
            log += "status"
            return statusReply()
        }

        override suspend fun createView(request: ViewRequest): TvTimeshiftView {
            log += "post:$request"
            return viewReply(request).also { log += "posted:${it.position}" }
        }

        override suspend fun dropView() {
            log += "drop"
        }

        override suspend fun openView(view: TvTimeshiftView, seconds: Double): Boolean {
            log += "open:${view.position}@$seconds"
            opened += view to seconds
            this.seconds = seconds
            return openReply()
        }

        override fun openLive() {
            log += "live"
            seconds = null
        }

        override fun clearPicture() {
            log += "clear"
        }

        override fun pausePlayer() {
            log += "pause"
        }

        override fun playPlayer() {
            log += "play"
        }

        override fun seekPlayer(seconds: Double): Deferred<Boolean> {
            log += "seek:$seconds"
            this.seconds = seconds
            return seekReply()
        }

        override fun playerClock(): PlayerClock? = clock ?: seconds?.let { PlayerClock.Exact(it, lead) }
        override fun abandonSeek(seek: Deferred<Boolean>) {
            log += "abandon"
        }
        override fun liveLatency() = latency
        override fun changed() = Unit
        override fun leaseLost(error: ApiException) {
            log += "lost:${error.status}"
            lost = error
        }
    }

    private fun run(test: suspend CoroutineScope.(Host, LiveShift) -> Unit) = runBlocking {
        val host = Host(this)
        val shift = LiveShift(host, status(0.0, 100.0), launch = { block -> launch { block() } })
        test(host, shift)
    }

    private suspend fun Job?.done() {
        this?.join()
        settle()
    }

    /** Lets background drops launched by an action run (single-threaded test loop). */
    private suspend fun settle() = repeat(20) { yield() }

    // ------------------------------------------------------------ pause/resume

    @Test fun pauseFromLiveFreezesAtOnceAndResumeOpensTheReservedPoint() = run { host, shift ->
        host.latency = 9.5
        val job = shift.pause()
        // The picture froze synchronously, before any request returned.
        assertEquals("pause", host.log.first())
        job.done()
        assertEquals(listOf("pause", "post:Behind(behind=9.5)", "posted:90.5"), host.log)
        assertTrue(shift.paused)
        assertEquals(90.5, shift.held!!.position, 0.0)
        assertTrue(host.opened.isEmpty())
        shift.resume().done()
        assertEquals(listOf("status", "post:At(at=90.5)", "posted:90.5", "open:90.5@90.5"), host.log.drop(3))
        assertFalse(shift.paused)
        assertNull(shift.held)
        assertNotNull(shift.view)
    }

    @Test fun withoutMedia3LatencyThePauseUsesTheDocumentedEstimate() = run { host, shift ->
        shift.pause().done()
        assertEquals("post:Behind(behind=${Shift.ASSUMED_LIVE_LATENCY})", host.log[1])
    }

    @Test fun aReorderedSnapshotSelectsItsPlaylistPointBeforePresentationDelay() = run { host, shift ->
        val b = obj("bframes-view")
        val bLease = leaseFor(b)
        val v = TvTimeshiftView.read(b, bLease, ViewRequest.Behind(8.0))
        assertEquals(v.position - v.start + 0.08, Shift.snapshotTime(v, v.position), 1e-9)
        assertEquals(v.position, Shift.snapshotPosition(v, Shift.snapshotTime(v, v.position)), 1e-9)
        host.viewReply = { view(0.0, 96.0, 60.0, 100.0, delay = 0.08) }
        shift.move(-30.0).done()
        assertEquals(60.0, host.opened.single().second, 1e-9)
        host.seconds = null
        assertEquals(60.0, shift.position()!!, 1e-9)
    }

    @Test fun anInViewSeekJustBeforeASegmentBoundaryNeverAddsThePresentationDelay() = run { host, shift ->
        host.viewReply = { view(0.0, 96.0, 60.0, 100.0, delay = 0.08) }
        shift.move(-30.0).done()
        // The shown point is 69.95: moving back 30 s must stay before the
        // 40 s segment boundary. Adding the lead would select that next segment.
        host.lead = 0.08 // proven by the renderer epoch (here equal to the reported delay)
        host.seconds = 70.03
        host.log.clear()
        shift.move(-30.0).done()
        assertEquals(39.95, host.seconds!!, 1e-9)
        assertEquals(1, host.log.count { it.startsWith("seek:") })
        assertEquals(1, host.opened.size)
    }

    @Test fun anUnavailableCapabilityExplainsAndNeverPausesOrRequests() = runBlocking {
        val host = Host(this)
        val shift = LiveShift(host, restricted, launch = { block -> launch { block() } })
        assertNull(shift.pause())
        assertNull(shift.move(-30.0))
        assertTrue(host.log.isEmpty())
        assertTrue(shift.message.contains("profiles without content limits"))
        assertFalse(shift.paused)
    }

    // --------------------------------------------------------------- expiry

    @Test fun anExpiredPausedPointClearsItsPictureAndOffersExplicitChoicesThatPersist() = run { host, shift ->
        shift.pause().done()
        val held = shift.held!!.position
        val before = shift.operation
        shift.update(status(held + 1, 160.0))
        assertTrue(host.log.contains("clear"))
        assertEquals(LiveShift.Recovery(Shift.EXPIRED, true), shift.recovery)
        assertTrue(shift.operation > before)
        assertFalse(shift.paused)
        // Nothing resumes: Play/Pause/seek are refused until a choice.
        assertNull(shift.resume())
        assertNull(shift.pause())
        assertNull(shift.move(-30.0))
        assertEquals(Shift.CHOOSE, shift.message)
        // Later heartbeats keep the choices; a failed reopen keeps them too.
        shift.update(status(held + 5, 165.0))
        assertNotNull(shift.recovery)
        host.openReply = { false }
        shift.oldest().done()
        assertEquals(LiveShift.Recovery(Shift.EXPIRED, true), shift.recovery)
        // A successful explicit reopen is the only thing that clears them.
        host.openReply = { true }
        shift.oldest().done()
        assertNull(shift.recovery)
        assertEquals(Shift.OLDEST_NOTE, shift.message)
        assertTrue(host.log.contains("post:${ViewRequest.Oldest}"))
    }

    @Test fun resumeRechecksTheWindowAndNeverResumesAnExpiredPoint() = run { host, shift ->
        shift.pause().done()
        val held = shift.held!!.position
        host.statusReply = { status(held + 0.5, 140.0) }
        shift.resume().done()
        assertEquals(LiveShift.Recovery(Shift.EXPIRED, true), shift.recovery)
        assertTrue(host.opened.isEmpty())
    }

    @Test fun aPrunedPointRacingTheRequestIsAnExpiryNotAMove() = run { host, shift ->
        shift.pause().done()
        host.viewReply = { throw ApiException(410, "That point is no longer in the pause buffer. Choose the oldest available point or return to live.") }
        shift.resume().done()
        assertEquals(LiveShift.Recovery(Shift.EXPIRED, true), shift.recovery)
        assertTrue(host.log.contains("clear"))
    }

    // ----------------------------------------------- revocation and late replies

    @Test fun aRestrictionInvalidatesAPausePostStillInFlightAndClosesItsLateGrant() = run { host, shift ->
        val gate = CompletableDeferred<Unit>()
        host.viewReply = { gate.await(); view(0.0, 96.0, 94.0, 100.0) }
        val job = shift.pause()
        yield()
        assertTrue(shift.busy)
        shift.update(restricted)
        assertTrue(host.log.contains("clear"))
        assertEquals(restricted.message, shift.recovery!!.text)
        assertFalse(shift.recovery!!.oldest)
        assertFalse(shift.busy)
        gate.complete(Unit)
        job.done()
        // The late success is discarded and its server snapshot dropped at once.
        assertNull(shift.held)
        assertEquals("drop", host.log.last())
        // Recovery survives the late failure or success; only Return to live is offered.
        shift.update(restricted)
        assertFalse(shift.recovery!!.oldest)
    }

    @Test fun duplicatePressesWhileBusyAreRefused() = run { host, shift ->
        val gate = CompletableDeferred<Unit>()
        host.statusReply = { gate.await(); status(0.0, 100.0) }
        val first = shift.move(-30.0)
        yield()
        assertNull(shift.move(-30.0))
        assertNull(shift.pause())
        assertEquals(Shift.WAIT, shift.message)
        gate.complete(Unit)
        first.done()
        assertEquals(1, host.log.count { it.startsWith("post:") })
    }

    @Test fun backOrAProfileSwitchDiscardsLateRepliesAndClosesTheirGrants() = run { host, shift ->
        val gate = CompletableDeferred<Unit>()
        host.viewReply = { gate.await(); view(0.0, 96.0, 64.0, 100.0) }
        val job = shift.move(-30.0)
        yield()
        host.live = false // Back, hide or a profile switch replaced this visit.
        gate.complete(Unit)
        job.done()
        assertTrue(host.opened.isEmpty())
        assertNull(shift.view)
        assertEquals("drop", host.log.last())
        // Nothing starts for a visit that is gone.
        assertNull(shift.pause())
        assertNull(shift.live())
    }

    @Test fun returnToLivePreemptsAndItsDropIsSerializedAfterTheLateGrant() = run { host, shift ->
        val gate = CompletableDeferred<Unit>()
        host.viewReply = { r -> gate.await(); view(0.0, 96.0, (r as ViewRequest.At).at, 100.0) }
        val move = shift.move(-30.0)
        yield()
        yield()
        val back = shift.live()
        assertNotNull("Return to live is never refused as busy", back)
        yield()
        // Live reattaches at once without waiting for the server.
        assertTrue(host.log.contains("live"))
        assertFalse(host.log.any { it.startsWith("posted:") })
        gate.complete(Unit)
        move.done()
        back.done()
        delay(10)
        val after = host.log.dropWhile { !it.startsWith("posted:") }
        // The late grant is dropped inside the same serialized step, then Return to live's own drop.
        assertEquals(listOf("drop", "drop"), after.drop(1))
        assertTrue(host.opened.isEmpty())
        assertFalse(shift.shifted)
    }

    @Test fun aHeartbeatThatLosesTheLeaseStopsTheVisitWithoutRetuning() = run { host, shift ->
        host.statusReply = { throw ApiException(410, "This live session has expired. Reload the channel.") }
        shift.move(-30.0).done()
        assertEquals(410, host.lost!!.status)
        assertFalse(host.log.contains("live"))
        assertTrue(host.opened.isEmpty())
    }

    // ------------------------------------------------------------- moving

    @Test fun movesFollowTheRealWindowAndSnapshot() = run { host, shift ->
        host.latency = 6.0
        shift.move(-30.0).done()
        assertEquals("post:At(at=64.0)", host.log[1])
        host.log.clear()
        // Inside the snapshot: a seek on Media3's clock (keyframe-snapped by PREVIOUS_SYNC).
        host.seconds = 70.0
        shift.move(-30.0).done()
        assertEquals(listOf("status", "seek:40.0"), host.log)
        host.log.clear()
        // Earlier than the window: the oldest point, said explicitly.
        host.seconds = 20.0
        shift.move(-30.0).done()
        assertEquals("post:${ViewRequest.Oldest}", host.log[1])
        assertEquals(Shift.OLDEST_NOTE, shift.message)
        host.log.clear()
        // Within 4 s of live: back to live, the snapshot dropped.
        host.seconds = 70.0
        shift.move(30.0).done()
        assertEquals(listOf("status", "live", "drop"), host.log)
        assertNull(shift.view)
        host.log.clear()
        // Already live: nothing reopens.
        shift.move(30.0).done()
        assertEquals(listOf("status"), host.log)
        assertEquals(Shift.AT_LIVE, shift.message)
    }

    @Test fun aClampedPointSaysSo() = run { host, shift ->
        host.viewReply = { r -> view(0.0, 96.0, 92.0, 100.0).copy(clamped = true).also { assertTrue(r is ViewRequest.At) } }
        shift.move(-1.0).done()
        assertEquals(Shift.CLAMPED, shift.message)
    }

    // ------------------------------------------------------------ continuation

    @Test fun aSnapshotEndContinuesFromItsOwnEndNeverTheDecoderClock() = run { host, shift ->
        shift.move(-30.0).done()
        val first = shift.view!!
        // Media3 reports an approximate time at the end; it must not be used.
        host.seconds = first.end - first.start - 0.137
        host.statusReply = { status(10.0, 160.0) }
        host.viewReply = { r -> view(10.0, 156.0, (r as ViewRequest.At).at, 160.0) }
        host.log.clear()
        shift.ended().done()
        assertEquals("post:At(at=${first.end})", host.log[1])
        assertEquals(first.end, shift.view!!.position, 0.0)
        assertEquals(first.end - 10.0, host.opened.last().second, 0.0)
    }

    @Test fun aContinuationReachesLiveOrTheOldestPointExplicitly() = run { host, shift ->
        shift.move(-30.0).done()
        host.statusReply = { status(0.0, 98.0) }
        shift.ended().done()
        assertTrue(host.log.takeLast(2) == listOf("live", "drop"))
        shift.move(-30.0).done()
        val v = shift.view!!
        host.statusReply = { status(v.end + 5, v.end + 80) }
        host.viewReply = { view(v.end + 5, v.end + 76, v.end + 5, v.end + 80) }
        shift.ended().done()
        assertEquals("post:${ViewRequest.Oldest}", host.log.last { it.startsWith("post:") })
        assertEquals(Shift.OLDEST_NOTE, shift.message)
    }

    @Test fun anEndDuringASeekIsForgottenNotContinued() = run { host, shift ->
        shift.move(-30.0).done()
        val gate = CompletableDeferred<Unit>()
        host.statusReply = { gate.await(); status(0.0, 140.0) }
        val move = shift.move(-1.0)
        yield()
        assertNull(shift.ended())
        gate.complete(Unit)
        move.done()
        // The seek moved the player back: no continuation request follows.
        assertTrue(host.log.last().startsWith("seek:"))
        assertEquals(1, host.log.count { it.startsWith("post:") })
    }

    @Test fun anEndWhilePausedWaitsForResumeThenContinuesFromThatEnd() = run { host, shift ->
        shift.move(-30.0).done()
        val first = shift.view!!
        assertNull(shift.pause())
        assertTrue(shift.paused)
        assertNull(shift.ended())
        settle()
        assertEquals(1, host.log.count { it.startsWith("post:") })
        host.statusReply = { status(0.0, 150.0) }
        host.viewReply = { r -> view(0.0, 146.0, (r as ViewRequest.At).at, 150.0) }
        shift.resume().done()
        assertEquals("post:At(at=${first.end})", host.log.last { it.startsWith("post:") })
        assertFalse(shift.paused)
    }

    // ---------------------------------------------------------------- failures

    @Test fun aFailedSnapshotClearsAndExplainsWithoutResumingElsewhere() = run { host, shift ->
        shift.move(-30.0).done()
        shift.failed("Playback failed (ERROR_CODE_IO_BAD_HTTP_STATUS).").done()
        assertTrue(host.log.contains("clear"))
        assertEquals(LiveShift.Recovery("Playback failed (ERROR_CODE_IO_BAD_HTTP_STATUS). ${Shift.COULD_NOT_CONTINUE}", false), shift.recovery)
        assertFalse(host.log.last() == "live")
        // An expired point after a failure offers the oldest point.
        shift.oldest().done()
        host.seconds = 1.0
        host.statusReply = { status(30.0, 150.0) }
        shift.failed("Playback failed (ERROR_CODE_IO_BAD_HTTP_STATUS).").done()
        assertEquals(LiveShift.Recovery(Shift.EXPIRED, true), shift.recovery)
    }

    @Test fun anOpenThatShowsNoPictureNeverStaysHalfOpen() = run { host, shift ->
        host.openReply = { false }
        shift.move(-30.0).done()
        assertNull(shift.view)
        assertEquals(LiveShift.Recovery(Shift.OPEN_FAILED, false), shift.recovery)
        assertTrue(host.log.contains("clear"))
    }

    // -------------------------------------------------------- lease and tracks

    @Test fun theVisitLeaseIsRenewedIndependentlyAndReleasedOnceForItsProfile() = runBlocking {
        val sent = mutableListOf<String>()
        val visit = LiveVisit(lease, "p".repeat(32)) { path, method -> sent += "$method $path"; JSONObject() }
        visit.renew()
        visit.renew()
        assertTrue(visit.release())
        assertFalse(visit.release())
        assertEquals(listOf("POST tv/session/${lease.id}", "POST tv/session/${lease.id}", "DELETE tv/session/${lease.id}"), sent)
        try {
            visit.renew()
            throw AssertionError("renewed a released lease")
        } catch (_: IllegalStateException) {
        }
        // A slow release is bounded and never repeated.
        val slow = LiveVisit(lease, "p".repeat(32)) { _, _ -> delay(5000); null }
        val started = System.nanoTime()
        assertFalse(slow.release(timeoutMs = 100))
        assertTrue(System.nanoTime() - started < 2_000_000_000)
        assertFalse(slow.release(timeoutMs = 100))
    }

    @Test fun audioChoicesCarryOnlyToTheIdenticalLayout() {
        val eng = TrackKey("eng", null, 0, 2, "audio/mp4a-latm")
        val por = TrackKey("por", null, 0, 2, "audio/mp4a-latm")
        assertEquals(TrackCarry.Carry.Keep(1), TrackCarry.carry(listOf(eng, por), 1, listOf(eng, por)))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(listOf(eng, por), 1, listOf(por, eng)))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(listOf(eng, por), 1, listOf(eng)))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(listOf(eng, por), 4, listOf(eng, por)))
        assertEquals(TrackCarry.Carry.Default, TrackCarry.carry(listOf(eng, por), null, listOf(por)))
    }

    @Test fun audioChoicesCarryWhenOnlyTheChannelCountIsNotYetKnown() {
        val live = listOf(TrackKey("en", "audio_1", 0, -1, "audio/mp4a-latm"), TrackKey("pt", "audio_2", 0, -1, "audio/mp4a-latm"))
        val view = listOf(TrackKey("en", "audio_1", 0, 2, "audio/mp4a-latm"), TrackKey("pt", "audio_2", 0, 2, "audio/mp4a-latm"))
        assertEquals(TrackCarry.Carry.Keep(1), TrackCarry.carry(live, 1, view))
        assertEquals(TrackCarry.Carry.Keep(1), TrackCarry.carry(view, 1, live))
        val surround = listOf(view[0], view[1].copy(channels = 6))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(view, 1, surround))
        assertEquals(TrackCarry.Carry.Keep(1), TrackCarry.carry(live, 1, surround))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(live, 1, listOf(view[0], view[1].copy(language = "es"))))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(live, 1, listOf(view[0], view[1].copy(mime = "audio/ac3"))))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(live, 1, listOf(view[0], view[1].copy(roleFlags = 512))))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(live, 1, listOf(view[0], view[1].copy(label = "Commentary"))))
        assertEquals(TrackCarry.Carry.Ask, TrackCarry.carry(live, 1, view + view[1]))
    }

    @Test fun labelsUseThePipelineClockOnly() {
        assertEquals("Live", Shift.behindLabel(97.0, 100.0))
        assertEquals("1:05 behind live", Shift.behindLabel(35.0, 100.0))
        assertTrue(Shift.expiredAt(9.99, status(10.0, 50.0).window))
        assertFalse(Shift.expiredAt(9.9995, status(10.0, 50.0).window))
        assertEquals(Shift.Plan.Seek(40.0), Shift.plan(70.0, -30.0, status(0.0, 100.0).window!!, view(0.0, 96.0, 50.0, 100.0)))
        assertEquals(Shift.Plan.View(40.0), Shift.plan(70.0, -30.0, status(0.0, 100.0).window!!, view(60.0, 96.0, 60.0, 100.0)))
    }

    // ------------------------------------------------------ exact snapshot clock

    private fun bounded(boundMs: Long, test: suspend CoroutineScope.(Host, LiveShift) -> Unit) = runBlocking {
        val host = Host(this)
        val shift = LiveShift(host, status(0.0, 100.0), { block -> launch { block() } }, boundMs)
        test(host, shift)
    }

    @Test fun labelsUseTheMeasuredLeadNotTheReportedDelay() = run { host, shift ->
        // A native view reports presentationDelay 0 although Media3 shows it 80 ms late.
        shift.move(-30.0).done()
        val v = shift.view!!
        assertEquals(0.0, v.presentationDelay, 0.0)
        host.lead = 0.08
        host.seconds = 10.08
        assertEquals(v.start + 10.0, shift.position()!!, 1e-9)
        // The pure helper keeps its reported-delay default for presentation-clock arithmetic.
        assertEquals(v.start + 10.08, Shift.snapshotPosition(v, 10.08), 1e-9)
    }

    @Test fun aPausedExpiryJudgesTheShownPictureNotThePlaybackPosition() = run { host, shift ->
        shift.move(-30.0).done()
        assertNull(shift.pause())
        // Retained native-adaptive pause: picture 1169 (pipeline 46.800) at video time 46.880,
        // while Media3's playback position said 46.834.
        host.clock = PlayerClock.Exact(46.88, 0.08)
        assertEquals(46.8, shift.position()!!, 1e-9)
        host.clock = PlayerClock.Exact(19.6, 0.08) // picture 487
        assertEquals(19.52, shift.position()!!, 1e-9)
        host.clock = PlayerClock.Exact(46.88, 0.08)
        // The window's oldest point moved past the shown picture but not past 46.834.
        host.statusReply = { status(46.81, 100.0) }
        host.log.clear()
        shift.resume().done()
        assertEquals(Shift.EXPIRED, shift.recovery?.text)
        assertTrue(host.log.contains("clear"))
        assertFalse(host.log.contains("play"))
    }

    @Test fun anUnknownPictureIsNeverANumberAPlanOrAnExpiryDecision() = run { host, shift ->
        shift.move(-30.0).done()
        host.seconds = 40.001 // Media3's masked request, not a shown picture
        host.clock = PlayerClock.Unknown
        assertNull(shift.position())
        assertTrue(shift.label().endsWith(Shift.FINDING))
        host.log.clear()
        shift.move(-30.0).done()
        assertEquals(Shift.WAIT, shift.message)
        assertFalse(host.log.any { it.startsWith("seek:") || it.startsWith("post:") })
        assertNull(shift.pause())
        assertTrue(shift.label().startsWith("Paused · ") && shift.label().endsWith(Shift.FINDING))
        // No expiry decision from an unknown point, and no resume past one.
        host.statusReply = { status(90.0, 150.0) }
        shift.update(status(90.0, 150.0))
        assertNull(shift.recovery)
        host.log.clear()
        shift.resume().done()
        assertEquals(Shift.WAIT, shift.message)
        assertFalse(host.log.contains("play"))
        assertTrue(shift.paused)
    }

    @Test fun aSeekHoldsTheActionUntilItsPictureIsProvenWithinTheBound() = bounded(300) { host, shift ->
        shift.move(-30.0).done()
        host.seconds = 70.0
        val proof = CompletableDeferred<Boolean>()
        host.seekReply = { proof }
        val move = shift.move(-30.0)
        settle()
        assertTrue(shift.busy)
        assertNull(shift.move(-30.0))
        assertEquals(Shift.WAIT, shift.message)
        assertEquals(1, host.log.count { it.startsWith("seek:") })
        proof.complete(true)
        move.done()
        assertFalse(shift.busy)
    }

    @Test fun anUnansweredSeekIsAbandonedAtTheBoundIntoExplicitRecovery() = bounded(100) { host, shift ->
        shift.move(-30.0).done()
        host.seconds = 70.0
        host.seekReply = { CompletableDeferred() } // never answered
        host.log.clear()
        val started = System.nanoTime()
        shift.move(-30.0).done()
        assertTrue(System.nanoTime() - started >= 90_000_000L)
        assertFalse(shift.busy)
        assertTrue(host.log.indexOf("abandon") in 0 until host.log.indexOf("clear"))
        assertTrue(shift.recovery!!.text.startsWith(Shift.INEXACT))
        assertNull(shift.view)
        assertNull(shift.position())
    }

    @Test fun aPausedMoveResumesOnceAndAReplacedSeekNeverPlaysLater() = bounded(2_000) { host, shift ->
        shift.move(-30.0).done()
        host.seconds = 70.0
        assertNull(shift.pause())
        val proof = CompletableDeferred<Boolean>()
        host.seekReply = { proof }
        host.log.clear()
        val move = shift.move(-30.0)
        settle()
        // Existing explicit-move behaviour: the seek is issued, then the paused snapshot plays.
        assertEquals(listOf("status", "seek:40.0", "play"), host.log)
        assertFalse(shift.paused)
        // Return to live pre-empts; the replaced instance answers false afterwards.
        val live = shift.live()
        proof.complete(false)
        move.done()
        live.done()
        assertEquals(1, host.log.count { it == "play" })
        assertNull(shift.view)
    }

    @Test fun backDuringASeekWaitEndsItWithoutAnyLateAction() = bounded(2_000) { host, shift ->
        shift.move(-30.0).done()
        host.seconds = 70.0
        val proof = CompletableDeferred<Boolean>()
        host.seekReply = { proof }
        val move = shift.move(-30.0)
        settle()
        host.live = false // Back, hide or a profile switch
        host.log.clear()
        proof.complete(false)
        move.done()
        assertTrue(host.log.isEmpty())
    }

    @Test fun anUnprovableSeekGoesToExplicitRecoveryAndNeverPlays() = run { host, shift ->
        shift.move(-30.0).done()
        host.seconds = 70.0
        assertNull(shift.pause())
        // The host reports an unprovable request through failed() before returning.
        host.seekReply = { shift.failed(Shift.INEXACT); CompletableDeferred(false) }
        host.log.clear()
        shift.move(-30.0).done()
        settle()
        assertFalse(host.log.contains("play"))
        assertTrue(host.log.contains("clear"))
        assertNotNull(shift.recovery)
        assertNull(shift.view)
    }

    @Test fun anEndDuringAProvenSeekWaitContinuesFromThatSnapshotsEnd() = bounded(2_000) { host, shift ->
        shift.move(-30.0).done()
        val first = shift.view!!
        host.seconds = 70.0
        val proof = CompletableDeferred<Boolean>()
        host.seekReply = { proof }
        val move = shift.move(-1.0)
        settle()
        assertNull(shift.ended()) // remembered while busy
        host.statusReply = { status(0.0, 160.0) }
        host.viewReply = { r -> view(0.0, 156.0, (r as ViewRequest.At).at, 160.0) }
        proof.complete(true)
        move.done()
        settle()
        assertTrue(host.log.contains("post:At(at=${first.end})"))
    }

    // ---------------------------- host coupled to the real clock (SnapshotSeeks)

    /**
     * A host whose clock, seeks and abandonment are the real SnapshotSeeks,
     * EpochTracker and SourceProvenance, driven the way PlayerScreen drives
     * them. Playback-thread events are applied in the order Media3 delivers
     * them and handed to the main thread by [deliver]. One-second segments
     * "seg/<n>", each starting with a keyframe 80 ms after its playlist start
     * (native adaptive), 25 frames a second.
     */
    private inner class ClockHost(scope: CoroutineScope) : Host(scope) {
        val events = mutableListOf<EpochTracker.Event>()
        val sources = SourceProvenance()
        val tracker = EpochTracker(sources) { events += it }
        val seeks = SnapshotSeeks()
        private val loaded = HashSet<Int>()
        private val sink = object : TrackOutput {
            override fun format(format: Format) = Unit
            override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int = length
            override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) = Unit
            override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) = Unit
        }
        private val tap = VideoTap(sink, sources)
        val playlist = SnapshotClock.Playlist(
            (0 until 100).map { it * S }, independent = false, ended = true, windowOffsetUs = 0,
            segments = (0 until 100).associate { SnapshotClock.SegmentKey("seg/$it", 0) to it * S },
        )
        var shift: LiveShift? = null
        var failures = 0
        var pendingSeek: SnapshotSeeks.Ticket? = null

        /** Main thread: what PlayerScreen.clockSteps does with each step. */
        fun deliver() {
            val posted = events.toList()
            events.clear()
            for (step in posted.flatMap { seeks.onEvent(it) }) {
                if (step is SnapshotSeeks.Step.Settled && step.verdict !is SnapshotClock.Verdict.Exact && !step.ticket.abandoned) {
                    failures++
                    shift?.failed(Shift.INEXACT)
                }
            }
        }

        /** The loader reads segment [n] whole: its first sample is its keyframe. */
        fun load(n: Int) {
            if (!loaded.add(n)) return
            sources.opened("seg/$n", 0)
            for (i in 0 until 25) {
                tap.sampleData(ParsableByteArray(8), 8, TrackOutput.SAMPLE_DATA_PART_MAIN)
                tap.sampleMetadata(n * S + LEAD + i * FRAME, if (i == 0) C.BUFFER_FLAG_KEY_FRAME else 0, 8, 0, null)
            }
            sources.closed()
        }

        /** The renderer reads and releases the picture at Media3 time [us]. */
        fun show(us: Long) {
            load(((us - LEAD) / S).toInt())
            tracker.onSample(us, (us - LEAD) % S == 0L)
            tracker.onFrame(us)
        }

        /** Plays on from the current picture to [us], frame by frame. */
        fun playTo(us: Long) {
            var t = tracker.latestFrame!!.us
            while (t < us) { t += FRAME; show(t) }
        }

        /** Media3 really resets the renderer at [periodUs] and delivers the seek's POST message. */
        fun media3Reset(periodUs: Long) {
            tracker.onReset(OFFSET + periodUs, true)
            pendingSeek?.let { tracker.after(it.id) }
        }

        override suspend fun openView(view: TvTimeshiftView, seconds: Double): Boolean {
            log += "open:${view.position}@$seconds"
            opened += view to seconds
            seeks.reset()
            seeks.sources = sources
            val segment = SnapshotClock.playlistUs(seconds)
            tracker.onEnable(OFFSET + segment + 1_000, OFFSET)
            tracker.publishCounters(DecoderCounters())
            val t = seeks.request(SnapshotSeeks.Kind.OPEN, playlist, segment, false)
            tracker.before(t.id)
            tracker.onReset(OFFSET + segment, true)
            tracker.after(t.id)
            show(segment + LEAD)
            deliver()
            return t.done.isCompleted && t.done.await()
        }

        override fun clearPicture() {
            super.clearPicture()
            seeks.reset()
        }

        override fun seekPlayer(seconds: Double): Deferred<Boolean> {
            log += "seek:$seconds"
            val t = seeks.request(SnapshotSeeks.Kind.SEEK, playlist, SnapshotClock.playlistUs(seconds), false)
            pendingSeek = t
            tracker.before(t.id) // PRE reaches the playback thread first
            return t.done
        }

        override fun abandonSeek(seek: Deferred<Boolean>) {
            log += "abandon"
            seeks.pending?.takeIf { it.done === seek }?.let { seeks.abandon(it) }
        }

        override fun playerClock(): PlayerClock? = seeks.clock(tracker.latestFrame)
    }

    private fun clocked(boundMs: Long, test: suspend CoroutineScope.(ClockHost, LiveShift) -> Unit) = runBlocking {
        val host = ClockHost(this)
        val shift = LiveShift(host, status(0.0, 100.0), { block -> launch { block() } }, boundMs)
        host.shift = shift
        test(host, shift)
    }

    @Test fun aQueuedTargetNeverReplacesTheShownPictureUntilANewPictureIsProven() = clocked(5_000) { host, shift ->
        shift.move(-30.0).done() // opens the view at 64 s
        assertEquals(64.0, shift.position()!!, 1e-6)
        host.playTo(70 * S + LEAD)
        assertEquals(70.0, shift.position()!!, 1e-6)
        val move = shift.move(-30.0)
        settle()
        assertTrue(shift.busy)
        assertTrue(host.log.contains("seek:40.0"))
        // After PRE, before Media3's reset: the 70 s picture is still the one shown.
        assertEquals(70.0, shift.position()!!, 1e-6)
        assertNull(shift.move(-30.0)) // one action at a time
        assertEquals(Shift.WAIT, shift.message)
        host.media3Reset(40 * S) // reset and POST, no new picture yet
        host.deliver()
        assertEquals(70.0, shift.position()!!, 1e-6)
        // Not paused while the move plays: no expiry decision is taken from the target either.
        shift.update(status(40.1, 100.0))
        assertNull(shift.recovery)
        host.show(40 * S + LEAD)
        host.deliver()
        move.done()
        assertFalse(shift.busy)
        assertEquals(40.0, shift.position()!!, 1e-6)
        // Paused on that real picture, the window passing it is a real expiry.
        assertNull(shift.pause())
        shift.update(status(40.1, 100.0))
        assertEquals(Shift.EXPIRED, shift.recovery?.text)
    }

    @Test fun aSeekWithoutAProvenPictureIsAbandonedAtItsBoundAndItsLateResultChangesNothing() = clocked(150) { host, shift ->
        shift.move(-30.0).done()
        host.playTo(70 * S + LEAD)
        host.log.clear()
        shift.move(-30.0).done() // Media3 never shows the new picture within the bound
        assertTrue(host.log.indexOf("abandon") in 0 until host.log.indexOf("clear"))
        assertNull(host.seeks.pending) // the exact ticket is gone, not left numerically usable
        assertTrue(shift.recovery!!.text.startsWith(Shift.INEXACT))
        assertNull(shift.position())
        assertFalse(host.log.contains("play"))
        // The late reset and picture settle nothing and recover nothing twice.
        host.media3Reset(40 * S)
        host.show(40 * S + LEAD)
        host.deliver()
        assertEquals(0, host.failures)
        assertEquals(1, host.log.count { it == "clear" })
        // Explicit choices only: Pause and another move do not act on a target.
        assertNull(shift.pause())
        assertNull(shift.move(-30.0))
        assertEquals(Shift.CHOOSE, shift.message)
        shift.update(status(40.1, 100.0))
        assertTrue(shift.recovery!!.text.startsWith(Shift.INEXACT))
    }

    @Test fun anUnrequestedMidSegmentResetKeepsTheCurrentPointWithoutAnyTransportAction() = clocked(5_000) { host, shift ->
        shift.move(-30.0).done()
        host.playTo(66 * S + LEAD + 10 * FRAME) // 66.4 s shown
        assertEquals(66.4, shift.position()!!, 1e-6)
        host.log.clear()
        // A track reselection resets the retained video renderer at the current point.
        host.tracker.onReset(OFFSET + 66 * S + LEAD + 10 * FRAME, true)
        host.tracker.onSample(66 * S + LEAD, true) // decode-only from the segment's keyframe
        for (i in 1..10) host.tracker.onSample(66 * S + LEAD + i * FRAME, false)
        host.tracker.onFrame(66 * S + LEAD + 10 * FRAME)
        host.deliver()
        assertEquals(66.4, shift.position()!!, 1e-6)
        assertTrue(host.log.none { it.startsWith("seek:") || it == "clear" })
        assertEquals(0, host.failures)
        assertNull(shift.recovery)
    }

    private companion object {
        const val S = 1_000_000L
        const val LEAD = 80_000L
        const val FRAME = 40_000L
        const val OFFSET = 1_000_000_000_000L
    }
}
