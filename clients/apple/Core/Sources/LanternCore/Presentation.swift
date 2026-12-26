import Foundation

public enum PresentationSource: String, Equatable, Sendable {
    case tmdb
    case jellyfin
}

public struct PresentationIdentity: Equatable, Sendable {
    public let provider: String
    public let kind: String
    public let providerId: Int
    public let source: String

    public static func read(_ value: JSONValue) throws -> PresentationIdentity {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let provider = try Read.str(o, "provider")
        guard provider == "tmdb" else { throw LanternError.unreadable }
        let kind = try Read.str(o, "kind")
        guard kind == "movie" || kind == "series" else { throw LanternError.unreadable }
        let providerId = try Read.int(o, "providerId")
        guard providerId > 0 else { throw LanternError.unreadable }
        let source = try Read.str(o, "source")
        guard source == "linked" || source == "reviewed" else { throw LanternError.unreadable }
        return PresentationIdentity(provider: provider, kind: kind, providerId: providerId, source: source)
    }
}

public struct PresentationPerson: Equatable, Sendable {
    public let name: String
    public let role: String
    public let image: String

    public static func read(_ value: JSONValue) throws -> PresentationPerson {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return PresentationPerson(name: try Read.text(o, "name"), role: try Read.text(o, "role"), image: try Read.text(o, "image"))
    }
}

public struct PresentationFacts: Equatable, Sendable {
    public let overview: String
    public let tagline: String
    public let genres: [String]
    public let released: String
    public let lastAired: String
    public let runtime: Int?
    public let seasons: Int?
    public let episodes: Int?
    public let status: String
    public let originalName: String
    public let originalLanguage: String
    public let languages: [String]
    public let countries: [String]
    public let studios: [String]
    public let networks: [String]
    public let certification: String?
    public let certificationCountry: String
    public let backdrop: String?

    public static func read(_ value: JSONValue) throws -> PresentationFacts {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return PresentationFacts(
            overview: try Read.text(o, "overview"), tagline: try Read.text(o, "tagline"),
            genres: try Read.stringArray(o, "genres"), released: try Read.text(o, "released"),
            lastAired: try Read.text(o, "lastAired"), runtime: try Read.optionalInt(o, "runtime"),
            seasons: try Read.optionalInt(o, "seasons"), episodes: try Read.optionalInt(o, "episodes"),
            status: try Read.text(o, "status"), originalName: try Read.text(o, "originalName"),
            originalLanguage: try Read.text(o, "originalLanguage"), languages: try Read.stringArray(o, "languages"),
            countries: try Read.stringArray(o, "countries"), studios: try Read.stringArray(o, "studios"),
            networks: try Read.stringArray(o, "networks"), certification: try Read.optionalString(o, "certification"),
            certificationCountry: try Read.text(o, "certificationCountry"), backdrop: try Read.optionalString(o, "backdrop")
        )
    }
}

public struct PresentationRelated: Equatable, Identifiable, Sendable {
    public let providerId: Int
    public let kind: String
    public let name: String
    public let year: Int
    public let overview: String
    public let poster: String
    public let backdrop: String?
    public let titleId: String?
    public let library: LibraryState?
    public let requested: Bool

    public var id: String { titleId ?? "\(kind):\(providerId)" }

    public static func read(_ value: JSONValue) throws -> PresentationRelated {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let kind = try Read.str(o, "kind")
        guard kind == "movie" || kind == "series" else { throw LanternError.unreadable }
        let providerId = try Read.int(o, "providerId")
        guard providerId > 0 else { throw LanternError.unreadable }
        let year = try Read.int(o, "year")
        guard year >= 0 else { throw LanternError.unreadable }
        let library: LibraryState?
        if let text = try Read.optionalString(o, "library") {
            guard let state = LibraryState(rawValue: text) else { throw LanternError.unreadable }
            library = state
        } else {
            library = nil
        }
        let rawTitleId = try Read.optionalString(o, "titleId")
        let titleId = rawTitleId.flatMap { $0.isEmpty ? nil : $0 }
        return PresentationRelated(
            providerId: providerId, kind: kind, name: try Read.str(o, "name"), year: year,
            overview: try Read.text(o, "overview"), poster: try Read.text(o, "poster"),
            backdrop: try Read.optionalString(o, "backdrop"), titleId: titleId, library: library,
            requested: try Read.optionalBool(o, "requested", default: false)
        )
    }
}

