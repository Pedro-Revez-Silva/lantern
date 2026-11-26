import Foundation

/// Bounded HTTP/1.1 request-head reader for the loopback relay. Only `GET` and
/// `HEAD` without a body, one `Host`, at most one single `bytes=` range and a
/// handle-shaped target are accepted; everything else is refused.
public struct RelayRequest: Equatable {
    public let method: String
    public let capability: String
    public let handle: String
    public let host: String
    public let range: String?

    public static let maxHead = 16 * 1024

    public enum Problem: Error, Equatable {
        case incomplete, tooLarge, malformed, method, target
    }

    /// Index just past `\r\n\r\n`, or nil while incomplete.
    public static func headEnd(_ bytes: [UInt8]) -> Int? {
        guard bytes.count >= 4 else { return nil }
        for i in 0 ... bytes.count - 4 where bytes[i] == 13 && bytes[i + 1] == 10 && bytes[i + 2] == 13 && bytes[i + 3] == 10 {
            return i + 4
        }
        return nil
    }

    public static func parse(_ bytes: [UInt8]) throws -> RelayRequest {
        guard let end = headEnd(bytes) else { throw bytes.count > maxHead ? Problem.tooLarge : Problem.incomplete }
        guard end <= maxHead else { throw Problem.tooLarge }
        guard end == bytes.count else { throw Problem.malformed } // No body and no pipelining.
        guard let head = String(bytes: bytes[0 ..< end - 4], encoding: .ascii) else { throw Problem.malformed }
        let lines = head.components(separatedBy: "\r\n")
        let requestLine = lines[0].split(separator: " ", omittingEmptySubsequences: false)
        guard requestLine.count == 3, requestLine[2] == "HTTP/1.1" || requestLine[2] == "HTTP/1.0" else { throw Problem.malformed }
        let method = String(requestLine[0])
        guard method == "GET" || method == "HEAD" else { throw Problem.method }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":"), colon != line.startIndex else { throw Problem.malformed }
            let name = line[..<colon].lowercased()
            guard name.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }),
                  line.first != " ", line.first != "\t" else { throw Problem.malformed }
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            guard value.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value < 0x7F }) else { throw Problem.malformed }
            if ["host", "range", "content-length", "transfer-encoding"].contains(name), headers[name] != nil { throw Problem.malformed }
            headers[name] = value
        }
        if headers["transfer-encoding"] != nil { throw Problem.malformed }
        if let length = headers["content-length"], length != "0" { throw Problem.malformed }
        guard let host = headers["host"] else { throw Problem.malformed }
        var range: String?
        if let value = headers["range"] {
            guard validRange(value) else { throw Problem.malformed }
            range = value
        }
        let target = String(requestLine[1])
        let parts = target.split(separator: "/", omittingEmptySubsequences: false)
        // `/c/<capability>/h/<handle>[.<ext>]`
        guard parts.count == 5, parts[0].isEmpty, parts[1] == "c", parts[3] == "h" else { throw Problem.target }
        let capability = String(parts[2])
        let handle = String(parts[4].split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)[0])
        guard Read.isToken32(capability), Read.isToken32(handle) else { throw Problem.target }
        if parts[4].contains(".") {
            let ext = parts[4].split(separator: ".", maxSplits: 1)[1]
            guard (1 ... 5).contains(ext.count), ext.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber) }) else { throw Problem.target }
        }
        return RelayRequest(method: method, capability: capability, handle: handle, host: host, range: range)
    }

    /// One `bytes=` range: `a-`, `a-b` (b ≥ a) or `-n`, decimal, at most 18 digits each.
    public static func validRange(_ value: String) -> Bool {
        guard value.hasPrefix("bytes=") else { return false }
        let spec = value.dropFirst(6)
        let pieces = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard pieces.count == 2 else { return false }
        func digits(_ s: Substring) -> Bool { !s.isEmpty && s.count <= 18 && s.allSatisfy { $0.isASCII && $0.isNumber } }
        let first = pieces[0], last = pieces[1]
        if first.isEmpty { return digits(last) && Int64(last)! > 0 }
        guard digits(first) else { return false }
        if last.isEmpty { return true }
        guard digits(last), let a = Int64(first), let b = Int64(last) else { return false }
        return b >= a
    }
}

