import Foundation

/// The one Lantern server this app talks to: scheme, host and effective port only.
///
/// HTTPS is the default and keeps the system's normal certificate validation.
/// Plain HTTP is accepted only after the viewer explicitly chose an
/// unencrypted local-network connection, and only for loopback, private,
/// link-local or `.local` hosts. Paths, queries, fragments, embedded
/// credentials, backslashes and ambiguous IPv4 spellings (leading zeros,
/// octal, hex, short forms) are refused instead of being silently rewritten.
public struct ServerOrigin: Equatable, Hashable, CustomStringConvertible {
    public let scheme: String
    /// Lowercase ASCII host; IPv6 literals without brackets, in canonical form.
    public let host: String
    public let port: Int

    public var isCleartext: Bool { scheme == "http" }
    public var isIPv6: Bool { host.contains(":") }

    /// `scheme://host[:port]`, the default port omitted, as browsers serialize origins.
    public var value: String {
        let defaultPort = scheme == "https" ? 443 : 80
        let hostPart = isIPv6 ? "[\(host)]" : host
        return port == defaultPort ? "\(scheme)://\(hostPart)" : "\(scheme)://\(hostPart):\(port)"
    }

    public var description: String { value }

    public enum Problem: Error, Equatable {
        case empty, malformed, scheme, credentials, path, cleartextNotChosen, cleartextPublic, internationalized

        public var message: String {
            switch self {
            case .empty: return "Enter your Lantern server address."
            case .malformed: return "Use an address such as https://lantern.example.net."
            case .scheme: return "Use an https:// address, or an http:// address on your local network."
            case .credentials: return "Remove the user name or password from the address. Lantern pairs this device with a code instead."
            case .path: return "Use the server address only, without a path, query or fragment."
            case .cleartextNotChosen:
                return "This is an unencrypted http:// address. Turn on “Allow unencrypted local network connection” only if this server is on your own local network."
            case .cleartextPublic:
                return "Unencrypted http:// is allowed only for local network addresses (for example 192.168.x.x, 10.x.x.x or a .local name). Use https:// for other servers."
            case .internationalized:
                return "Enter an internationalized server name in its xn-- (ASCII) form."
            }
        }
    }

    public static func parse(_ input: String, allowLocalCleartext: Bool) -> Result<ServerOrigin, Problem> {
        let text = input.trimmingCharacters(in: .whitespaces)
        if text.isEmpty { return .failure(.empty) }
        for scalar in text.unicodeScalars where scalar.value <= 0x20 || scalar.value == 0x7F || scalar == "\\" {
            return .failure(.malformed)
        }
        guard let separator = text.range(of: "://") else { return .failure(.malformed) }
        let scheme = text[..<separator.lowerBound].lowercased()
        guard scheme == "https" || scheme == "http" else {
            return scheme.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "+" || $0 == "-" || $0 == "." }) && !scheme.isEmpty
                ? .failure(.scheme) : .failure(.malformed)
        }
        var rest = String(text[separator.upperBound...])
        if rest.hasSuffix("/") { rest.removeLast() }
        if rest.contains("@") { return .failure(.credentials) }
        if rest.contains("/") || rest.contains("?") || rest.contains("#") { return .failure(.path) }
        if rest.unicodeScalars.contains(where: { $0.value > 0x7E }) { return .failure(.internationalized) }

        var hostText: String
        var portText: String?
        if rest.hasPrefix("[") {
            guard let close = rest.firstIndex(of: "]") else { return .failure(.malformed) }
            hostText = String(rest[rest.index(after: rest.startIndex) ..< close])
            let after = rest[rest.index(after: close)...]
            if !after.isEmpty {
                guard after.hasPrefix(":") else { return .failure(.malformed) }
                portText = String(after.dropFirst())
            }
            guard let canonical = IPAddress.canonicalIPv6(hostText) else { return .failure(.malformed) }
            hostText = canonical
        } else {
            let parts = rest.split(separator: ":", omittingEmptySubsequences: false)
            if parts.count > 2 { return .failure(.malformed) }
            hostText = String(parts[0]).lowercased()
            if parts.count == 2 { portText = String(parts[1]) }
            guard Host.valid(hostText) else { return .failure(.malformed) }
        }
        let defaultPort = scheme == "https" ? 443 : 80
        var port = defaultPort
        if let portText {
            guard !portText.isEmpty, portText.count <= 5, portText.allSatisfy({ $0.isASCII && $0.isNumber }),
                  let value = Int(portText), (1 ... 65535).contains(value) else { return .failure(.malformed) }
            port = value
        }
        if scheme == "http" {
            if !allowLocalCleartext { return .failure(.cleartextNotChosen) }
            if !isLocalHost(hostText) { return .failure(.cleartextPublic) }
        }
        return .success(ServerOrigin(scheme: scheme, host: hostText, port: port))
    }

    /// Loopback, RFC 1918, link-local, unique-local IPv6 or mDNS `.local`.
    public static func isLocalHost(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") { return true }
        if let v4 = IPAddress.strictIPv4(host) {
            return v4[0] == 127 || v4[0] == 10 || (v4[0] == 172 && (16 ... 31).contains(v4[1])) ||
                (v4[0] == 192 && v4[1] == 168) || (v4[0] == 169 && v4[1] == 254)
        }
        if let v6 = IPAddress.ipv6Bytes(host) {
            if v6 == [UInt8](repeating: 0, count: 15) + [1] { return true }
            if v6[0] & 0xFE == 0xFC { return true } // fc00::/7
            if v6[0] == 0xFE, v6[1] & 0xC0 == 0x80 { return true } // fe80::/10
        }
        return false
    }

    /// Restores a stored origin; anything that no longer validates exactly is refused.
    public static func restore(_ value: String) -> ServerOrigin? {
        guard case let .success(origin) = parse(value, allowLocalCleartext: value.hasPrefix("http://")), origin.value == value else {
            return nil
        }
        return origin
    }

    /// True when `url` has exactly this scheme, host and effective port and no user information.
    public func owns(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil,
              components.scheme?.lowercased() == scheme,
              let rawHost = components.host?.lowercased() else { return false }
        let urlHost = rawHost.hasPrefix("[") ? String(rawHost.dropFirst().dropLast()) : rawHost
        let normalized = isIPv6 ? (IPAddress.canonicalIPv6(urlHost) ?? "") : urlHost
        let effectivePort = components.port ?? (scheme == "https" ? 443 : 80)
        return normalized == host && effectivePort == port
    }

    enum Host {
        /// A DNS name (letters, digits, hyphens; no empty or trailing label) or a strict dotted-quad.
        static func valid(_ host: String) -> Bool {
            if host.isEmpty || host.count > 253 || host.hasSuffix(".") { return false }
            let labels = host.split(separator: ".", omittingEmptySubsequences: false)
            for label in labels {
                if label.isEmpty || label.count > 63 { return false }
                if label.hasPrefix("-") || label.hasSuffix("-") { return false }
                if !label.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) { return false }
            }
            // WHATWG treats a numeric or 0x last label as an IPv4 attempt: only strict dotted-quad passes.
            let last = labels.last.map(String.init) ?? ""
            let numericLast = last.allSatisfy { $0.isNumber } || last.hasPrefix("0x")
            if numericLast { return IPAddress.strictIPv4(host) != nil }
            return true
        }
    }
}