public struct TitlePresentation: Equatable, Sendable {
    public enum State: String, Equatable, Sendable {
        case ready
        case unidentified
        case unavailable
    }

    public let state: State
    public let source: PresentationSource?
    public let identity: PresentationIdentity?
    public let message: String
    public let facts: PresentationFacts?
    public let cast: [PresentationPerson]
    public let crew: [PresentationPerson]
    public let related: [PresentationRelated]

    public var localRelated: [PresentationRelated] { related.filter { $0.titleId != nil } }

    public static func read(_ value: JSONValue) throws -> TitlePresentation {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        guard let rawState = o.string("state"), let state = State(rawValue: rawState) else { throw LanternError.unreadable }
        let source: PresentationSource?
        if let text = try Read.optionalString(o, "source") {
            guard let parsed = PresentationSource(rawValue: text) else { throw LanternError.unreadable }
            source = parsed
        } else {
            source = nil
        }
        let identity = try Read.optionalObject(o, "identity").map { try PresentationIdentity.read(.object($0)) }
        let facts = try Read.optionalObject(o, "facts").map { try PresentationFacts.read(.object($0)) }
        return TitlePresentation(
            state: state, source: source, identity: identity, message: try Read.text(o, "message"), facts: facts,
            cast: try Read.objectArray(o, "cast", default: []) { try PresentationPerson.read(.object($0)) },
            crew: try Read.objectArray(o, "crew", default: []) { try PresentationPerson.read(.object($0)) },
            related: try Read.objectArray(o, "related", default: []) { try PresentationRelated.read(.object($0)) }
        )
    }
}

public struct SeasonEpisodePresentation: Equatable, Identifiable, Sendable {
    public let episodeId: String
    public let name: String
    public let overview: String
    public let still: String
    public let runtime: Int?

    public var id: String { episodeId }

    public static func read(_ value: JSONValue) throws -> SeasonEpisodePresentation {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let episodeId = try Read.str(o, "episodeId")
        guard !episodeId.isEmpty else { throw LanternError.unreadable }
        return SeasonEpisodePresentation(
            episodeId: episodeId, name: try Read.text(o, "name"), overview: try Read.text(o, "overview"),
            still: try Read.text(o, "still"), runtime: try Read.optionalInt(o, "runtime")
        )
    }
}

public struct JoinedEpisode: Equatable, Identifiable {
    public let episode: Episode
    public let metadata: SeasonEpisodePresentation?

    public var id: String { episode.id }
    public var name: String {
        if let metadata, !metadata.name.isEmpty { return metadata.name }
        return episode.name
    }
    public var overview: String { metadata?.overview ?? "" }
    public var still: String? {
        guard let metadata, !metadata.still.isEmpty else { return nil }
        return metadata.still
    }
    public var runtime: Int? { metadata?.runtime }
}

public struct SeasonPresentation: Equatable, Sendable {
    public enum State: String, Equatable, Sendable {
        case ready
        case unmapped
        case unidentified
        case unavailable
    }

    public let state: State
    public let source: PresentationSource?
    public let episodes: [SeasonEpisodePresentation]

    public static func read(_ value: JSONValue) throws -> SeasonPresentation {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        guard let rawState = o.string("state"), let state = State(rawValue: rawState) else { throw LanternError.unreadable }
        let source: PresentationSource?
        if let text = try Read.optionalString(o, "source") {
            guard let parsed = PresentationSource(rawValue: text) else { throw LanternError.unreadable }
            source = parsed
        } else {
            source = nil
        }
        let episodes = try Read.objectArray(o, "episodes", default: []) { try SeasonEpisodePresentation.read(.object($0)) }
        return SeasonPresentation(state: state, source: source, episodes: episodes)
    }

    public func metadata(for episodeId: String) -> SeasonEpisodePresentation? {
        guard state == .ready else { return nil }
        return episodes.first { $0.episodeId == episodeId }
    }

    public func joined(_ local: [Episode]) -> [JoinedEpisode] {
        var byId: [String: SeasonEpisodePresentation] = [:]
        if state == .ready {
            for item in episodes where byId[item.episodeId] == nil {
                byId[item.episodeId] = item
            }
        }
        return local.map { JoinedEpisode(episode: $0, metadata: byId[$0.id]) }
    }
}
