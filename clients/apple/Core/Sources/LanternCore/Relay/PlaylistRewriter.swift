import Foundation

/// What a playlist reference points at: another playlist the relay must rewrite,
/// or opaque media (segments, init maps, keys, parts) passed through unchanged.
public enum RelayKind: Equatable, Sendable {
    case playlist
    case media
}

public enum RelayRefusal: Error, Equatable {
    /// A URI outside this attempt's admitted origin/paths, or an unresolvable form.
    case outside
    /// A playlist feature this relay does not rewrite (variables, steering servers, session data,
    /// sample/FairPlay encryption): refused honestly rather than half-rewritten.
    case unsupported(String)
    /// Not a playlist, too large or malformed.
    case malformed
    /// Too many mapped resources for one attempt.
    case capacity
}

/// RFC 3986 §5.2 reference resolution restricted to what Lantern serves:
/// absolute-path and relative-path references, and absolute `http(s)` URLs on the
/// exact origin. Scheme-relative, fragment, userinfo and other-origin references are refused.
public enum RelayResolve {
    public static func resolve(_ reference: String, base: String, origin: ServerOrigin) -> String? {
        let ref = reference.trimmingCharacters(in: .whitespaces)
        guard !ref.isEmpty, !ref.contains("#"), !ref.contains("\\"),
              !ref.unicodeScalars.contains(where: { $0.value <= 0x20 || $0.value >= 0x7F }) else { return nil }
        let target: String
        if ref.hasPrefix("//") {
            return nil
        } else if let colon = ref.firstIndex(of: ":"), ref[..<colon].allSatisfy({ $0.isLetter || $0.isNumber || $0 == "+" || $0 == "-" || $0 == "." }),
                  !ref[..<colon].contains("/"), !ref[..<colon].contains("?")
        {
            // An absolute URI: only the exact configured origin is accepted.
            guard let url = URL(string: ref), origin.owns(url),
                  let components = URLComponents(url: url, resolvingAgainstBaseURL: false), components.fragment == nil
            else { return nil }
            target = components.percentEncodedPath + (components.percentEncodedQuery.map { "?" + $0 } ?? "")
        } else if ref.hasPrefix("/") {
            target = ref
        } else {
            let basePath = base.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0]
            let directory = basePath.lastIndex(of: "/").map { String(basePath[...$0]) } ?? "/"
            if ref.hasPrefix("?") {
                target = String(basePath) + ref
            } else {
                target = directory + ref
            }
        }
        let parts = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let path = removeDotSegments(String(parts[0]))
        let query = parts.count > 1 ? "?" + parts[1] : ""
        return try? APIPath.admit(path + query)
    }

    /// RFC 3986 §5.2.4.
    public static func removeDotSegments(_ path: String) -> String {
        var input = path
        var output: [String] = []
        while !input.isEmpty {
            if input.hasPrefix("../") { input.removeFirst(3) }
            else if input.hasPrefix("./") { input.removeFirst(2) }
            else if input.hasPrefix("/./") { input = "/" + input.dropFirst(3) }
            else if input == "/." { input = "/" }
            else if input.hasPrefix("/../") {
                input = "/" + input.dropFirst(4)
                if !output.isEmpty { output.removeLast() }
            } else if input == "/.." {
                input = "/"
                if !output.isEmpty { output.removeLast() }
            } else if input == "." || input == ".." {
                input = ""
            } else {
                let start = input.hasPrefix("/") ? input.index(after: input.startIndex) : input.startIndex
                let end = input[start...].firstIndex(of: "/") ?? input.endIndex
                output.append(String(input[..<end]))
                input = String(input[end...])
            }
        }
        return output.joined()
    }
}

/// Rewrites every URI-bearing field AVPlayer can follow in an HLS playlist to a
/// relay handle, after resolving it against the playlist's own upstream path and
/// admitting it through `admit`. Anything the relay cannot rewrite is refused.
public enum PlaylistRewriter {
    public static let maxBytes = 4 * 1024 * 1024

    /// Tags whose `URI` names another playlist.
    static let playlistURITags: Set<String> = ["EXT-X-MEDIA", "EXT-X-I-FRAME-STREAM-INF", "EXT-X-RENDITION-REPORT"]
    /// Tags whose `URI` names media bytes.
    static let mediaURITags: Set<String> = ["EXT-X-MAP", "EXT-X-KEY", "EXT-X-SESSION-KEY", "EXT-X-PART", "EXT-X-PRELOAD-HINT"]
    /// Tags with URI-bearing data this relay does not proxy.
    static let refusedTags: [String: String] = [
        "EXT-X-DEFINE": "playlist variables",
        "EXT-X-CONTENT-STEERING": "content steering",
        "EXT-X-SESSION-DATA": "session data",
    ]

