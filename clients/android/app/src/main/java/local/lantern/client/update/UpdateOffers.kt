package local.lantern.client.update

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import local.lantern.client.net.ServerOrigin

internal data class OfferParty(val origin: ServerOrigin, val token: String) {
    override fun toString(): String = origin.value
}

internal data class OfferKey(val owner: OfferParty, val source: OfferParty, val release: AndroidRelease)

internal data class PollResult<S>(val source: S, val party: OfferParty, val check: UpdateCheck)

internal data class PollOffer<S>(val source: S, val key: OfferKey)

internal data class PollOutcome<S>(
    val offers: List<PollOffer<S>>,
    val activeUnauthorized: Boolean,
    val revoked: List<ServerOrigin>,
    val retryMinutes: Int,
)

internal data class RevocationDecision(
    val clearPrefetch: Boolean,
    val clearManual: Boolean,
    val dropOffersForSource: Boolean,
    val recoverActiveSession: Boolean,
)

internal const val UPDATE_POLL_MINUTES = 360
internal const val UPDATE_RETRY_MINUTES = 30

internal fun decideRevocation(
    currentActive: OfferParty?,
    owner: OfferParty,
    source: OfferParty,
    manualSource: OfferParty?,
): RevocationDecision {
    val staleActiveCredential = currentActive != null && currentActive.origin == source.origin && currentActive.token != source.token
    if (staleActiveCredential) {
        return RevocationDecision(
            clearPrefetch = false,
            clearManual = false,
            dropOffersForSource = true,
            recoverActiveSession = false,
        )
    }
    val activeMatch = currentActive == owner && source == owner
    val clearManual = manualSource == source || activeMatch
    return RevocationDecision(
        clearPrefetch = true,
        clearManual = clearManual,
        dropOffersForSource = true,
        recoverActiveSession = activeMatch,
    )
}

internal suspend fun <S> pollServers(
    owner: OfferParty,
    sources: List<Pair<S, OfferParty>>,
    check: suspend (S, OfferParty) -> UpdateCheck,
    onUnauthorized: (S, OfferParty) -> Unit,
): PollOutcome<S> = coroutineScope {
    val results = sources.map { (source, party) ->
        async {
            val result = check(source, party)
            if (result == UpdateCheck.Unauthorized) onUnauthorized(source, party)
            PollResult(source, party, result)
        }
    }.awaitAll()
    pollOutcome(owner, results)
}

internal fun <S> pollOutcome(owner: OfferParty, results: List<PollResult<S>>): PollOutcome<S> {
    val offers = results.mapNotNull { result ->
        (result.check as? UpdateCheck.Available)?.let { PollOffer(result.source, OfferKey(owner, result.party, it.release)) }
    }.sortedByDescending { it.key.release.versionCode }
    val unauthorized = results.filter { it.check == UpdateCheck.Unauthorized }.map { it.party.origin }.distinct()
    return PollOutcome(
        offers = offers,
        activeUnauthorized = owner.origin in unauthorized,
        revoked = unauthorized.filter { it != owner.origin },
        retryMinutes = if (results.any { it.check == UpdateCheck.Unreachable }) UPDATE_RETRY_MINUTES else UPDATE_POLL_MINUTES,
    )
}

internal fun <T> sameOffer(held: T?, key: OfferKey, keyOf: (T) -> OfferKey): T? = held?.takeIf { keyOf(it) == key }
