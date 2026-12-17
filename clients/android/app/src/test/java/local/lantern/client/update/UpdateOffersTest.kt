package local.lantern.client.update

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.ui.TvSegment
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateOffersTest {
    private val home = ServerOrigin("https", "lantern.example", 443)
    private val friend = ServerOrigin("https", "friend.example", 443)
    private val tokenA = "a".repeat(64)
    private val tokenB = "b".repeat(64)
    private val release = AndroidRelease(12, "2026.12.2", 16, "c".repeat(64), 26)
    private val newer = AndroidRelease(13, "2026.12.3", 18, "d".repeat(64), 26)

    private class Held(val key: OfferKey)

    private fun poll(vararg checks: Pair<OfferParty, UpdateCheck>) = pollOutcome(
        OfferParty(home, tokenA),
        checks.map { (party, check) -> PollResult(Any(), party, check) },
    )

    @Test fun anOfferKeepsItsIdentityWhenAPollRebuildsIt() {
        val first = poll(
            OfferParty(home, tokenA) to UpdateCheck.Available(release),
            OfferParty(friend, tokenB) to UpdateCheck.Available(newer),
        )
        val second = poll(
            OfferParty(ServerOrigin("https", "friend.example", 443), "b".repeat(64)) to UpdateCheck.Available(newer.copy()),
            OfferParty(ServerOrigin("https", "lantern.example", 443), "a".repeat(64)) to UpdateCheck.Available(release.copy()),
        )
        assertEquals(first.offers.map { it.key }, second.offers.map { it.key })
        assertEquals(listOf(newer, release), second.offers.map { it.key.release })
        assertTrue(first.offers.zip(second.offers).none { (a, b) -> a.source === b.source })

        val held = Held(first.offers[1].key)
        assertSame(held, sameOffer(held, second.offers[1].key) { it.key })
        assertNull(sameOffer(held, second.offers[0].key) { it.key })
        assertNull(sameOffer(null as Held?, second.offers[1].key) { it.key })
    }

    @Test fun aDifferentReleaseSourceOrOwnerIsADifferentOffer() {
        val key = OfferKey(OfferParty(home, tokenA), OfferParty(friend, tokenB), release)
        assertEquals(key, OfferKey(OfferParty(home, tokenA), OfferParty(friend, tokenB), release.copy()))
        assertNotEquals(key, key.copy(release = newer))
        assertNotEquals(key, key.copy(release = release.copy(sha256 = "e".repeat(64))))
        assertNotEquals(key, key.copy(source = OfferParty(home, tokenB)))
        assertNotEquals(key, key.copy(source = OfferParty(friend, tokenA)))
        assertNotEquals(key, key.copy(owner = OfferParty(home, tokenB)))
        assertNotEquals(key, key.copy(owner = OfferParty(friend, tokenA)))
    }

    @Test fun aPartyNeverPrintsItsToken() {
        val key = OfferKey(OfferParty(home, tokenA), OfferParty(friend, tokenB), release)
        assertFalse(key.toString().contains(tokenA))
        assertFalse(key.toString().contains(tokenB))
        assertEquals(home.value, OfferParty(home, tokenA).toString())
    }

    @Test fun aRevokedOtherServerIsReportedWithoutTouchingTheActiveOffer() {
        val outcome = poll(
            OfferParty(home, tokenA) to UpdateCheck.Available(release),
            OfferParty(friend, tokenB) to UpdateCheck.Unauthorized,
        )
        assertFalse(outcome.activeUnauthorized)
        assertEquals(listOf(friend), outcome.revoked)
        assertEquals(listOf(OfferKey(OfferParty(home, tokenA), OfferParty(home, tokenA), release)), outcome.offers.map { it.key })
        assertEquals(UPDATE_POLL_MINUTES, outcome.retryMinutes)
    }

    @Test fun aRevokedActiveServerIsReportedApartFromTheOthers() {
        val outcome = poll(
            OfferParty(home, tokenA) to UpdateCheck.Unauthorized,
            OfferParty(friend, tokenB) to UpdateCheck.Available(newer),
        )
        assertTrue(outcome.activeUnauthorized)
        assertTrue(outcome.revoked.isEmpty())
        assertEquals(listOf(newer), outcome.offers.map { it.key.release })
    }

    @Test fun onlyAnUnreachableServerBringsTheNextCheckForward() {
        assertEquals(UPDATE_RETRY_MINUTES, poll(OfferParty(home, tokenA) to UpdateCheck.Unreachable).retryMinutes)
        assertEquals(UPDATE_POLL_MINUTES, poll(OfferParty(home, tokenA) to UpdateCheck.Unauthorized).retryMinutes)
        assertEquals(UPDATE_POLL_MINUTES, poll(OfferParty(home, tokenA) to UpdateCheck.Current).retryMinutes)
        assertEquals(UPDATE_POLL_MINUTES, poll(OfferParty(home, tokenA) to UpdateCheck.NoPackage).retryMinutes)
        assertFalse(poll(OfferParty(home, tokenA) to UpdateCheck.Unreachable).activeUnauthorized)
    }

    @Test fun viewingRecordingsPausesUpdateChecksAndTheGuideDoesNot() {
        assertTrue(TvSegment.Guide.allowsUpdates)
        assertFalse(TvSegment.Recordings.allowsUpdates)
    }

    @Test fun activeRevocationFiresImmediatelyBeforeSlowPeerOrCancellation() = runBlocking {
        val owner = OfferParty(home, tokenA)
        val peer = OfferParty(friend, tokenB)
        for (order in listOf(listOf("home" to owner, "friend" to peer), listOf("friend" to peer, "home" to owner))) {
            val revoked = ArrayList<Pair<String, OfferParty>>()
            val notified = CompletableDeferred<Unit>()
            val peerGate = CompletableDeferred<UpdateCheck>()
            val job = launch {
                pollServers(
                    owner = owner,
                    sources = order,
                    check = { name, _, _ ->
                        if (name == "home") UpdateCheck.Unauthorized else peerGate.await()
                    },
                    onUnauthorized = { name, party ->
                        revoked += name to party
                        notified.complete(Unit)
                    },
                )
            }
            notified.await()
            assertEquals(listOf("home" to owner), revoked)
            job.cancelAndJoin()
            assertEquals(listOf("home" to owner), revoked)
        }
    }

    @Test fun peerRevocationFiresImmediatelyWhileActivePeerIsSlowAndCancelled() = runBlocking {
        val owner = OfferParty(home, tokenA)
        val peer = OfferParty(friend, tokenB)
        val revoked = ArrayList<Pair<String, OfferParty>>()
        val notified = CompletableDeferred<Unit>()
        val homeGate = CompletableDeferred<UpdateCheck>()
        val job = launch {
            pollServers(
                owner = owner,
                sources = listOf("home" to owner, "friend" to peer),
                check = { name, _, _ ->
                    if (name == "friend") UpdateCheck.Unauthorized else homeGate.await()
                },
                onUnauthorized = { name, party ->
                    revoked += name to party
                    notified.complete(Unit)
                },
            )
        }
        notified.await()
        assertEquals(listOf("friend" to peer), revoked)
        job.cancelAndJoin()
        assertEquals(listOf("friend" to peer), revoked)
    }

    @Test fun queued401SurvivesPollCancellationBeforeMainDispatchInBothOrderings() {
        for (cancelBeforeDispatch in listOf(false, true)) {
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setResponseCode(401))
                val origin = ServerOrigin.parse(server.url("/").toString(), allowLocalCleartext = true).origin!!
                val owner = OfferParty(origin, tokenA)
                val peer = OfferParty(friend, tokenB)
                val queue = ConcurrentLinkedQueue<Runnable>()
                val callbackDone = java.util.concurrent.atomic.AtomicBoolean(false)
                val bothQueued = CountDownLatch(1)
                val dispatcher = object : CoroutineDispatcher() {
                    override fun dispatch(context: CoroutineContext, block: Runnable) {
                        queue.add(block)
                        if (callbackDone.get()) bothQueued.countDown()
                    }
                }
                fun drain() {
                    while (true) {
                        val next = queue.poll() ?: break
                        next.run()
                    }
                }
                val ownerScope = CoroutineScope(SupervisorJob() + dispatcher)
                val delivered = ArrayList<OfferParty>()
                val peerGate = CompletableDeferred<UpdateCheck>()
                try {
                    val watchJob = ownerScope.launch {
                        pollServers(
                            owner = owner,
                            sources = listOf("home" to owner, "friend" to peer),
                            check = { name, _, onUnauthorized ->
                                if (name == "home") {
                                    withTimeoutOrNull(12_000) {
                                        AndroidReleaseSource(LanternApi(origin), tokenA, onUnauthorized).check(1, 26)
                                    } ?: UpdateCheck.Unreachable
                                } else {
                                    peerGate.await()
                                }
                            },
                            onUnauthorized = { _, party ->
                                ownerScope.launch { delivered += party }
                                callbackDone.set(true)
                            },
                        )
                    }
                    drain()
                    assertTrue(bothQueued.await(5, TimeUnit.SECONDS))
                    if (cancelBeforeDispatch) {
                        watchJob.cancel()
                        drain()
                    } else {
                        drain()
                        watchJob.cancel()
                        drain()
                    }
                    assertEquals("cancelBeforeDispatch=$cancelBeforeDispatch", listOf(owner), delivered)
                } finally {
                    ownerScope.cancel()
                }
            }
        }
    }

    @Test fun transient503NeverTriggersUnauthorizedCallback() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(503))
            val origin = ServerOrigin.parse(server.url("/").toString(), allowLocalCleartext = true).origin!!
            val owner = OfferParty(origin, tokenA)
            val delivered = ArrayList<OfferParty>()
            val outcome = pollServers(
                owner = owner,
                sources = listOf("home" to owner),
                check = { _, _, onUnauthorized ->
                    AndroidReleaseSource(LanternApi(origin), tokenA, onUnauthorized).check(1, 26)
                },
                onUnauthorized = { _, party -> delivered += party },
            )
            assertTrue(delivered.isEmpty())
            assertFalse(outcome.activeUnauthorized)
            assertEquals(UPDATE_RETRY_MINUTES, outcome.retryMinutes)
        }
    }

    @Test fun revocationStateClearsManualDeduplicatesRecoveryAndExcludesStaleAvailableOffers() {
        val owner = OfferParty(home, tokenA)
        val peer = OfferParty(friend, tokenB)
        val replaced = OfferParty(home, tokenB)
        val state = RevocationState()

        val first = state.record(currentActive = owner, owner = owner, source = owner, manualSource = owner)
        assertEquals(
            RevocationDecision(clearPrefetch = true, clearManual = true, dropOffersForSource = true, recoverActiveSession = true),
            first,
        )
        assertTrue(state.isRevoked(owner))

        val duplicate = state.record(currentActive = owner, owner = owner, source = owner, manualSource = null)
        assertEquals(
            RevocationDecision(clearPrefetch = true, clearManual = true, dropOffersForSource = true, recoverActiveSession = false),
            duplicate,
        )

        val staleOffers = listOf(
            PollOffer("home", OfferKey(owner, owner, release)),
            PollOffer("friend", OfferKey(owner, peer, newer)),
        )
        assertEquals(listOf("friend"), state.filterOffers(staleOffers).map { it.source })

        state.allowRetryRecovery()
        assertTrue(state.record(currentActive = owner, owner = owner, source = owner, manualSource = null).recoverActiveSession)

        val peerDecision = state.record(currentActive = owner, owner = owner, source = peer, manualSource = owner)
        assertEquals(
            RevocationDecision(clearPrefetch = true, clearManual = false, dropOffersForSource = true, recoverActiveSession = false),
            peerDecision,
        )

        val replacedDecision = state.record(currentActive = replaced, owner = owner, source = owner, manualSource = replaced)
        assertEquals(
            RevocationDecision(clearPrefetch = false, clearManual = false, dropOffersForSource = true, recoverActiveSession = false),
            replacedDecision,
        )
    }

    @Test fun revocationDecisionScopesActivePeerAndReplacedCredentials() {
        val owner = OfferParty(home, tokenA)
        val peer = OfferParty(friend, tokenB)
        val replaced = OfferParty(home, tokenB)

        assertEquals(
            RevocationDecision(clearPrefetch = true, clearManual = true, dropOffersForSource = true, recoverActiveSession = true),
            decideRevocation(currentActive = owner, owner = owner, source = owner, manualSource = peer),
        )
        assertEquals(
            RevocationDecision(clearPrefetch = true, clearManual = true, dropOffersForSource = true, recoverActiveSession = false),
            decideRevocation(currentActive = owner, owner = owner, source = peer, manualSource = peer),
        )
        assertEquals(
            RevocationDecision(clearPrefetch = true, clearManual = false, dropOffersForSource = true, recoverActiveSession = false),
            decideRevocation(currentActive = owner, owner = owner, source = peer, manualSource = owner),
        )
        assertEquals(
            RevocationDecision(clearPrefetch = false, clearManual = false, dropOffersForSource = true, recoverActiveSession = false),
            decideRevocation(currentActive = replaced, owner = owner, source = owner, manualSource = replaced),
        )
    }
}
