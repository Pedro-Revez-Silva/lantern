import Foundation

public enum ArtworkRole: String, CaseIterable, Equatable, Sendable {
    case poster
    case backdrop
    case cast
    case still

    public static let episodeStill = ArtworkRole.still
}

public enum ArtworkRequest: Equatable, Sendable {
    case publicImage(URL)
    case privateImage(URL)

    public var url: URL {
        switch self {
        case let .publicImage(url), let .privateImage(url): return url
        }
    }

    public var isPrivate: Bool {
        if case .privateImage = self { return true }
        return false
    }
}

public enum ArtworkPolicy {
    public static let maxBytes = 5_242_880
    public static let tmdbBuckets = [185, 342, 500, 780, 1280]
    public static let publicHeaders = ["Accept": "image/*"]

    public static func resolve(raw: String, role: ArtworkRole, widthPixels: Int, origin: ServerOrigin) -> ArtworkRequest? {
        if let parsed = privatePath(raw) {
            guard (role == .poster && parsed.slot == "poster") || (role == .backdrop && parsed.slot == "backdrop") else { return nil }
            guard let url = privateURL(raw, on: origin) else { return nil }
            return .privateImage(url)
        }
        if let url = tmdbURL(raw, widthPixels: widthPixels) { return .publicImage(url) }
        if let url = publicOwnURL(raw, origin: origin) { return .publicImage(url) }
        return nil
    }

    public static func isPrivatePath(_ raw: String) -> Bool {
        privatePath(raw) != nil
    }

    public static func validProfileIdentifier(_ profileId: String?) -> Bool {
        guard let profileId else { return false }
        let bytes = Array(profileId.utf8)
        return (1 ... 200).contains(bytes.count) && bytes.allSatisfy { $0 >= 0x21 && $0 <= 0x7E }
    }

    public static func validDeviceToken(_ token: String?) -> Bool {
        guard let token else { return false }
        return AppleRelease.isLowercaseHex(token, count: 64)
    }

    public static func headers(for request: ArtworkRequest, profileId: String?, deviceToken: String?) -> [String: String]? {
        switch request {
        case .publicImage:
            return publicHeaders
        case .privateImage:
            guard validProfileIdentifier(profileId), validDeviceToken(deviceToken),
                  let profileId, let deviceToken else { return nil }
            return [
                "Accept": "image/*",
                "Authorization": "LanternDevice \(deviceToken)",
                "Cache-Control": "no-store",
                "X-Lantern-Profile": profileId,
                "X-Lantern-Request": "1",
            ]
        }
    }

    public static func authorize(_ request: ArtworkRequest, deviceToken: String?, profileId: String?, selectedProfileId: String?) -> Bool {
        switch request {
        case .publicImage:
            return true
        case .privateImage:
            guard validDeviceToken(deviceToken), validProfileIdentifier(profileId),
                  let profileId, profileId == selectedProfileId else { return false }
            return true
        }
    }

    private struct PrivatePath {
        let identifier: String
        let slot: String
        let hash: String
    }