/// Response heads the relay writes. Only a fixed set of upstream headers is copied.
public enum RelayResponse {
    public static let copiedHeaders = ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]

    public static func head(status: Int, headers: [(String, String)]) -> Data {
        var text = "HTTP/1.1 \(status) \(reason(status))\r\n"
        for (name, value) in headers where !value.contains("\r") && !value.contains("\n") {
            text += "\(name): \(value)\r\n"
        }
        text += "Cache-Control: no-store\r\nConnection: close\r\n\r\n"
        return Data(text.utf8)
    }

    public static func empty(status: Int) -> Data {
        head(status: status, headers: [("Content-Length", "0")])
    }

    static func reason(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 206: return "Partial Content"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 416: return "Range Not Satisfiable"
        case 421: return "Misdirected Request"
        case 431: return "Request Header Fields Too Large"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        default: return "Status"
        }
    }
}

/// The per-attempt mapping from opaque relay handles to admitted upstream resources.
/// Handles are random 128-bit values; the table never accepts an upstream path a
/// caller did not admit, and refuses to grow past `capacity`.
public struct RelayTable {
    public struct Entry: Equatable {
        public let upstream: String
        public let kind: RelayKind
        public let ext: String
    }

    public let capacity: Int
    public let prefixes: [String]
    private(set) var entries: [String: Entry] = [:]
    private var byUpstream: [String: String] = [:]
    private let random: () -> String

    public init(prefixes: [String], capacity: Int = 50_000, random: @escaping () -> String = RelayTable.randomToken) {
        self.prefixes = prefixes
        self.capacity = capacity
        self.random = random
    }

    public var count: Int { entries.count }

    public static func randomToken() -> String {
        var generator = SystemRandomNumberGenerator()
        return (0 ..< 16).map { _ in String(format: "%02x", UInt8.random(in: 0 ... 255, using: &generator)) }.joined()
    }

    /// True when an admitted `/api/...` path lies under one of this attempt's prefixes.
    public func contains(_ upstream: String) -> Bool {
        let path = upstream.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0]
        return prefixes.contains { prefix in path == prefix || (prefix.hasSuffix("/") ? path.hasPrefix(prefix) : path.hasPrefix(prefix + "/")) }
    }

    /// The handle for `upstream`, registering it once. Throws when outside or full.
    public mutating func handle(for upstream: String, kind: RelayKind) throws -> (handle: String, entry: Entry) {
        guard (try? APIPath.admit(upstream)) == upstream, contains(upstream) else { throw RelayRefusal.outside }
        if let existing = byUpstream[upstream], let entry = entries[existing] {
            guard entry.kind == kind else { throw RelayRefusal.unsupported("a resource used both as a playlist and as media") }
            return (existing, entry)
        }
        guard entries.count < capacity else { throw RelayRefusal.capacity }
        var token = random()
        while entries[token] != nil { token = random() }
        let entry = Entry(upstream: upstream, kind: kind, ext: Self.extensionOf(upstream, kind: kind))
        entries[token] = entry
        byUpstream[upstream] = token
        return (token, entry)
    }

    public func entry(_ handle: String) -> Entry? { entries[handle] }

    public mutating func removeAll() {
        entries.removeAll()
        byUpstream.removeAll()
    }

    static func extensionOf(_ upstream: String, kind: RelayKind) -> String {
        if kind == .playlist { return "m3u8" }
        let path = upstream.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0]
        let last = path.split(separator: "/").last ?? ""
        guard let dot = last.lastIndex(of: ".") else { return "" }
        let ext = last[last.index(after: dot)...].lowercased()
        return ["ts", "m4s", "mp4", "m4a", "aac", "key", "vtt"].contains(ext) ? ext : ""
    }
}
