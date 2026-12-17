package local.lantern.client.update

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

internal const val UPDATE_POLL_MINUTES = 360
internal const val UPDATE_RETRY_MINUTES = 30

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
