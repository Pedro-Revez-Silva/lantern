import Foundation

/// Swift port of the shared capability contract `lantern-vod-capabilities-1`
/// (src/lib/playback-capabilities.ts, docs/playback-capabilities.md).
///
/// The server contract accepts browser MediaCapabilities/MediaSource answers,
/// Samsung AVPlay observations and `not-checked`. AVFoundation answers are not
/// a contract source, so this app reports `not-checked`, reason `no-api`, and
/// every rung `unknown`. That keeps the authorized ladder unchanged and never
/// claims checked decoder support.
public enum Capabilities {
    public static let contract = "lantern-vod-capabilities-1"

    public struct Observation: Equatable {
        public let id: String
        public let decode: String
        public let smooth: Bool?
    }

    public struct Evidence: Equatable {
        public let source: String
        public let reason: String?
        public let levels: [Observation]

        public var json: JSONValue {
            var o = JSONObject()
            o["contract"] = .string(contract)
            o["source"] = .string(source)
            if let reason { o["reason"] = .string(reason) }
            o["levels"] = .array(levels.map { level -> JSONValue in
                .object(JSONObject([("id", .string(level.id)), ("decode", .string(level.decode)),
                                    ("smooth", level.smooth.map { JSONValue.bool($0) } ?? JSONValue.null)]))
            })
            return .object(o)
        }

        /// Reads evidence as a client would send it (used to replay recorded fixtures).
        public static func read(_ value: JSONValue) -> Evidence? {
            guard let o = value.objectValue, o.string("contract") == contract, let source = o.string("source"),
                  let levels = o.array("levels") else { return nil }
            var observations: [Observation] = []
            for item in levels {
                guard let l = item.objectValue, let id = l.string("id"), let decode = l.string("decode") else { return nil }
                let smooth: Bool?
                switch l["smooth"] {
                case .bool(let b)?: smooth = b
                case .null?: smooth = nil
                default: return nil
                }
                observations.append(Observation(id: id, decode: decode, smooth: smooth))
            }
            return Evidence(source: source, reason: o.string("reason"), levels: observations)
        }
    }

    public struct Level: Equatable {
        public let id: String
        public let height: Int
    }

    public struct Removal: Equatable {
        public let id: String
        public let height: Int
        public let reason: String
    }

    public struct Decision: Equatable {
        public let source: String
        public let reason: String?
        public let state: String
        public let allowed: [String]
        public let removed: [Removal]
        public let bound: Int?
        public let unchecked: [String]

        public func json(includeUnchecked: Bool) -> JSONValue {
            var o = JSONObject()
            o["source"] = .string(source)
            o["reason"] = .optional(reason)
            o["state"] = .string(state)
            o["allowed"] = .array(allowed.map { .string($0) })
            o["removed"] = .array(removed.map { r -> JSONValue in
                .object(JSONObject([("id", .string(r.id)), ("height", .number(Double(r.height))), ("reason", .string(r.reason))]))
            })
            o["bound"] = .optional(bound)
            if includeUnchecked { o["unchecked"] = .array(unchecked.map { .string($0) }) }
            return .object(o)
        }
    }

    public enum Outcome: Equatable {
        case allowed(Decision)
        case refused([Removal])
    }

    private static func isSafePositiveInteger(_ value: JSONValue?) -> Bool {
        guard let n = value?.numberValue else { return false }
        return n > 0 && n.rounded(.towardZero) == n && n <= 9_007_199_254_740_991
    }

    private static func codecValid(_ codec: String) -> Bool {
        guard codec.hasPrefix("avc1."), codec.count == 11 else { return false }
        return codec.dropFirst(5).allSatisfy { $0.isHexDigit }
    }

    /// `isAdaptiveOffer`.
    public static func isAdaptiveOffer(_ value: JSONValue?) -> Bool {
        guard let v = value?.objectValue, v.string("contract") == contract, v.string("output") == "adaptive",
              v.string("state") == "offered", v.string("container") == "mpegts" else { return false }
        if let binding = v["binding"] {
            guard let text = binding.stringValue, Read.isToken32(text) else { return false }
        }
        guard let levels = v.array("levels"), (1 ... 8).contains(levels.count) else { return false }
        for item in levels {
            guard let l = item.objectValue, let id = l.string("id"), (1 ... 4).contains(id.count), id.allSatisfy({ $0.isASCII && $0.isNumber })
            else { return false }
            for key in ["height", "width", "videoHeight", "bitrate", "bandwidth"] where !isSafePositiveInteger(l[key]) { return false }
            guard let rate = l["frameRate"]?.numberValue, rate.isFinite, rate > 0, rate <= 60,
                  let codec = l.string("videoCodec"), codecValid(codec) else { return false }
        }
        guard let audio = v["audio"] else { return false }
        if audio.isNull { return true }
        guard let a = audio.objectValue else { return false }
        return a.string("codec") == "mp4a.40.2" && a["sampleRate"]?.isExactly(48000) == true &&
            a["channels"]?.isExactly(2) == true && a["bitrate"]?.isExactly(128_000) == true
    }