public enum IPAddress {
    /// Exactly four decimal octets 0–255, no leading zeros, no other spelling.
    public static func strictIPv4(_ text: String) -> [Int]? {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var result: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.count <= 3, part.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
            if part.count > 1, part.hasPrefix("0") { return nil }
            guard let value = Int(part), value <= 255 else { return nil }
            result.append(value)
        }
        return result
    }

    /// 16 bytes of an IPv6 literal (no zone, no brackets), or nil.
    public static func ipv6Bytes(_ text: String) -> [UInt8]? {
        let lower = text.lowercased()
        guard !lower.isEmpty, lower.count <= 45, lower.contains(":"),
              lower.allSatisfy({ $0.isHexDigit || $0 == ":" || $0 == "." }) else { return nil }
        let halves = lower.components(separatedBy: "::")
        guard halves.count <= 2 else { return nil }
        func groups(_ part: String, allowV4Tail: Bool) -> [UInt16]? {
            if part.isEmpty { return [] }
            var out: [UInt16] = []
            let items = part.split(separator: ":", omittingEmptySubsequences: false)
            for (index, item) in items.enumerated() {
                if item.contains(".") {
                    guard allowV4Tail, index == items.count - 1, let v4 = strictIPv4(String(item)) else { return nil }
                    out.append(UInt16(v4[0] << 8 | v4[1]))
                    out.append(UInt16(v4[2] << 8 | v4[3]))
                } else {
                    guard !item.isEmpty, item.count <= 4, let value = UInt16(item, radix: 16) else { return nil }
                    out.append(value)
                }
            }
            return out
        }
        let head: [UInt16]
        let tail: [UInt16]
        if halves.count == 2 {
            guard let h = groups(halves[0], allowV4Tail: false), let t = groups(halves[1], allowV4Tail: true) else { return nil }
            guard h.count + t.count <= 7 else { return nil }
            head = h
            tail = t
        } else {
            guard let all = groups(halves[0], allowV4Tail: true), all.count == 8 else { return nil }
            head = all
            tail = []
        }
        let zeros = 8 - head.count - tail.count
        let all = head + [UInt16](repeating: 0, count: halves.count == 2 ? zeros : 0) + tail
        guard all.count == 8 else { return nil }
        var bytes: [UInt8] = []
        for group in all {
            bytes.append(UInt8(group >> 8))
            bytes.append(UInt8(group & 0xFF))
        }
        return bytes
    }

    /// RFC 5952 canonical text of an IPv6 literal, or nil.
    public static func canonicalIPv6(_ text: String) -> String? {
        guard let bytes = ipv6Bytes(text) else { return nil }
        var groups: [UInt16] = []
        for i in stride(from: 0, to: 16, by: 2) { groups.append(UInt16(bytes[i]) << 8 | UInt16(bytes[i + 1])) }
        var bestStart = -1, bestLength = 0, start = -1
        for i in 0 ... 8 {
            if i < 8, groups[i] == 0 {
                if start < 0 { start = i }
            } else if start >= 0 {
                if i - start > bestLength, i - start >= 2 { bestStart = start; bestLength = i - start }
                start = -1
            }
        }
        var out = ""
        var i = 0
        while i < 8 {
            if i == bestStart {
                out += "::"
                i += bestLength
                continue
            }
            if !out.isEmpty, !out.hasSuffix(":") { out += ":" }
            out += String(groups[i], radix: 16)
            i += 1
        }
        return out
    }
}

