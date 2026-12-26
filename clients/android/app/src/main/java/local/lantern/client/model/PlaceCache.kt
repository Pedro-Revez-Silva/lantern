package local.lantern.client.model

data class PlaceIdentity(val origin: String, val token: String, val profileId: String)

data class PlaceAnchor(
    val itemId: String?,
    val index: Int,
    val offset: Int,
    val focusId: String? = null,
    val focusIndex: Int = -1,
)

class PlaceCache {
    private var active: PlaceIdentity? = null
    private var criteria: CatalogueCriteria? = null
    private val seasons = mutableMapOf<String, Int>()
    private val anchors = mutableMapOf<String, PlaceAnchor>()

    val identity: PlaceIdentity? get() = active

    fun activate(next: PlaceIdentity) {
        if (active != next) {
            criteria = null
            seasons.clear()
            anchors.clear()
            active = next
        }
    }

    fun clear() {
        active = null
        criteria = null
        seasons.clear()
        anchors.clear()
    }

    fun catalogue(key: PlaceIdentity): CatalogueCriteria? = if (active == key) criteria else null

    fun saveCatalogue(key: PlaceIdentity, value: CatalogueCriteria): Boolean {
        if (active != key) return false
        criteria = value
        return true
    }

    fun season(key: PlaceIdentity, titleId: String): Int? = if (active == key) seasons[titleId] else null

    fun saveSeason(key: PlaceIdentity, titleId: String, season: Int): Boolean {
        if (active != key) return false
        seasons[titleId] = season
        return true
    }

    fun anchor(key: PlaceIdentity, name: String): PlaceAnchor? = if (active == key) anchors[name] else null

    fun saveAnchor(key: PlaceIdentity, name: String, anchor: PlaceAnchor): Boolean {
        if (active != key) return false
        anchors[name] = anchor.copy(index = maxOf(0, anchor.index), offset = maxOf(0, anchor.offset))
        return true
    }

    fun clearAnchor(key: PlaceIdentity, name: String) {
        if (active == key) anchors.remove(name)
    }

    fun releaseFocus(key: PlaceIdentity) {
        if (active != key) return
        for ((name, anchor) in anchors.toList()) {
            if (anchor.focusId != null) anchors[name] = anchor.copy(focusId = null, focusIndex = -1)
        }
    }
}