    public static func levels(_ offer: JSONObject) -> [Level] {
        (offer.array("levels") ?? []).compactMap { item in
            guard let l = item.objectValue, let id = l.string("id"), let height = l.exactInt("height") else { return nil }
            return Level(id: id, height: height)
        }
    }

    /// The only evidence this app can truthfully send: nothing was checked.
    public static func notChecked(_ offer: JSONObject) -> Evidence {
        Evidence(source: "not-checked", reason: "no-api", levels: levels(offer).map { Observation(id: $0.id, decode: "unknown", smooth: nil) })
    }

    /// `decideAuto`: deterministic intersection of the authorized ladder and the evidence.
    public static func decideAuto(_ levels: [Level], _ evidence: Evidence) -> Outcome {
        var byId: [String: Observation] = [:]
        // `new Map(...)`: a repeated id keeps its last observation.
        for observation in evidence.levels { byId[observation.id] = observation }
        var removed: [Removal] = []
        let decodable = levels.filter { level in
            if byId[level.id]?.decode != "unsupported" { return true }
            removed.append(Removal(id: level.id, height: level.height, reason: "unsupported"))
            return false
        }
        if decodable.isEmpty { return .refused(removed) }
        let smooth = decodable.filter { byId[$0.id]?.smooth != false }
        var allowed = decodable
        if !smooth.isEmpty, smooth.count < decodable.count, let ceiling = smooth.map(\.height).max() {
            allowed = decodable.filter { level in
                if level.height <= ceiling { return true }
                removed.append(Removal(id: level.id, height: level.height, reason: "not-smooth"))
                return false
            }
        }
        // JavaScript's sort is stable: equal heights keep their removal order.
        removed = removed.enumerated().sorted { a, b in
            a.element.height != b.element.height ? a.element.height < b.element.height : a.offset < b.offset
        }.map(\.element)
        let observed = evidence.levels.contains { $0.decode != "unknown" }
        return .allowed(Decision(
            source: evidence.source, reason: evidence.reason,
            state: !removed.isEmpty ? "bounded" : observed ? "unchanged" : "unknown",
            allowed: allowed.map(\.id), removed: removed, bound: removed.isEmpty ? nil : allowed.map(\.height).max(),
            unchecked: levels.filter { byId[$0.id]?.decode == "unknown" }.map(\.id)
        ))
    }

    /// Session identity a negotiated answer must keep (the shared list plus joined-episode echoes).
    static let identityKeys = [
        "id", "fileId", "mode", "url", "startTime", "duration", "selectedAudio", "burnInSubtitleTrack",
        "burnInSubtitleMode", "segmentId", "versionKey", "partsId", "sourceKind", "timeline", "parts",
    ]

    /// `negotiatedProblem`: nil when the negotiated answer matches the offer and this app's own decision.
    public static func negotiatedProblem(offered: JSONObject, evidence: Evidence, answer: JSONObject) -> String? {
        guard isAdaptiveOffer(offered["capabilities"]), let offer = offered.object("capabilities") else { return "offer" }
        for key in identityKeys where (offered[key] ?? .null) != (answer[key] ?? .null) { return key }
        guard let got = answer.object("capabilities"), got.string("contract") == contract, got.string("output") == "adaptive",
              got.string("state") == "negotiated", got["levels"] == offer["levels"], got["audio"] == offer["audio"],
              got["binding"] == offer["binding"], got["container"] == offer["container"]
        else { return "capabilities" }
        guard case let .allowed(expected) = decideAuto(levels(offer), evidence) else { return "decision" }
        guard let decision = got.object("decision"),
              JSONValue.object(decision) == expected.json(includeUnchecked: decision.has("unchecked")) else { return "decision" }
        var served: [String: JSONValue] = [:]
        for item in offered.array("levels") ?? [] {
            if let id = item.objectValue?.string("id") { served[id] = item }
        }
        guard let answered = answer.array("levels"), answered.count == expected.allowed.count else { return "levels" }
        for (i, item) in answered.enumerated() {
            guard let id = item.objectValue?.string("id"), id == expected.allowed[i], served[id] == item else { return "levels" }
        }
        return nil
    }

    /// Viewer copy for the device check of one session (Apple wording of `capabilityNotice`).
    public static func notice(_ capabilities: JSONObject?) -> String {
        guard let capabilities else { return "This Lantern server did not check device decoding for this playback." }
        let output = capabilities.string("output") ?? ""
        if output != "adaptive" {
            return "\(output == "remux" ? "Remux" : "Original") is not checked against this device: Lantern cannot state the copied video’s exact codec string, so the device decides when it opens. This is still your choice."
        }
        guard let decision = capabilities.object("decision") else { return "Device decoding was not checked for this playback." }
        switch decision.string("state") {
        case "unknown":
            return "Device decoding was not checked: this Apple app has no decoder check that this Lantern server accepts. Auto keeps its usual qualities."
        case "unchanged":
            return "This device reported support for some Auto qualities; others were not checked. Auto keeps its usual qualities."
        default:
            return "Auto stays at or below \(decision.exactInt("bound").map(String.init) ?? "a lower quality")p after the device check."
        }
    }
}
