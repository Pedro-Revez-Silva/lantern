import Foundation

/// Readers for the existing Lantern DTOs (src/lib/types.ts, src/lib/media-versions.ts).
/// Required fields are type-checked: an unreadable reply is an error, never a
/// shorter list or an invented default. Optional fields that older servers omit
/// stay nil. Raw objects are kept where exact echo checks need them.
enum Read {
    static func str(_ o: JSONObject, _ key: String) throws -> String {
        guard let value = o.string(key) else { throw LanternError.unreadable }
        return value
    }

    static func num(_ o: JSONObject, _ key: String) throws -> Double {
        guard let value = o.number(key) else { throw LanternError.unreadable }
        return value
    }

    static func int(_ o: JSONObject, _ key: String) throws -> Int {
        guard let value = o.exactInt(key) else { throw LanternError.unreadable }
        return value
    }

    static func bool(_ o: JSONObject, _ key: String) throws -> Bool {
        guard let value = o.bool(key) else { throw LanternError.unreadable }
        return value
    }

    static func arr(_ o: JSONObject, _ key: String) throws -> [JSONValue] {
        guard let value = o.array(key) else { throw LanternError.unreadable }
        return value
    }

    static func objects<T>(_ values: [JSONValue], _ read: (JSONObject) throws -> T) throws -> [T] {
        try values.map { value in
            guard let object = value.objectValue else { throw LanternError.unreadable }
            return try read(object)
        }
    }

    static func strings(_ value: JSONValue?) -> [String]? {
        value?.arrayValue.map { $0.compactMap(\.stringValue) }
    }

    static func optionalString(_ o: JSONObject, _ key: String) throws -> String? {
        guard let value = o[key] else { return nil }
        if value.isNull { return nil }
        guard case let .string(text) = value else { throw LanternError.unreadable }
        return text
    }

    static func text(_ o: JSONObject, _ key: String) throws -> String {
        try optionalString(o, key) ?? ""
    }

    static func optionalTimestamp(_ o: JSONObject, _ key: String) throws -> String? {
        guard let value = o[key], !value.isNull else { return nil }
        guard case let .string(text) = value, GuideClock.parseTimestamp(text) != nil else { throw LanternError.unreadable }
        return text
    }

    static func optionalInt(_ o: JSONObject, _ key: String) throws -> Int? {
        guard let value = o[key], !value.isNull else { return nil }
        guard let number = value.exactInt else { throw LanternError.unreadable }
        return number
    }

    static func optionalNumber(_ o: JSONObject, _ key: String) throws -> Double? {
        guard let value = o[key], !value.isNull else { return nil }
        guard let number = value.numberValue, number.isFinite else { throw LanternError.unreadable }
        return number
    }

    static func optionalBool(_ o: JSONObject, _ key: String, default defaultValue: Bool = false) throws -> Bool {
        guard let value = o[key] else { return defaultValue }
        guard let flag = value.boolValue else { throw LanternError.unreadable }
        return flag
    }

    static func stringArray(_ o: JSONObject, _ key: String, default defaultValue: [String] = []) throws -> [String] {
        guard let value = o[key] else { return defaultValue }
        guard let items = value.arrayValue else { throw LanternError.unreadable }
        return try items.map { item in
            guard case let .string(text) = item else { throw LanternError.unreadable }
            return text
        }
    }

    static func objectArray<T>(_ o: JSONObject, _ key: String, default defaultValue: [T] = [],
                               _ read: (JSONObject) throws -> T) throws -> [T]
    {
        guard let value = o[key] else { return defaultValue }
        guard let items = value.arrayValue else { throw LanternError.unreadable }
        return try items.map { item in
            guard let object = item.objectValue else { throw LanternError.unreadable }
            return try read(object)
        }
    }

    static func optionalObject(_ o: JSONObject, _ key: String) throws -> JSONObject? {
        guard let value = o[key], !value.isNull else { return nil }
        guard let object = value.objectValue else { throw LanternError.unreadable }
        return object
    }

    static let token32 = try! NSRegularExpression(pattern: "^[a-f0-9]{32}$")

