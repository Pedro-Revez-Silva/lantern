package local.lantern.client.model

data class PlaceIdentity(val origin: String, val token: String, val profileId: String)

class PlaceCache {
    private var active: PlaceIdentity? = null
    private var criteria: CatalogueCriteria? = null
    private val seasons = mutableMapOf<String, Int>()
    private val anchors = mutableMapOf<String, Int>()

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

    fun anchor(key: PlaceIdentity, name: String): Int? = if (active == key) anchors[name] else null

    fun saveAnchor(key: PlaceIdentity, name: String, anchor: Int): Boolean {
        if (active != key) return false
        anchors[name] = maxOf(0, anchor)
        return true
    }
}
