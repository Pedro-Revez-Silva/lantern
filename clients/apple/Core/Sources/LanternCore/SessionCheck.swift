import Foundation

/// One explicit movie/episode playback request: exactly what is sent and what must be echoed.
public struct VodRequest: Equatable {
    public enum BurnInMode: String, Equatable { case all, forcedOnly = "forced-only" }

    public let titleId: String
    public let episodeId: String?
    public let version: MediaVersion
    public let direct: Bool
    public let audioTrack: Int?
    public let cap: Int?
    public let startTime: Double
    public let burnInTrack: Int?
    public let burnInMode: BurnInMode

    public init(titleId: String, episodeId: String?, version: MediaVersion, direct: Bool, audioTrack: Int?, cap: Int?,
                startTime: Double, burnInTrack: Int?, burnInMode: BurnInMode)
    {
        self.titleId = titleId
        self.episodeId = episodeId
        self.version = version
        self.direct = direct
        self.audioTrack = audioTrack
        self.cap = cap
        self.startTime = max(0, startTime.isFinite ? startTime : 0)
        self.burnInTrack = burnInTrack
        self.burnInMode = burnInMode
    }

    /// `POST media-versions/:titleId/playback` body (`mediaVersionPlaybackSchema`, strict).
    public var body: JSONValue {
        var o = JSONObject()
        o["episodeId"] = .optional(episodeId)
        o["fileId"] = .string(version.fileId)
        o["mode"] = .string(direct ? "direct" : "auto")
        if let audioTrack { o["audioTrack"] = .number(Double(audioTrack)) }
        o["cap"] = .optional(cap)
        o["startTime"] = .number(startTime)
        // `burnInRequest`: All omits the mode so strict older servers still accept it.
        if let burnInTrack {
            o["burnInSubtitleTrack"] = .number(Double(burnInTrack))
            if burnInMode == .forcedOnly { o["burnInSubtitleMode"] = .string(burnInMode.rawValue) }
        }
        if let segment = version.segmentId { o["segmentId"] = .string(segment) }
        // A joined episode always names itself and its contract (docs/episode-parts.md).
        if version.isParts {
            o["partsId"] = .optional(version.partsId)
            o["partsContract"] = .number(Double(Parts.contract))
        }
        return .object(o)
    }
}

/// `src/lib/episode-parts.ts` client checks.
public enum Parts {
    public static let contract = 1
    public static let timeline = "episode-parts"
    public static let modeReason =
        "This episode is joined from separate files and plays in Auto only: Original and Remux would open just one file."
    public static let unsupportedClient =
        "This episode is joined from separate files, which this server or app version cannot play as one episode."
    public static let refused = "The server did not open this exact joined episode. Reopen playback."
    public static let evidenceNotice =
        "Caption checks are not available for episodes joined from separate files. Each file’s own checks do not describe the joined captions."

    /// Why a version's joined-episode offer cannot be opened (nil when it can).
    /// An omitted, unknown or malformed offer is never treated as a whole file.
    public static func offerProblem(_ version: JSONObject) -> String? {
        guard version.string("sourceKind") == "parts",
              let id = version.string("partsId"), Read.isToken32(id),
              version.string("versionKey") == "parts:\(id)",
              let p = version.object("parts"),
              p["contract"]?.isExactly(contract) == true,
              let count = p["count"]?.numberValue, count.rounded(.towardZero) == count, count >= 2, count <= 8,
              Read.isHex(p.string("digest"), count: 8 ... 64),
              version["allowedModes"] == JSONValue.array([.string("auto")])
        else { return unsupportedClient }
        return nil
    }

    public struct Requested: Equatable {
        public let partsId: String
        public let versionKey: String
        public let count: Int
        public let digest: String

        public init(partsId: String, versionKey: String, count: Int, digest: String) {
            self.partsId = partsId
            self.versionKey = versionKey
            self.count = count
            self.digest = digest
        }

        public init?(_ version: MediaVersion) {
            guard let id = version.partsId, let count = version.partsCount, let digest = version.partsDigest else { return nil }
            self.init(partsId: id, versionKey: version.versionKey, count: count, digest: digest)
        }
    }

