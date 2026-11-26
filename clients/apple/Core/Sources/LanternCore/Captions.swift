import Foundation

/// Minimal WebVTT cue reader for Lantern's own caption routes (sidecars,
/// embedded text tracks, session-clipped range captions). Cue settings and
/// markup are ignored; text is shown as plain lines on the item's own clock.
public enum Vtt {
    public struct Cue: Equatable {
        public let start: Double
        public let end: Double
        public let text: String
    }

    public static func parse(_ text: String, maxCues: Int = 20000) -> [Cue] {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
        var cues: [Cue] = []
        var i = 0
        while i < lines.count, cues.count < maxCues {
            guard let times = timing(lines[i]) else {
                i += 1
                continue
            }
            let (start, end) = times
            i += 1
            var body: [String] = []
            while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).isEmpty {
                body.append(unescape(stripTags(lines[i])))
                i += 1
            }
            if end > start, !body.isEmpty { cues.append(Cue(start: start, end: end, text: body.joined(separator: "\n"))) }
        }
        return cues.enumerated().sorted { a, b in
            a.element.start != b.element.start ? a.element.start < b.element.start : a.offset < b.offset
        }.map(\.element)
    }

    public static func active(_ cues: [Cue], at position: Double) -> String {
        cues.filter { position >= $0.start && position < $0.end }.map(\.text).joined(separator: "\n")
    }

    static func timing(_ line: String) -> (Double, Double)? {
        let parts = line.trimmingCharacters(in: .whitespaces).components(separatedBy: "-->")
        guard parts.count == 2 else { return nil }
        let left = parts[0].trimmingCharacters(in: .whitespaces)
        let right = parts[1].trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init) ?? ""
        guard let a = time(left), let b = time(right) else { return nil }
        return (a, b)
    }

    static func time(_ value: String) -> Double? {
        let parts = value.replacingOccurrences(of: ",", with: ".").split(separator: ":", omittingEmptySubsequences: false)
        guard (2 ... 3).contains(parts.count), let seconds = Double(parts[parts.count - 1]), seconds >= 0, seconds < 60,
              parts[parts.count - 1].contains(".") else { return nil }
        guard let minutes = Int(parts[parts.count - 2]), (0 ..< 60).contains(minutes) || parts.count == 2 else { return nil }
        let hours = parts.count == 3 ? Int(parts[0]) : 0
        guard let hours, hours >= 0 else { return nil }
        return Double(hours * 3600 + minutes * 60) + seconds
    }

    static func stripTags(_ line: String) -> String {
        var out = ""
        var inTag = false
        for c in line {
            if c == "<" { inTag = true; continue }
            if c == ">", inTag { inTag = false; continue }
            if !inTag { out.append(c) }
        }
        return out
    }

    static func unescape(_ s: String) -> String {
        s.replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&nbsp;", with: " ").replacingOccurrences(of: "&amp;", with: "&")
    }
}

/// Language tag normalization used to match the saved subtitle preference (`trackLanguage`).
public enum Languages {
    static let aliases = [
        "eng": "en", "por": "pt", "spa": "es", "fra": "fr", "fre": "fr", "deu": "de", "ger": "de",
        "ita": "it", "jpn": "ja", "kor": "ko", "zho": "zh", "chi": "zh", "rus": "ru",
    ]

    public static func normalize(_ value: String?) -> String {
        guard let value else { return "und" }
        let tag = value.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "_", with: "-").lowercased()
        let parts = tag.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
        guard let first = parts.first, (2 ... 3).contains(first.count), first.allSatisfy({ $0.isASCII && $0.isLetter }),
              parts.dropFirst().allSatisfy({ (2 ... 8).contains($0.count) && $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) } }),
              tag != "off", tag != "und" else { return "und" }
        return ([aliases[first] ?? first] + parts.dropFirst()).joined(separator: "-")
    }

    /// Exact tag equality after normalization: generic `pt` never matches `pt-PT` or `pt-BR`.
    public static func matches(_ track: String?, _ preference: String?) -> Bool {
        let a = normalize(track), b = normalize(preference)
        return a != "und" && b != "off" && b != "original" && a == b
    }
}