    public static func isPlaylist(_ data: Data) -> Bool {
        var bytes = data.prefix(16)
        if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { bytes = bytes.dropFirst(3) }
        return bytes.starts(with: Array("#EXTM3U".utf8))
    }

    /// `register(upstreamPath, kind)` returns the local URL string for that resource.
    public static func rewrite(_ data: Data, base: String, origin: ServerOrigin,
                               register: (_ upstream: String, _ kind: RelayKind) throws -> String) throws -> Data
    {
        guard data.count <= maxBytes, isPlaylist(data), var text = String(data: data, encoding: .utf8) else {
            throw RelayRefusal.malformed
        }
        if text.hasPrefix("\u{FEFF}") { text.removeFirst() }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map { line -> Substring in
            line.hasSuffix("\r") ? line.dropLast() : line
        }
        var out: [String] = []
        out.reserveCapacity(lines.count)
        var nextIsVariant = false
        for raw in lines {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty {
                out.append("")
                continue
            }
            if line.hasPrefix("#") {
                guard line.hasPrefix("#EXT") else {
                    out.append(line) // A comment carries nothing AVPlayer follows.
                    continue
                }
                let name = String(line.dropFirst().prefix { $0 != ":" })
                if let what = refusedTags[name] { throw RelayRefusal.unsupported(what) }
                if name == "EXT-X-STREAM-INF" { nextIsVariant = true }
                guard let colon = line.firstIndex(of: ":") else {
                    out.append(line)
                    continue
                }
                let value = String(line[line.index(after: colon)...])
                guard var attributes = AttributeList.parse(value) else {
                    if value.contains("URI=") { throw RelayRefusal.malformed }
                    out.append(line)
                    continue
                }
                if attributes.contains(where: { $0.key.hasSuffix("-URI") }) {
                    throw RelayRefusal.unsupported("a URI attribute this app does not relay")
                }
                if name == "EXT-X-KEY" || name == "EXT-X-SESSION-KEY" {
                    let method = attributes.first { $0.key == "METHOD" }?.value ?? ""
                    let format = attributes.first { $0.key == "KEYFORMAT" }?.value
                    if method != "NONE", method != "AES-128" { throw RelayRefusal.unsupported("this encryption method") }
                    if let format, format != "\"identity\"" { throw RelayRefusal.unsupported("this key format") }
                }
                guard let index = attributes.firstIndex(where: { $0.key == "URI" }) else {
                    out.append(line)
                    continue
                }
                let quoted = attributes[index].value
                guard quoted.count >= 2, quoted.hasPrefix("\""), quoted.hasSuffix("\"") else { throw RelayRefusal.malformed }
                let uri = String(quoted.dropFirst().dropLast())
                if uri.contains("{$") { throw RelayRefusal.unsupported("playlist variables") }
                guard let upstream = RelayResolve.resolve(uri, base: base, origin: origin) else { throw RelayRefusal.outside }
                let kind: RelayKind = playlistURITags.contains(name) ? .playlist : .media
                let local = try register(upstream, kind)
                attributes[index].value = "\"\(local)\""
                out.append("#\(name):" + AttributeList.serialize(attributes))
                continue
            }
            if line.contains("{$") { throw RelayRefusal.unsupported("playlist variables") }
            guard let upstream = RelayResolve.resolve(line, base: base, origin: origin) else { throw RelayRefusal.outside }
            out.append(try register(upstream, nextIsVariant ? .playlist : .media))
            nextIsVariant = false
        }
        return Data(out.joined(separator: "\n").utf8)
    }
}

/// HLS attribute-list (RFC 8216 §4.2) with quoted-string values kept verbatim.
enum AttributeList {
    struct Attribute: Equatable {
        var key: String
        var value: String
    }

    static func parse(_ text: String) -> [Attribute]? {
        var result: [Attribute] = []
        var i = text.startIndex
        while i < text.endIndex {
            guard let equals = text[i...].firstIndex(of: "=") else { return nil }
            let key = String(text[i ..< equals])
            guard !key.isEmpty, key.allSatisfy({ ($0.isUppercase && $0.isASCII) || $0.isNumber || $0 == "-" }) else { return nil }
            var j = text.index(after: equals)
            if j < text.endIndex, text[j] == "\"" {
                guard let close = text[text.index(after: j)...].firstIndex(of: "\"") else { return nil }
                j = text.index(after: close)
            } else {
                j = text[j...].firstIndex(of: ",") ?? text.endIndex
            }
            result.append(Attribute(key: key, value: String(text[text.index(after: equals) ..< j])))
            if j < text.endIndex {
                guard text[j] == "," else { return nil }
                i = text.index(after: j)
            } else {
                i = j
            }
        }
        return result
    }

    static func serialize(_ attributes: [Attribute]) -> String {
        attributes.map { "\($0.key)=\($0.value)" }.joined(separator: ",")
    }
}