    private static func privatePath(_ raw: String) -> PrivatePath? {
        let bytes = Array(raw.utf8)
        guard bytes.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }) else { return nil }
        let prefix = Array("/api/artwork/".utf8)
        guard bytes.count > prefix.count, Array(bytes.prefix(prefix.count)) == prefix else { return nil }
        let rest = bytes.dropFirst(prefix.count)
        let parts = rest.split(separator: 0x2F, omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let idBytes = Array(parts[0]), slotBytes = Array(parts[1]), hashBytes = Array(parts[2])
        guard (1 ... 100).contains(idBytes.count),
              idBytes.allSatisfy({ isIdentifierByte($0) }) else { return nil }
        guard slotBytes == Array("poster".utf8) || slotBytes == Array("backdrop".utf8) else { return nil }
        guard hashBytes.count == 32, hashBytes.allSatisfy({ isLowerHexByte($0) }) else { return nil }
        let identifier = String(decoding: idBytes, as: UTF8.self)
        guard identifier != ".", identifier != ".." else { return nil }
        return PrivatePath(identifier: identifier, slot: String(decoding: slotBytes, as: UTF8.self),
                           hash: String(decoding: hashBytes, as: UTF8.self))
    }

    private static func isIdentifierByte(_ byte: UInt8) -> Bool {
        byte >= 0x30 && byte <= 0x39 || byte >= 0x41 && byte <= 0x5A || byte >= 0x61 && byte <= 0x7A
            || byte == 0x2E || byte == 0x5F || byte == 0x3A || byte == 0x2D
    }

    private static func isLowerHexByte(_ byte: UInt8) -> Bool {
        byte >= 0x30 && byte <= 0x39 || byte >= 0x61 && byte <= 0x66
    }

    private static func privateURL(_ raw: String, on origin: ServerOrigin) -> URL? {
        guard let url = try? APIPath.url(raw, on: origin), origin.owns(url),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.percentEncodedPath == raw, components.percentEncodedQuery == nil, components.fragment == nil,
              components.user == nil, components.password == nil,
              url.absoluteString == origin.value + raw else { return nil }
        return url
    }

    private static func publicOwnURL(_ raw: String, origin: ServerOrigin) -> URL? {
        let relative: String
        if raw.hasPrefix("/") {
            relative = raw
        } else if raw.hasPrefix(origin.value + "/") {
            relative = String(raw.dropFirst(origin.value.count))
        } else {
            return nil
        }
        guard relative.hasPrefix("/"), !relative.hasPrefix("//") else { return nil }
        guard relative.utf8.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }) else { return nil }
        guard !relative.contains("\\"), !relative.contains("#") else { return nil }
        let parts = relative.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let rawPath = String(parts[0])
        let rawQuery = parts.count == 2 ? String(parts[1]) : nil
        let loweredPath = rawPath.lowercased()
        guard loweredPath != "/api", !loweredPath.hasPrefix("/api/") else { return nil }
        guard let decodedPath = rawPath.removingPercentEncoding else { return nil }
        let loweredDecoded = decodedPath.lowercased()
        guard loweredDecoded != "/api", !loweredDecoded.hasPrefix("/api/") else { return nil }
        guard (try? APIPath.admit("/api/x" + relative)) != nil else { return nil }
        guard let url = URL(string: origin.value + relative), origin.owns(url),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil, components.fragment == nil,
              components.percentEncodedPath == rawPath, components.percentEncodedQuery == rawQuery,
              url.absoluteString == origin.value + relative else { return nil }
        return url
    }

    private static func tmdbURL(_ raw: String, widthPixels: Int) -> URL? {
        guard raw.hasPrefix("https://image.tmdb.org/") || raw.hasPrefix("https://image.tmdb.org:443/") else { return nil }
        guard raw.utf8.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }), !raw.contains("\\"), !raw.contains("#") else { return nil }
        guard let components = URLComponents(string: raw), components.scheme == "https", components.host == "image.tmdb.org",
              components.port == nil || components.port == 443, components.user == nil, components.password == nil,
              components.fragment == nil else { return nil }
        let path = components.percentEncodedPath
        let segments = path.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.count == 5, segments[0].isEmpty, segments[1] == "t", segments[2] == "p" else { return nil }
        let size = String(segments[3])
        let filename = String(segments[4])
        guard isKnownTmdbSize(size), isSafeFilename(filename), path == "/t/p/\(size)/\(filename)" else { return nil }
        let bucket = tmdbBuckets.first { $0 >= max(0, widthPixels) } ?? tmdbBuckets[tmdbBuckets.count - 1]
        var rewritten = components
        rewritten.percentEncodedPath = "/t/p/w\(bucket)/\(filename)"
        guard let url = rewritten.url else { return nil }
        guard let check = URLComponents(url: url, resolvingAgainstBaseURL: false), check.scheme == "https",
              check.host == "image.tmdb.org", check.port == nil || check.port == 443, check.user == nil,
              check.password == nil, check.fragment == nil else { return nil }
        return url
    }

    private static func isKnownTmdbSize(_ size: String) -> Bool {
        if size == "original" { return true }
        let bytes = Array(size.utf8)
        guard bytes.count >= 3, bytes.count <= 5, bytes[0] == 0x77 else { return false }
        return bytes.dropFirst().allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
    }

    private static func isSafeFilename(_ name: String) -> Bool {
        let bytes = Array(name.utf8)
        guard (1 ... 200).contains(bytes.count), name != ".", name != ".." else { return false }
        return bytes.allSatisfy { byte in
            byte >= 0x30 && byte <= 0x39 || byte >= 0x41 && byte <= 0x5A || byte >= 0x61 && byte <= 0x7A
                || byte == 0x2E || byte == 0x5F || byte == 0x2D
        }
    }
}

public struct PosterPalette: Equatable, Sendable {
    public struct RGB: Equatable, Sendable {
        public let red: UInt8
        public let green: UInt8
        public let blue: UInt8

        public init(red: UInt8, green: UInt8, blue: UInt8) {
            self.red = red
            self.green = green
            self.blue = blue
        }

        public var hex: UInt32 {
            0xFF000000 | UInt32(red) << 16 | UInt32(green) << 8 | UInt32(blue)
        }
    }

    public let glow: RGB
    public let middle: RGB
    public let shadow: RGB
    public let label: RGB

    public init(titleId: String) {
        self = Self.palette(for: titleId)
    }

    public init(glow: RGB, middle: RGB, shadow: RGB, label: RGB) {
        self.glow = glow
        self.middle = middle
        self.shadow = shadow
        self.label = label
    }

    public static func hue(for titleId: String) -> Int {
        var hue = 17
        for scalar in titleId.unicodeScalars {
            let first: Int
            if scalar.value <= 0xFFFF {
                first = Int(scalar.value)
            } else {
                first = 0xD800 + Int((scalar.value - 0x10000) >> 10)
            }
            hue = (hue * 31 + first) % 360
        }
        return hue
    }

    public static func hsl(hue: Int, saturation: Int, lightness: Int) -> RGB {
        let h = ((hue % 360) + 360) % 360
        let s = Double(saturation) / 100.0
        let l = Double(lightness) / 100.0
        let chroma = (1 - abs(2 * l - 1)) * s
        let x = chroma * (1 - abs((Double(h) / 60.0).truncatingRemainder(dividingBy: 2) - 1))
        let components: (Double, Double, Double)
        switch h / 60 {
        case 0: components = (chroma, x, 0.0)
        case 1: components = (x, chroma, 0.0)
        case 2: components = (0.0, chroma, x)
        case 3: components = (0.0, x, chroma)
        case 4: components = (x, 0.0, chroma)
        default: components = (chroma, 0.0, x)
        }
        let m = l - chroma / 2
        func channel(_ value: Double) -> UInt8 {
            let scaled = (value + m) * 255
            let rounded = Int((scaled + 0.5).rounded(.down))
            return UInt8(max(0, min(255, rounded)))
        }
        return RGB(red: channel(components.0), green: channel(components.1), blue: channel(components.2))
    }

    public static func palette(for titleId: String) -> PosterPalette {
        let value = hue(for: titleId)
        return PosterPalette(glow: hsl(hue: value, saturation: 32, lightness: 27),
                             middle: hsl(hue: value, saturation: 20, lightness: 18),
                             shadow: hsl(hue: value + 40, saturation: 16, lightness: 11),
                             label: hsl(hue: value, saturation: 35, lightness: 80))
    }
}