    static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    static func isToken32(_ value: String?) -> Bool {
        guard let value, value.count == 32 else { return false }
        return value.allSatisfy { ("0" ... "9").contains($0) || ("a" ... "f").contains($0) }
    }

    static func isHex(_ value: String?, count: ClosedRange<Int>) -> Bool {
        guard let value, count.contains(value.count) else { return false }
        return value.allSatisfy { ("0" ... "9").contains($0) || ("a" ... "f").contains($0) }
    }
}

public struct Profile: Equatable, Identifiable {
    public let id: String
    public let accountId: String
    public let accountName: String
    public let name: String
    public let avatar: String
    public let ageLimit: Int?
    public let canRecord: Bool
    public let locked: Bool
    public let isManager: Bool

    public static func read(_ o: JSONObject) throws -> Profile {
        Profile(
            id: try Read.str(o, "id"), accountId: try Read.str(o, "accountId"), accountName: o.string("accountName") ?? "",
            name: try Read.str(o, "name"), avatar: o.string("avatar") ?? "", ageLimit: o.exactInt("ageLimit"),
            canRecord: o.bool("canRecord") ?? false, locked: try Read.bool(o, "locked"), isManager: o.bool("isManager") ?? false
        )
    }
}

public struct Bootstrap: Equatable {
    public let profiles: [Profile]
    public let activeProfile: Profile?
    public let recordingsConfigured: Bool
    public let demo: Bool?

    public var demoMode: Bool { demo != false }

    public static func read(_ value: JSONValue) throws -> Bootstrap {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return Bootstrap(
            profiles: try Read.objects(try Read.arr(o, "profiles"), Profile.read),
            activeProfile: try o.object("activeProfile").map(Profile.read),
            recordingsConfigured: o.bool("recordingsConfigured") ?? false,
            demo: o["demo"]?.boolValue
        )
    }

    public static func restrictsUpdates(_ bootstrap: Bootstrap?) -> Bool {
        bootstrap?.demoMode ?? true
    }
}

public enum AccessRecovery: Equatable {
    case keepProfile(adopt: Bootstrap, updatePolicyChanged: Bool)
    case chooseProfile(adopt: Bootstrap)
    case signedOut

    public static func resolve(current: Bootstrap?, refreshed: Bootstrap, activeProfileId: String?) -> AccessRecovery {
        if refreshed.profiles.isEmpty { return .signedOut }
        guard refreshed.activeProfile?.id == activeProfileId else { return .chooseProfile(adopt: refreshed) }
        let changed = Bootstrap.restrictsUpdates(current) != Bootstrap.restrictsUpdates(refreshed)
        return .keepProfile(adopt: refreshed, updatePolicyChanged: changed)
    }
}

public struct Preferences: Equatable {
    public var subtitleLanguage: String
    public var audioLanguage: String
    public var audioRole: String?
    public var qualityCap: Int?
    /// False when the reply had no `qualityCap` key (older servers cannot store it).
    public var qualityCapStored: Bool

    public static func read(_ value: JSONValue) throws -> Preferences {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let subtitle = o.string("subtitleLanguage") ?? ""
        let audio = o.string("audioLanguage") ?? ""
        return Preferences(
            subtitleLanguage: subtitle.isEmpty ? "off" : subtitle, audioLanguage: audio.isEmpty ? "original" : audio,
            audioRole: o.string("audioRole"), qualityCap: o.exactInt("qualityCap"), qualityCapStored: o.has("qualityCap")
        )
    }
}

public struct SubtitleRef: Equatable {
    public let id: String
    public let language: String
    public let label: String

    static func read(_ o: JSONObject) throws -> SubtitleRef {
        SubtitleRef(id: try Read.str(o, "id"), language: o.string("language") ?? "", label: o.string("label") ?? "")
    }
}

public struct Playable: Equatable {
    public let kind: String
    public let fileId: String
    public let segmentId: String?
    public let versionKey: String
    public let duration: Double
    public let partsId: String?

    static func read(_ o: JSONObject?) throws -> Playable? {
        guard let o else { return nil }
        return Playable(
            kind: try Read.str(o, "kind"), fileId: try Read.str(o, "fileId"), segmentId: o.string("segmentId"),
            versionKey: try Read.str(o, "versionKey"), duration: o.number("duration") ?? 0, partsId: o.string("partsId")
        )
    }
}

