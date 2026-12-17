import Foundation

public struct CatalogueCriteria: Equatable, Sendable {
    public enum Kind: String, CaseIterable, Sendable {
        case movie
        case series
    }

    public enum Watched: String, CaseIterable, Sendable {
        case unwatched
        case progress
        case watched
    }

    public enum Sort: String, CaseIterable, Sendable {
        case newest
        case oldest
        case name
    }

    public static let defaultLimit = 48
    public static let maxLimit = 60
    public static let maxOffset = 1_000_000
    public static let facetsPath = "catalogue/facets"

    public var search: String
    public var kind: Kind?
    public var availableOnly: Bool
    public var likedOnly: Bool
    public var watched: Watched?
    public var genre: String?
    public var year: Int?
    public var sourceLibrary: String?
    public var sort: Sort

    public init(search: String = "", kind: Kind? = nil, availableOnly: Bool = false, likedOnly: Bool = false,
                watched: Watched? = nil, genre: String? = nil, year: Int? = nil, sourceLibrary: String? = nil,
                sort: Sort = .newest)
    {
        self.search = search
        self.kind = kind
        self.availableOnly = availableOnly
        self.likedOnly = likedOnly
        self.watched = watched
        self.genre = genre
        self.year = year
        self.sourceLibrary = sourceLibrary
        self.sort = sort
    }

    public var q: String {
        get { search }
        set { search = newValue }
    }

    public var trimmedSearch: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var isSearching: Bool { !trimmedSearch.isEmpty }

    public var activeFilterCount: Int {
        var count = 0
        if availableOnly { count += 1 }
        if likedOnly { count += 1 }
        if watched != nil { count += 1 }
        if let genre, !genre.isEmpty { count += 1 }
        if year != nil { count += 1 }
        if let sourceLibrary, !sourceLibrary.isEmpty { count += 1 }
        if sort != .newest { count += 1 }
        return count
    }

    public func query(offset: Int, limit: Int = CatalogueCriteria.defaultLimit) -> String {
        var parts: [String] = []
        let term = trimmedSearch
        parts.append("library=" + (term.isEmpty ? "true" : "any"))
        if !term.isEmpty { parts.append("q=" + URIEncoding.component(term)) }
        if let kind { parts.append("kind=" + kind.rawValue) }
        if availableOnly { parts.append("available=true") }
        if likedOnly { parts.append("liked=true") }
        if let watched { parts.append("watched=" + watched.rawValue) }
        if let genre, !genre.isEmpty { parts.append("genre=" + URIEncoding.component(genre)) }
        if let year { parts.append("year=\(year)") }
        if let sourceLibrary, !sourceLibrary.isEmpty { parts.append("sourceLibrary=" + URIEncoding.component(sourceLibrary)) }
        parts.append("offset=\(offset)")
        parts.append("limit=\(limit)")
        parts.append("sort=" + sort.rawValue)
        return parts.joined(separator: "&")
    }

    public func path(offset: Int, limit: Int = CatalogueCriteria.defaultLimit) -> String {
        "catalogue/page?" + query(offset: offset, limit: limit)
    }
}

public enum LibraryState: String, Equatable, Sendable {
    case none
    case partial
    case complete
}

public struct CatalogueCard: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let kind: String
    public let year: Int
    public let genres: [String]
    public let poster: String
    public let backdrop: String
    public let available: Bool
    public let requested: Bool
    public let reason: String?
    public let resumeProgress: Double?
    public let library: LibraryState?

    public static func read(_ value: JSONValue) throws -> CatalogueCard {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let kind = try Read.str(o, "kind")
        guard kind == "movie" || kind == "series" else { throw LanternError.unreadable }
        let year = try Read.int(o, "year")
        guard year >= 0 else { throw LanternError.unreadable }
        let library: LibraryState?
        if let text = try Read.optionalString(o, "library") {
            guard let state = LibraryState(rawValue: text) else { throw LanternError.unreadable }
            library = state
        } else {
            library = nil
        }
        let resume = try Read.optionalNumber(o, "resumeProgress")
        if let resume, resume < 0 || resume > 1 { throw LanternError.unreadable }
        guard o["genres"] != nil else { throw LanternError.unreadable }
        return CatalogueCard(
            id: try Read.str(o, "id"), name: try Read.str(o, "name"), kind: kind, year: year,
            genres: try Read.stringArray(o, "genres"), poster: try Read.str(o, "poster"), backdrop: try Read.str(o, "backdrop"),
            available: try Read.bool(o, "available"), requested: try Read.bool(o, "requested"),
            reason: try Read.optionalString(o, "reason"), resumeProgress: resume, library: library
        )
    }
}

public struct CataloguePage: Equatable {
    public let items: [CatalogueCard]
    public let total: Int
    public let offset: Int
    public let limit: Int

    public static func read(_ value: JSONValue) throws -> CataloguePage {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let rawItems = try Read.arr(o, "items")
        let items = try rawItems.map { item -> CatalogueCard in
            guard item.objectValue != nil else { throw LanternError.unreadable }
            return try CatalogueCard.read(item)
        }
        let total = try Read.int(o, "total")
        let offset = try Read.int(o, "offset")
        let limit = try Read.int(o, "limit")
        guard total >= 0, (0 ... CatalogueCriteria.maxOffset).contains(offset), (1 ... CatalogueCriteria.maxLimit).contains(limit),
              items.count <= limit else { throw LanternError.unreadable }
        return CataloguePage(items: items, total: total, offset: offset, limit: limit)
    }
}