    /// Whether a started session is exactly the requested joined episode (or,
    /// when none was requested, exactly not one). Checked before ownership,
    /// capability checks, caption tracks or any media URL are used.
    public static func echoProblem(_ requested: Requested?, _ data: JSONObject) -> String? {
        guard let requested else {
            let partsIdAbsent = data["partsId"] == nil || data.isNull("partsId")
            let partsAbsent = data["parts"] == nil || data.isNull("parts")
            return partsIdAbsent && data.string("sourceKind") != "parts" && data.string("timeline") != timeline && partsAbsent
                ? nil : refused
        }
        guard data.string("sourceKind") == "parts",
              data.string("partsId") == requested.partsId,
              data.string("versionKey") == requested.versionKey,
              data.string("timeline") == timeline,
              data.string("mode") == "adaptive",
              data["startTime"]?.isExactly(0) == true,
              data["allowedModes"] == JSONValue.array([.string("auto")]),
              let duration = data["duration"]?.numberValue, duration.isFinite, duration > 0,
              Read.isHex(data.string("progressGrant"), count: 48 ... 48),
              let p = data.object("parts"),
              p["contract"]?.isExactly(contract) == true,
              p["count"]?.isExactly(requested.count) == true,
              p.string("digest") == requested.digest,
              let members = p.array("members"), members.count == requested.count
        else { return refused }
        var at = 0.0
        for (i, item) in members.enumerated() {
            guard let m = item.objectValue, m["ordinal"]?.isExactly(i + 1) == true,
                  let start = m["start"]?.numberValue, start.isFinite,
                  let length = m["duration"]?.numberValue, length.isFinite, length > 0,
                  abs(start - at) <= 0.001 else { return refused }
            at = start + length
        }
        return abs(at - duration) > 0.001 ? refused : nil
    }
}

/// `src/lib/burn-in.ts`: server-rendered bitmap captions (PGS, DVD, DVB).
public enum BurnIn {
    public static let modeNotice = "Turn off burned-in captions to use Original or Remux."
    public static let forcedUnconfirmed = "This server did not confirm Forced captions only, so nothing was opened."
    public static let displayMismatch = "The server opened a different caption display than the one chosen, so nothing was opened."
    public static let unsupported = "This server cannot burn these captions into the video."
    public static let notice =
        "These captions are drawn into the video by the server, so playback uses Auto. Turning them off or choosing a text caption reopens the stream at the same place."
    public static let forcedNotice =
        "Only captions this track marks as forced are drawn, often signs or other-language lines. Stretches with none are expected; Lantern cannot confirm the marks are complete or translated correctly."

    /// Nil when the session acknowledges the chosen display. An older server
    /// omits the mode and can only serve All; it never satisfies Forced.
    public static func modeProblem(track: Int?, mode: VodRequest.BurnInMode, session: JSONObject) -> String? {
        let echoed = session["burnInSubtitleMode"]
        if track == nil { return echoed == nil || echoed == JSONValue.null ? nil : displayMismatch }
        if mode == .forcedOnly { return echoed == JSONValue.string("forced-only") ? nil : forcedUnconfirmed }
        return echoed == nil || echoed == JSONValue.string("all") ? nil : displayMismatch
    }

    public struct Choice: Equatable {
        public let label: String
        public let track: Int
        /// Nil for a track that cannot be drawn (then `reason` explains why).
        public let mode: VodRequest.BurnInMode?
        public let selected: Bool
        public let reason: String?
    }