public struct Episode: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let season: Int
    public let number: Int
    public let fileId: String?
    public let playable: Playable?
    public let duration: Double
    public let position: Double
    public let completed: Bool

    /// A valid whole file or a valid reviewed range/joined episode; otherwise shown as unavailable.
    public var isPlayable: Bool { fileId != nil || playable != nil }
    public var label: String { "S\(season) E\(number) · \(name)" }

    static func read(_ o: JSONObject) throws -> Episode {
        Episode(
            id: try Read.str(o, "id"), name: try Read.str(o, "name"), season: try Read.int(o, "season"),
            number: try Read.int(o, "number"), fileId: o.string("fileId"), playable: try Playable.read(o.object("playable")),
            duration: o.number("duration") ?? 0, position: o.number("position") ?? 0, completed: o.bool("completed") ?? false
        )
    }
}

public struct Season: Equatable, Identifiable {
    public var id: Int { number }
    public let number: Int
    public let name: String
    public let episodeCount: Int
    public let loaded: Bool

    static func read(_ o: JSONObject) throws -> Season {
        Season(number: try Read.int(o, "number"), name: o.string("name") ?? "", episodeCount: o.exactInt("episodeCount") ?? 0,
               loaded: o.bool("loaded") ?? false)
    }
}

public struct Title: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let kind: String
    public let year: Int
    public let overview: String
    public let genres: [String]
    public let ageRating: Int?
    public let duration: Double
    public let poster: String
    public let available: Bool
    public let fileId: String?
    public let playable: Playable?
    public let resolution: String?
    public let playEpisodeId: String?
    public let playbackAction: String
    public let position: Double
    public let completed: Bool
    public let sample: Bool
    public let episodes: [Episode]
    public let seasons: [Season]
    public var backdrop: String = ""
    public var inList: Bool = false
    public var progress: Double = 0
    public var reason: String? = nil
    public var playSeason: Int? = nil
    public var requested: Bool = false

    public var isSeries: Bool { kind == "series" }
    public var isPlayable: Bool { fileId != nil || playable != nil }

    public static func read(_ o: JSONObject) throws -> Title {
        let kind = try Read.str(o, "kind")
        guard kind == "movie" || kind == "series" else { throw LanternError.unreadable }
        let rawProgress = try Read.optionalNumber(o, "progress") ?? 0
        return Title(
            id: try Read.str(o, "id"), name: try Read.str(o, "name"), kind: kind, year: try Read.int(o, "year"),
            overview: o.string("overview") ?? "", genres: Read.strings(o["genres"]) ?? [], ageRating: o.exactInt("ageRating"),
            duration: o.number("duration") ?? 0, poster: o.string("poster") ?? "", available: o.bool("available") ?? false,
            fileId: o.string("fileId"), playable: try Playable.read(o.object("playable")), resolution: o.string("resolution"),
            playEpisodeId: o.string("playEpisodeId"), playbackAction: o.string("playbackAction") ?? "start",
            position: o.number("position") ?? 0, completed: o.bool("completed") ?? false, sample: o.bool("sample") ?? false,
            episodes: try Read.objects(o.array("episodes") ?? [], Episode.read),
            seasons: try Read.objects(o.array("seasons") ?? [], Season.read),
            backdrop: try Read.optionalString(o, "backdrop") ?? "",
            inList: try Read.optionalBool(o, "inList", default: false),
            progress: min(1, max(0, rawProgress)),
            reason: try Read.optionalString(o, "reason"),
            playSeason: try Read.optionalInt(o, "playSeason"),
            requested: try Read.optionalBool(o, "requested", default: false)
        )
    }

    public static func readList(_ value: JSONValue) throws -> [Title] {
        guard let items = value.arrayValue else { throw LanternError.unreadable }
        return try Read.objects(items, read)
    }

    /// The next known episode after `episode` in season/number order (Specials last), or nil.
    public func episode(after episode: Episode) -> Episode? {
        func key(_ e: Episode) -> (Int, Int) { (e.season == 0 ? Int.max : e.season, e.number) }
        let ordered = episodes.sorted { key($0) < key($1) }
        guard let index = ordered.firstIndex(where: { $0.id == episode.id }), index + 1 < ordered.count else { return nil }
        return ordered[index + 1]
    }
}