public struct CatalogueFacetLibrary: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let kind: String
    public let available: Bool

    public static func read(_ value: JSONValue) throws -> CatalogueFacetLibrary {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return CatalogueFacetLibrary(id: try Read.str(o, "id"), name: try Read.str(o, "name"), kind: try Read.str(o, "kind"),
                                     available: try Read.bool(o, "available"))
    }
}

public struct CatalogueFacets: Equatable {
    public let genres: [String]
    public let years: [Int]
    public let libraries: [CatalogueFacetLibrary]

    public static func read(_ value: JSONValue) throws -> CatalogueFacets {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let genres = try Read.stringArray(o, "genres")
        let yearValues = try Read.arr(o, "years")
        let years = try yearValues.map { item -> Int in
            guard let year = item.exactInt else { throw LanternError.unreadable }
            return year
        }
        let libraries = try Read.objectArray(o, "libraries", default: []) { try CatalogueFacetLibrary.read(.object($0)) }
        return CatalogueFacets(genres: genres, years: years, libraries: libraries)
    }
}

public struct CataloguePager: Equatable {
    public enum Problem: Error, Equatable, Sendable {
        case limit
        case offset
        case echoOffset
        case echoLimit
        case total
        case itemCount
        case invalidProgress
    }

    public enum ReceiveResult: Equatable, Sendable {
        case appended(added: Int, complete: Bool)
        case stale
        case invalid(Problem)
    }

    public struct Request: Equatable, Sendable {
        public let revision: Int
        public let attempt: Int
        public let criteria: CatalogueCriteria
        public let offset: Int
        public let limit: Int

        public var path: String { criteria.path(offset: offset, limit: limit) }
    }

    public let limit: Int
    public private(set) var revision: Int = 0
    public private(set) var criteria: CatalogueCriteria?
    public private(set) var items: [CatalogueCard] = []
    public private(set) var total: Int?
    public private(set) var nextOffset: Int = 0
    public private(set) var inFlight: Request?
    public private(set) var failed: Bool = false
    public private(set) var reachedEnd: Bool = false
    private var attempts: Int = 0

    public init(limit: Int = CatalogueCriteria.defaultLimit) {
        self.limit = min(CatalogueCriteria.maxLimit, max(1, limit))
    }

    public var isComplete: Bool {
        if reachedEnd { return true }
        if let total, nextOffset >= total { return true }
        return false
    }

    public var canLoadMore: Bool {
        criteria != nil && !isComplete && nextOffset <= CatalogueCriteria.maxOffset && inFlight == nil && !failed
    }

    public mutating func start(_ criteria: CatalogueCriteria) -> Request {
        revision += 1
        self.criteria = criteria
        items = []
        total = nil
        nextOffset = 0
        inFlight = nil
        failed = false
        reachedEnd = false
        return makeRequest(offset: 0)!
    }

    public mutating func next() -> Request? {
        guard criteria != nil, inFlight == nil, !failed, !isComplete, nextOffset <= CatalogueCriteria.maxOffset else { return nil }
        return makeRequest(offset: nextOffset)
    }

    public mutating func retry() -> Request? {
        guard criteria != nil, inFlight == nil, failed, !isComplete, nextOffset <= CatalogueCriteria.maxOffset else { return nil }
        failed = false
        return makeRequest(offset: nextOffset)
    }

    public mutating func receive(_ page: CataloguePage, for request: Request) -> ReceiveResult {
        guard request.revision == revision, inFlight == request else { return .stale }
        guard (1 ... CatalogueCriteria.maxLimit).contains(request.limit) else { return reject(.limit) }
        guard (0 ... CatalogueCriteria.maxOffset).contains(request.offset) else { return reject(.offset) }
        guard page.offset == request.offset else { return reject(.echoOffset) }
        guard page.limit == request.limit else { return reject(.echoLimit) }
        guard page.limit <= CatalogueCriteria.maxLimit else { return reject(.limit) }
        guard page.offset <= CatalogueCriteria.maxOffset else { return reject(.offset) }
        guard page.total >= 0 else { return reject(.total) }
        guard page.items.count <= page.limit else { return reject(.itemCount) }
        guard page.total >= request.offset, page.items.count <= page.total - request.offset else { return reject(.invalidProgress) }
        var seen = Set(items.map(\.id))
        var added = 0
        for card in page.items where seen.insert(card.id).inserted {
            items.append(card)
            added += 1
        }
        nextOffset = request.offset + page.items.count
        total = page.total
        inFlight = nil
        failed = false
        if page.items.isEmpty || nextOffset >= page.total || nextOffset <= request.offset { reachedEnd = true }
        return .appended(added: added, complete: isComplete)
    }

    public mutating func fail(_ request: Request) -> Bool {
        guard request.revision == revision, inFlight == request else { return false }
        inFlight = nil
        failed = true
        return true
    }

    public func isCurrent(_ request: Request) -> Bool {
        request.revision == revision && inFlight == request
    }

    private mutating func reject(_ problem: Problem) -> ReceiveResult {
        inFlight = nil
        failed = true
        return .invalid(problem)
    }

    private mutating func makeRequest(offset: Int) -> Request? {
        guard let criteria, (0 ... CatalogueCriteria.maxOffset).contains(offset) else { return nil }
        attempts += 1
        let request = Request(revision: revision, attempt: attempts, criteria: criteria, offset: offset, limit: limit)
        inFlight = request
        return request
    }
}