/// Byte-exact ports of the encoders the server uses to build URLs.
public enum URIEncoding {
    private static let hex = Array("0123456789ABCDEF")

    /// JavaScript `encodeURIComponent`.
    public static func component(_ value: String) -> String {
        var out = ""
        for byte in value.utf8 {
            let c = Character(Unicode.Scalar(byte))
            if byte < 0x80, c.isLetter || c.isNumber || "-_.!~*'()".contains(c) {
                out.append(c)
            } else {
                out.append("%")
                out.append(hex[Int(byte >> 4)])
                out.append(hex[Int(byte & 15)])
            }
        }
        return out
    }

    /// WHATWG `application/x-www-form-urlencoded` serializer (`URLSearchParams`).
    public static func form(_ value: String) -> String {
        var out = ""
        for byte in value.utf8 {
            let c = Character(Unicode.Scalar(byte))
            if byte == 0x20 {
                out.append("+")
            } else if byte < 0x80, c.isLetter || c.isNumber || "*-._".contains(c) {
                out.append(c)
            } else {
                out.append("%")
                out.append(hex[Int(byte >> 4)])
                out.append(hex[Int(byte & 15)])
            }
        }
        return out
    }
}

/// Admission of one credentialed request target: the configured origin's `/api/` paths only.
public enum APIPath {
    public enum Refusal: Error, Equatable { case outside }

    /// Characters allowed in a request target this app builds itself.
    private static let allowed: Set<Character> = Set(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~%/?&=+,;:!$'()*"
    )

    /// Checks a path (with optional query) relative to `/api/` or starting with `/api/`.
    /// Refuses absolute URLs, scheme-relative forms, user information, backslashes,
    /// dot segments, encoded dots/slashes/backslashes, empty segments and fragments.
    public static func admit(_ path: String) throws -> String {
        let absolute: String
        if path.hasPrefix("/") {
            guard path.hasPrefix("/api/") else { throw Refusal.outside }
            absolute = path
        } else {
            absolute = "/api/" + path
        }
        guard absolute.count <= 4096, absolute.allSatisfy({ allowed.contains($0) }) else { throw Refusal.outside }
        let pathPart = absolute.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0]
        let lowered = pathPart.lowercased()
        if lowered.contains("%2e") || lowered.contains("%2f") || lowered.contains("%5c") || lowered.contains("%00") {
            throw Refusal.outside
        }
        let segments = pathPart.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
        for (index, segment) in segments.enumerated() {
            if segment == "." || segment == ".." { throw Refusal.outside }
            if segment.isEmpty, index != segments.count - 1 { throw Refusal.outside }
        }
        // Percent signs must start a valid escape.
        let scalars = Array(absolute.utf8)
        var i = 0
        while i < scalars.count {
            if scalars[i] == UInt8(ascii: "%") {
                guard i + 2 < scalars.count, Character(Unicode.Scalar(scalars[i + 1])).isHexDigit,
                      Character(Unicode.Scalar(scalars[i + 2])).isHexDigit else { throw Refusal.outside }
                i += 3
            } else {
                i += 1
            }
        }
        return absolute
    }

    /// The absolute URL for an admitted path on `origin`, re-checked after URL parsing.
    public static func url(_ path: String, on origin: ServerOrigin) throws -> URL {
        let absolute = try admit(path)
        guard let url = URL(string: origin.value + absolute), origin.owns(url),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.percentEncodedPath.hasPrefix("/api/"), components.fragment == nil else {
            throw Refusal.outside
        }
        return url
    }

    /// The `/api/...` path and query of an absolute URL that `origin` owns, or nil.
    public static func relative(_ url: URL, on origin: ServerOrigin) -> String? {
        guard origin.owns(url), let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.fragment == nil else { return nil }
        let path = components.percentEncodedPath
        let query = components.percentEncodedQuery.map { "?" + $0 } ?? ""
        guard let admitted = try? admit(path + query) else { return nil }
        return admitted
    }
}