public struct VersionResume: Equatable {
    public let position: Double
    public let duration: Double
    public let completed: Bool
    public let basis: String
}

public struct MediaVersion: Equatable {
    /// The exact server object; contract checks read it, never a normalized copy.
    public let raw: JSONObject
    public let fileId: String
    public let sourceKind: String
    public let segmentId: String?
    public let versionKey: String
    public let allowedModes: [String]
    public let displayName: String
    public let note: String?
    public let isDefault: Bool
    public let selected: Bool
    public let duration: Double
    public let resolution: String?
    public let container: String
    public let subtitles: [SubtitleRef]
    public let resume: VersionResume
    public let partsId: String?
    public let partsCount: Int?
    public let partsDigest: String?

    public var isRange: Bool { segmentId != nil }
    /// Any sign of a joined episode: such a version never opens as its first member file.
    public var isParts: Bool { sourceKind == "parts" || partsId != nil || raw.has("parts") && !raw.isNull("parts") }

    /// `versionResumePoint`: a completed item replays, otherwise resume exactly.
    public var resumePoint: Double { resume.basis == "none" || resume.completed ? 0 : max(0, resume.position) }

    public var summary: String {
        [
            displayName,
            isRange ? "Reviewed episode range" : nil,
            isParts ? partsCount.map { "One episode joined from \($0) files" } : nil,
            resolution,
            duration > 0 ? Clock.label(duration) : nil,
            container.isEmpty ? nil : container,
        ].compactMap { $0 }.joined(separator: " · ")
    }

    public static func read(_ o: JSONObject) throws -> MediaVersion {
        let fileId = try Read.str(o, "fileId")
        let resume = o.object("resume")
        let parts = o.object("parts")
        let kind = o.string("sourceKind") ?? ""
        return MediaVersion(
            raw: o, fileId: fileId, sourceKind: kind.isEmpty ? "file" : kind, segmentId: o.string("segmentId"),
            versionKey: o.string("versionKey") ?? "file:\(fileId)",
            allowedModes: Read.strings(o["allowedModes"]) ?? ["auto", "direct", "remux"],
            displayName: try Read.str(o, "displayName"), note: o.string("note"), isDefault: o.bool("isDefault") ?? false,
            selected: o.bool("selected") ?? false, duration: o.number("duration") ?? 0, resolution: o.string("resolution"),
            container: o.string("container") ?? "",
            subtitles: try Read.objects(o.array("subtitles") ?? [], SubtitleRef.read),
            resume: VersionResume(
                position: resume?.number("position") ?? 0, duration: resume?.number("duration") ?? 0,
                completed: resume?.bool("completed") ?? false, basis: resume?.string("basis") ?? "none"
            ),
            partsId: o.string("partsId"), partsCount: parts?.exactInt("count"), partsDigest: parts?.string("digest")
        )
    }
}

public struct MediaVersionList: Equatable {
    public let titleId: String
    public let episodeId: String?
    public let itemId: String
    public let versions: [MediaVersion]
    public let selectedVersionKey: String?
    public let selectedFileId: String?
    public let selectionUnavailable: Bool

    /// The version this profile last watched, else the default; never a guess.
    public var preferred: MediaVersion? {
        versions.first { $0.versionKey == selectedVersionKey }
            ?? selectedFileId.flatMap { id in versions.first { $0.fileId == id && $0.segmentId == nil && !$0.isParts } }
            ?? versions.first { $0.selected }
            ?? versions.first { $0.isDefault }
    }

    public static func read(_ value: JSONValue) throws -> MediaVersionList {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return MediaVersionList(
            titleId: try Read.str(o, "titleId"), episodeId: o.string("episodeId"), itemId: try Read.str(o, "itemId"),
            versions: try Read.objects(try Read.arr(o, "versions"), MediaVersion.read),
            selectedVersionKey: o.string("selectedVersionKey"), selectedFileId: o.string("selectedFileId"),
            selectionUnavailable: o.bool("selectionUnavailable") ?? false
        )
    }
}