    /// Caption entries for embedded bitmap tracks, exactly from the session's
    /// capability for this whole file or reviewed range: never assumed.
    public static func choices(_ session: PlaybackSession, burnIn: Int?, mode: VodRequest.BurnInMode) -> [Choice] {
        session.subtitles.filter { !$0.supported && $0.burnInAvailable != nil }.flatMap { t -> [Choice] in
            let label = t.name
            var name = label
            if t.codec == "dvd_subtitle", !label.lowercased().contains("dvd") { name += " · DVD" }
            if t.codec == "dvb_subtitle", !label.lowercased().contains("dvb") { name += " · DVB" }
            if t.burnInAvailable == true {
                return [
                    Choice(label: "\(name) · burned in · all captions", track: t.index, mode: .all,
                           selected: burnIn == t.index && mode == .all, reason: nil),
                    Choice(label: "\(name) · burned in · forced captions only", track: t.index, mode: .forcedOnly,
                           selected: burnIn == t.index && mode == .forcedOnly, reason: nil),
                ]
            }
            return [Choice(label: "\(name) · unavailable", track: t.index, mode: nil, selected: false,
                           reason: t.burnInReason ?? "This caption track cannot be shown.")]
        }
    }
}

/// Echo verification of a started movie/episode session before any media is used.
public enum SessionCheck {
    public static let segmentModeReason =
        "Reviewed episode ranges play in Auto only: Original and Remux would expose the whole combined file."
    public static let rangeRefused = "The server did not open this exact episode range. Reopen playback."

    /// Refusals before anything is sent.
    public static func requestProblem(_ r: VodRequest) -> String? {
        if r.version.isParts {
            if let problem = Parts.offerProblem(r.version.raw) { return problem }
            if r.direct { return Parts.modeReason }
        }
        if r.version.isRange, r.direct { return segmentModeReason }
        if r.burnInTrack != nil, r.direct { return BurnIn.modeNotice }
        if r.direct, r.audioTrack != nil { return "Original plays the file’s own audio. Choose Auto to pick an audio track." }
        if r.direct, !r.version.allowedModes.contains("direct") { return segmentModeReason }
        return nil
    }

    /// Verifies the server opened exactly the requested file/range/parts/mode/
    /// audio/captions/cap. Returns viewer text, or nil when it matches.
    public static func echoProblem(_ r: VodRequest, _ s: PlaybackSession) -> String? {
        if s.fileId != r.version.fileId { return "The server opened a different file. Reopen playback." }
        if s.mode != (r.direct ? "direct" : "adaptive") { return "The server opened a different playback mode. Reopen playback." }
        if s.burnInSubtitleTrack != r.burnInTrack || (r.burnInTrack != nil && s.raw["burnInSubtitleTrack"]?.exactInt == nil) {
            return r.burnInTrack != nil ? BurnIn.unsupported : BurnIn.displayMismatch
        }
        if let problem = BurnIn.modeProblem(track: r.burnInTrack, mode: r.burnInMode, session: s.raw) { return problem }
        if let audio = r.audioTrack, s.selectedAudio != audio { return "The server opened a different audio track. Reopen playback." }
        if r.version.isRange {
            guard s.segmentId == r.version.segmentId, s.versionKey == r.version.versionKey, s.timeline == "episode-relative",
                  s.mode == "adaptive", s.raw["startTime"]?.isExactly(0) == true,
                  let offset = s.mediaTimeOffset, offset >= 0, offset <= 0.1, s.duration > 0,
                  Read.isHex(s.progressGrant, count: 48 ... 48)
            else { return rangeRefused }
        } else if s.segmentId != nil {
            return "The server did not open this exact version. Reopen playback."
        }
        let requested: Parts.Requested?
        if r.version.isParts {
            guard let exact = Parts.Requested(r.version) else { return Parts.unsupportedClient }
            requested = exact
        } else {
            requested = nil
        }
        if let problem = Parts.echoProblem(requested, s.raw) { return problem }
        if !r.direct, s.startTime != 0 { return "The server opened playback at an unexpected point. Reopen playback." }
        if !r.direct, let cap = r.cap {
            guard let levels = s.raw.array("levels"), !levels.isEmpty else {
                return "The server opened no quality within your cap. Reopen playback."
            }
            for level in levels where (level.objectValue?.exactInt("height") ?? Int.max) > cap {
                return "The server opened a quality above your cap. Reopen playback."
            }
        }
        if !s.duration.isFinite || s.duration <= 0 { return "The server opened playback without a duration. Reopen playback." }
        if !s.url.hasPrefix("/api/playback/\(s.id)/") { return "The server opened an unexpected media address. Reopen playback." }
        return nil
    }
}