public struct TrackInfo: Equatable {
    public let id: String
    public let index: Int
    public let language: String
    public let label: String
    public let role: String
    public let codec: String
    public let supported: Bool
    public let url: String?
    public let burnInAvailable: Bool?
    public let burnInReason: String?

    public var name: String {
        if !label.isEmpty { return label }
        return language.isEmpty ? "Track \(index)" : language
    }

    static func read(_ o: JSONObject) throws -> TrackInfo {
        let burn = o.object("burnIn")
        return TrackInfo(
            id: o.string("id") ?? "", index: try Read.int(o, "index"), language: o.string("language") ?? "",
            label: o.string("label") ?? "", role: o.string("role") ?? "main", codec: o.string("codec") ?? "",
            supported: o.bool("supported") ?? false, url: o.string("url"), burnInAvailable: burn?.bool("available"),
            burnInReason: burn?.string("reason")
        )
    }
}

public struct Sidecar: Equatable {
    public let id: String
    public let language: String
    public let label: String
    public let url: String
}

/// One server playback session; `raw` is kept for exact echo, negotiation and ownership checks.
public struct PlaybackSession: Equatable {
    public let raw: JSONObject
    public let id: String
    public let fileId: String
    public let startTime: Double
    public let mode: String
    public let url: String
    public let duration: Double
    public let audio: [TrackInfo]
    public let selectedAudio: Int?
    public let subtitles: [TrackInfo]
    public let burnInSubtitleTrack: Int?
    public let segmentId: String?
    public let versionKey: String?
    public let timeline: String?
    public let mediaTimeOffset: Double?
    public let sidecars: [Sidecar]
    public let progressGrant: String?
    public let capabilities: JSONObject?

    public var sourceKind: String? { raw.string("sourceKind") }
    public var partsId: String? { raw.string("partsId") }

    public static func read(_ value: JSONValue) throws -> PlaybackSession {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        let id = try Read.str(o, "id")
        guard Read.isToken32(id) else { throw LanternError.unreadable }
        return PlaybackSession(
            raw: o, id: id, fileId: try Read.str(o, "fileId"), startTime: try Read.num(o, "startTime"),
            mode: try Read.str(o, "mode"), url: try Read.str(o, "url"), duration: try Read.num(o, "duration"),
            audio: try Read.objects(try Read.arr(o, "audio"), TrackInfo.read), selectedAudio: o.exactInt("selectedAudio"),
            subtitles: try Read.objects(try Read.arr(o, "subtitles"), TrackInfo.read),
            burnInSubtitleTrack: o.exactInt("burnInSubtitleTrack"), segmentId: o.string("segmentId"),
            versionKey: o.string("versionKey"), timeline: o.string("timeline"), mediaTimeOffset: o.number("mediaTimeOffset"),
            sidecars: try Read.objects(o.array("sidecars") ?? []) { s in
                Sidecar(id: try Read.str(s, "id"), language: s.string("language") ?? "", label: s.string("label") ?? "",
                        url: try Read.str(s, "url"))
            },
            progressGrant: o.string("progressGrant"), capabilities: o.object("capabilities")
        )
    }

    /// Offset between the player's media clock and the item's own clock.
    public var mediaClockOffset: Double {
        timeline == "episode-relative" ? (mediaTimeOffset ?? 0) : -startTime
    }
}

public struct TvProgramme: Equatable {
    public let id: String
    public let title: String
    public let description: String
    public let start: String
    public let end: String?
    public let restricted: Bool

    static func read(_ o: JSONObject?) throws -> TvProgramme? {
        guard let o else { return nil }
        return TvProgramme(id: o.string("id") ?? "", title: o.string("title") ?? "", description: o.string("description") ?? "",
                           start: o.string("start") ?? "", end: o.string("end"), restricted: try Read.bool(o, "restricted"))
    }
}

public struct TvChannel: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let number: Int
    public let group: String
    public let sample: Bool
    public let available: Bool
    public let playbackAllowed: Bool
    public let accessChangeAt: String?
    public let serverTime: String
    public let format: String
    public let now: TvProgramme?
    public let next: TvProgramme?
    public var favorite: Bool = false
    public var guideStatus: String = ""
    public var programmes: [TvProgramme] = []

    public static func read(_ value: JSONValue) throws -> TvChannel {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return try read(o)
    }

    static func read(_ o: JSONObject) throws -> TvChannel {
        let now = try TvProgramme.read(try Read.optionalObject(o, "now"))
        let next = try TvProgramme.read(try Read.optionalObject(o, "next"))
        let playbackAllowed = try Read.bool(o, "playbackAllowed")
        let channel = TvChannel(
            id: try Read.str(o, "id"), name: try Read.str(o, "name"), number: o.exactInt("number") ?? 0,
            group: o.string("group") ?? "", sample: o.bool("sample") ?? false, available: try Read.bool(o, "available"),
            playbackAllowed: playbackAllowed, accessChangeAt: try Read.optionalTimestamp(o, "accessChangeAt"),
            serverTime: o.string("serverTime") ?? "", format: o.string("format") ?? "",
            now: now, next: next,
            favorite: try Read.optionalBool(o, "favorite", default: false),
            guideStatus: try Read.optionalString(o, "guideStatus") ?? "",
            programmes: try Read.objectArray(o, "programmes", default: []) { object in
                guard let programme = try TvProgramme.read(object) else { throw LanternError.unreadable }
                return programme
            }
        )
        if playbackAllowed, now?.restricted == true { throw LanternError.unreadable }
        return channel
    }
}

public struct TvGuide: Equatable {
    public let channels: [TvChannel]
    public let total: Int
    public let more: Bool
    public let warning: String?
    public var groups: [String] = []
    public var source: String = ""
    public var updatedAt: String? = nil

    public static func read(_ value: JSONValue) throws -> TvGuide {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return TvGuide(channels: try Read.objects(try Read.arr(o, "channels"), TvChannel.read), total: o.exactInt("total") ?? 0,
                       more: o.bool("more") ?? false, warning: o.string("warning"),
                       groups: try Read.stringArray(o, "groups"),
                       source: try Read.optionalString(o, "source") ?? "",
                       updatedAt: try Read.optionalString(o, "updatedAt"))
    }
}

public struct Recording: Equatable, Identifiable {
    public let raw: JSONObject
    public let id: String
    public let title: String
    public let description: String
    public let channelName: String
    public let ownerName: String
    public let own: Bool
    public let restricted: Bool
    public let startsAt: Double
    public let endsAt: Double
    public let state: String
    public let message: String
    public let duration: Double
    public let position: Double
    public let completed: Bool
    public let available: Bool

    public var viewerMode: RecordingViewerMode { RecordingViewers.mode(raw) }

    public static func read(_ value: JSONValue) throws -> Recording {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return try read(o)
    }

    static func read(_ o: JSONObject) throws -> Recording {
        let restricted = try Read.bool(o, "restricted")
        let available = try Read.bool(o, "available")
        if restricted, available { throw LanternError.unreadable }
        return Recording(
            raw: o, id: try Read.str(o, "id"), title: try Read.str(o, "title"), description: o.string("description") ?? "",
            channelName: o.string("channelName") ?? "", ownerName: o.string("ownerName") ?? "", own: o.bool("own") ?? false,
            restricted: restricted, startsAt: try Read.num(o, "startsAt"), endsAt: try Read.num(o, "endsAt"),
            state: try Read.str(o, "state"), message: o.string("message") ?? "", duration: o.number("duration") ?? 0,
            position: o.number("position") ?? 0, completed: o.bool("completed") ?? false, available: available
        )
    }
}

public struct Recordings: Equatable {
    public let configured: Bool
    public let items: [Recording]
    public let more: Bool
    public let nextCursor: String?

    public static func read(_ value: JSONValue) throws -> Recordings {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        return Recordings(configured: try Read.bool(o, "configured"), items: try Read.objects(try Read.arr(o, "items"), Recording.read),
                          more: o.bool("more") ?? false, nextCursor: o.string("nextCursor"))
    }
}

public enum Clock {
    /// `0:05`, `12:34`, `1:02:03`.
    public static func label(_ seconds: Double) -> String {
        let total = seconds.isFinite ? max(0, Int(seconds.rounded(.down))) : 0
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }
}
