import Foundation

public enum AppleDistributionKind: String, CaseIterable, Equatable, Sendable {
    case adhoc
    case enterprise
    case sideload

    public var allowsOTA: Bool { self != .sideload }
}

public struct OSVersionTuple: Equatable, Comparable, Sendable, CustomStringConvertible {
    public let major: Int
    public let minor: Int
    public let patch: Int

    public init(major: Int, minor: Int, patch: Int = 0) {
        self.major = major
        self.minor = minor
        self.patch = patch
    }

    public static func parse(_ text: String) -> OSVersionTuple? {
        let bytes = Array(text.utf8)
        guard !bytes.isEmpty, bytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 || $0 == 0x2E }) else { return nil }
        let parts = bytes.split(separator: 0x2E, omittingEmptySubsequences: false)
        guard parts.count == 2 || parts.count == 3 else { return nil }
        var values: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.count <= 2 else { return nil }
            if part.count > 1, part.first == 0x30 { return nil }
            var value = 0
            for byte in part { value = value * 10 + Int(byte - 0x30) }
            values.append(value)
        }
        let major = values[0], minor = values[1], patch = values.count == 3 ? values[2] : 0
        guard (17 ... 99).contains(major), (0 ... 99).contains(minor), (0 ... 99).contains(patch) else { return nil }
        return OSVersionTuple(major: major, minor: minor, patch: patch)
    }

    public static func < (lhs: OSVersionTuple, rhs: OSVersionTuple) -> Bool {
        if lhs.major != rhs.major { return lhs.major < rhs.major }
        if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
        return lhs.patch < rhs.patch
    }

    public var description: String {
        patch == 0 ? "\(major).\(minor)" : "\(major).\(minor).\(patch)"
    }
}

public struct AppleRelease: Equatable, Sendable {
    public static let schemaVersion = 1
    public static let bundleIdentifier = "local.lantern.apple"
    public static let maxBuildNumber = 9999
    public static let maxSizeBytes = 268_435_456
    public static let manifestTemplate = "/api/apple-app/manifest/{ticket}.plist"
    public static let altstoreTemplate = "/api/apple-app/altstore/{ticket}.json"
    public static let maxSafeInteger: Double = 9_007_199_254_740_991

    public let schemaVersion: Int
    public let bundleId: String
    public let buildNumber: Int
    public let versionName: String
    public let sha256: String
    public let sizeBytes: Int
    public let minOSVersion: OSVersionTuple
    public let minOSVersionText: String
    public let ipaPath: String
    public let manifestPath: String?
    public let altstoreSourcePath: String?
    public let homeServer: String
    public let distributionKind: AppleDistributionKind

    public var allowsOTA: Bool { distributionKind.allowsOTA && manifestPath == Self.manifestTemplate }
    public var ipaFileName: String { "\(buildNumber)-\(sha256).ipa" }

    public static let releaseKeys: Set<String> = [
        "schemaVersion", "bundleId", "buildNumber", "versionName", "sha256", "sizeBytes",
        "minOSVersion", "ipaPath", "manifestPath", "altstoreSourcePath", "homeServer", "distributionKind",
    ]

    public static func read(_ data: Data, expectedHome: ServerOrigin) throws -> AppleRelease {
        let value: JSONValue
        do { value = try JSON.parse(data) } catch { throw LanternError.unreadable }
        return try read(value, expectedHome: expectedHome)
    }

    public static func read(_ value: JSONValue, expectedHome: ServerOrigin) throws -> AppleRelease {
        guard !expectedHome.isCleartext, expectedHome.scheme == "https" else { throw LanternError.unreadable }
        guard let o = value.objectValue, o.keySet == releaseKeys else { throw LanternError.unreadable }
        guard o.exactInt("schemaVersion") == schemaVersion else { throw LanternError.unreadable }
        guard let bundleId = o.string("bundleId"), bundleId == bundleIdentifier else { throw LanternError.unreadable }
        guard let buildNumber = o.exactInt("buildNumber"), (1 ... maxBuildNumber).contains(buildNumber) else { throw LanternError.unreadable }
        guard let versionName = o.string("versionName"), Self.isVersionName(versionName) else { throw LanternError.unreadable }
        guard let sha256 = o.string("sha256"), Self.isLowercaseHex(sha256, count: 64) else { throw LanternError.unreadable }
        guard let sizeBytes = o.exactInt("sizeBytes"), (1 ... maxSizeBytes).contains(sizeBytes) else { throw LanternError.unreadable }
        guard let minOSText = o.string("minOSVersion"), let minOS = OSVersionTuple.parse(minOSText) else { throw LanternError.unreadable }
        guard let kindText = o.string("distributionKind"), let kind = AppleDistributionKind(rawValue: kindText) else { throw LanternError.unreadable }
        guard let ipaPath = o.string("ipaPath"), ipaPath == "/api/apple-app/\(buildNumber)-\(sha256).ipa" else { throw LanternError.unreadable }
        guard let manifestPath = try nullableString(o, "manifestPath") else {
            guard kind == .sideload else { throw LanternError.unreadable }
            return try finish(o, expectedHome: expectedHome, bundleId: bundleId, buildNumber: buildNumber, versionName: versionName, sha256: sha256,
                              sizeBytes: sizeBytes, minOS: minOS, minOSText: minOSText, ipaPath: ipaPath, manifestPath: nil,
                              kind: kind)
        }
        guard kind != .sideload, manifestPath == manifestTemplate else { throw LanternError.unreadable }
        return try finish(o, expectedHome: expectedHome, bundleId: bundleId, buildNumber: buildNumber, versionName: versionName, sha256: sha256,
                          sizeBytes: sizeBytes, minOS: minOS, minOSText: minOSText, ipaPath: ipaPath, manifestPath: manifestPath, kind: kind)
    }

    private static func finish(_ o: JSONObject, expectedHome: ServerOrigin, bundleId: String, buildNumber: Int, versionName: String,
                               sha256: String, sizeBytes: Int, minOS: OSVersionTuple, minOSText: String, ipaPath: String,
                               manifestPath: String?, kind: AppleDistributionKind) throws -> AppleRelease
    {
        let altstoreSourcePath = try nullableString(o, "altstoreSourcePath")
        if kind == .sideload {
            if let altstoreSourcePath, altstoreSourcePath != altstoreTemplate { throw LanternError.unreadable }
        } else if altstoreSourcePath != nil {
            throw LanternError.unreadable
        }
        guard let homeServer = o.string("homeServer") else { throw LanternError.unreadable }
        guard case let .success(home) = ServerOrigin.parse(homeServer, allowLocalCleartext: false),
              !home.isCleartext, home.value == homeServer, home == expectedHome else { throw LanternError.unreadable }
        return AppleRelease(schemaVersion: schemaVersion, bundleId: bundleId, buildNumber: buildNumber, versionName: versionName,
                            sha256: sha256, sizeBytes: sizeBytes, minOSVersion: minOS, minOSVersionText: minOSText, ipaPath: ipaPath,
                            manifestPath: manifestPath, altstoreSourcePath: altstoreSourcePath, homeServer: homeServer, distributionKind: kind)
    }

    public static func read(_ value: JSONValue, expectedHome: String) throws -> AppleRelease {
        guard case let .success(origin) = ServerOrigin.parse(expectedHome, allowLocalCleartext: false),
              !origin.isCleartext, origin.value == expectedHome else { throw LanternError.unreadable }
        return try read(value, expectedHome: origin)
    }

    public static func isVersionName(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        guard !bytes.isEmpty else { return false }
        let parts = bytes.split(separator: 0x2E, omittingEmptySubsequences: false)
        guard parts.count == 3 else { return false }
        for part in parts {
            guard (1 ... 4).contains(part.count), part.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return false }
            if part.count > 1, part.first == 0x30 { return false }
        }
        return true
    }

    public static func isLowercaseHex(_ text: String, count: Int) -> Bool {
        guard text.utf8.count == count else { return false }
        for byte in text.utf8 {
            guard byte >= 0x30 && byte <= 0x39 || byte >= 0x61 && byte <= 0x66 else { return false }
        }
        return true
    }

    public static func isCanonicalToken43(_ segment: String) -> Bool {
        guard segment.utf8.count == 43 else { return false }
        for byte in segment.utf8 {
            let ok = byte >= 0x30 && byte <= 0x39 || byte >= 0x41 && byte <= 0x5A || byte >= 0x61 && byte <= 0x7A || byte == 0x2D || byte == 0x5F
            guard ok else { return false }
        }
        guard let data = base64URLDecode(segment), data.count == 32 else { return false }
        return base64URLEncode(data) == segment
    }

    static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func base64URLDecode(_ text: String) -> Data? {
        var padded = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let remainder = padded.count % 4
        if remainder == 1 { return nil }
        if remainder > 0 { padded += String(repeating: "=", count: 4 - remainder) }
        return Data(base64Encoded: padded)
    }

    static func epochMilliseconds(_ value: JSONValue?) throws -> Int64 {
        guard let number = value?.numberValue, number.isFinite, number.rounded(.towardZero) == number,
              number > 0, number <= maxSafeInteger else { throw LanternError.unreadable }
        return Int64(number)
    }

    static func nullableString(_ o: JSONObject, _ key: String) throws -> String? {
        guard let value = o[key] else { throw LanternError.unreadable }
        if value.isNull { return nil }
        guard case let .string(text) = value else { throw LanternError.unreadable }
        return text
    }
}

public struct InstalledAppleBuild: Equatable, Sendable {
    public let bundleIdentifier: String
    public let originalBundleIdentifier: String?
    public let buildNumber: Int
    public let distributionKind: AppleDistributionKind?
    public let osVersion: OSVersionTuple
    public let isReSigned: Bool

    public init(bundleIdentifier: String, originalBundleIdentifier: String? = nil, buildNumber: Int,
                distributionKind: AppleDistributionKind?, osVersion: OSVersionTuple, isReSigned: Bool = false)
    {
        self.bundleIdentifier = bundleIdentifier
        self.originalBundleIdentifier = originalBundleIdentifier
        self.buildNumber = buildNumber
        self.distributionKind = distributionKind
        self.osVersion = osVersion
        self.isReSigned = isReSigned
    }
}

public enum AppleUpdateDecision: Equatable, Sendable {
    case current
    case compatible(AppleRelease)
    case requiresNewerOS(AppleRelease)
    case wrongChannel

    public static func decide(release: AppleRelease, installed: InstalledAppleBuild) -> AppleUpdateDecision {
        if release.buildNumber <= installed.buildNumber { return .current }
        if installed.isReSigned {
            guard installed.originalBundleIdentifier == AppleRelease.bundleIdentifier,
                  release.distributionKind == .sideload else { return .wrongChannel }
        } else {
            guard installed.bundleIdentifier == AppleRelease.bundleIdentifier,
                  let channel = installed.distributionKind, channel == release.distributionKind else { return .wrongChannel }
        }
        if installed.osVersion < release.minOSVersion { return .requiresNewerOS(release) }
        return .compatible(release)
    }
}

public struct InstallTicket: Equatable, Sendable {
    public static let keys: Set<String> = ["buildNumber", "sha256", "manifestPath", "expiresAt"]
    public static let manifestPrefix = "/api/apple-app/manifest/"
    public static let manifestSuffix = ".plist"

    public let buildNumber: Int
    public let sha256: String
    public let manifestPath: String
    public let manifestToken: String
    public let expiresAt: Int64

    public static func read(_ value: JSONValue, release: AppleRelease) throws -> InstallTicket {
        guard release.allowsOTA else { throw LanternError.unreadable }
        guard let o = value.objectValue, o.keySet == keys else { throw LanternError.unreadable }
        guard let buildNumber = o.exactInt("buildNumber"), buildNumber == release.buildNumber else { throw LanternError.unreadable }
        guard let sha256 = o.string("sha256"), sha256 == release.sha256 else { throw LanternError.unreadable }
        guard let path = o.string("manifestPath"), path.hasPrefix(manifestPrefix), path.hasSuffix(manifestSuffix) else {
            throw LanternError.unreadable
        }
        let tokenStart = path.index(path.startIndex, offsetBy: manifestPrefix.count)
        let tokenEnd = path.index(path.endIndex, offsetBy: -manifestSuffix.count)
        guard tokenStart < tokenEnd else { throw LanternError.unreadable }
        let token = String(path[tokenStart ..< tokenEnd])
        guard AppleRelease.isCanonicalToken43(token), path == manifestPrefix + token + manifestSuffix else {
            throw LanternError.unreadable
        }
        let expiresAt = try AppleRelease.epochMilliseconds(o["expiresAt"])
        return InstallTicket(buildNumber: buildNumber, sha256: sha256, manifestPath: path, manifestToken: token, expiresAt: expiresAt)
    }
}

public struct StoreGrant: Equatable, Sendable {
    public static let keys: Set<String> = ["id", "sourcePath", "expiresAt", "buildNumber", "sha256"]
    public static let sourcePrefix = "/api/apple-app/altstore/"
    public static let sourceSuffix = ".json"

    public let id: String
    public let sourcePath: String
    public let sourceToken: String
    public let expiresAt: Int64
    public let buildNumber: Int
    public let sha256: String

    public static func read(_ value: JSONValue, release: AppleRelease) throws -> StoreGrant {
        guard release.distributionKind == .sideload, release.altstoreSourcePath == AppleRelease.altstoreTemplate else {
            throw LanternError.unreadable
        }
        guard let o = value.objectValue, o.keySet == keys else { throw LanternError.unreadable }
        guard let id = o.string("id"), AppleRelease.isLowercaseHex(id, count: 32) else { throw LanternError.unreadable }
        guard let buildNumber = o.exactInt("buildNumber"), buildNumber == release.buildNumber else { throw LanternError.unreadable }
        guard let sha256 = o.string("sha256"), sha256 == release.sha256 else { throw LanternError.unreadable }
        guard let path = o.string("sourcePath"), path.hasPrefix(sourcePrefix), path.hasSuffix(sourceSuffix) else {
            throw LanternError.unreadable
        }
        let tokenStart = path.index(path.startIndex, offsetBy: sourcePrefix.count)
        let tokenEnd = path.index(path.endIndex, offsetBy: -sourceSuffix.count)
        guard tokenStart < tokenEnd else { throw LanternError.unreadable }
        let token = String(path[tokenStart ..< tokenEnd])
        guard AppleRelease.isCanonicalToken43(token), path == sourcePrefix + token + sourceSuffix else { throw LanternError.unreadable }
        let expiresAt = try AppleRelease.epochMilliseconds(o["expiresAt"])
        return StoreGrant(id: id, sourcePath: path, sourceToken: token, expiresAt: expiresAt, buildNumber: buildNumber, sha256: sha256)
    }
}

public struct StoreGrantSummary: Equatable, Identifiable, Sendable {
    public static let keys: Set<String> = ["id", "createdAt", "expiresAt"]

    public let id: String
    public let createdAt: Int64
    public let expiresAt: Int64

    public static func read(_ value: JSONValue) throws -> StoreGrantSummary {
        guard let o = value.objectValue, o.keySet == keys else { throw LanternError.unreadable }
        guard let id = o.string("id"), AppleRelease.isLowercaseHex(id, count: 32) else { throw LanternError.unreadable }
        let createdAt = try AppleRelease.epochMilliseconds(o["createdAt"])
        let expiresAt = try AppleRelease.epochMilliseconds(o["expiresAt"])
        guard expiresAt > createdAt else { throw LanternError.unreadable }
        return StoreGrantSummary(id: id, createdAt: createdAt, expiresAt: expiresAt)
    }

    public static func readList(_ value: JSONValue) throws -> [StoreGrantSummary] {
        guard let o = value.objectValue, o.keySet == ["items"], let items = o.array("items") else { throw LanternError.unreadable }
        return try items.map { item in
            guard item.objectValue != nil else { throw LanternError.unreadable }
            return try read(item)
        }
    }
}

public enum AppleStoreLink: String, CaseIterable, Equatable, Sendable {
    case altStoreClassic = "altstore-classic"
    case altStoreLegacy = "altstore"
    case sideStore = "sidestore"

    public var urlPrefix: String { rawValue + "://source?url=" }
}

public enum AppleInstallLink {
    public static let manifestPrefix = "itms-services://?action=download-manifest&url="

    public static func manifest(ticket: InstallTicket, origin: ServerOrigin) -> URL? {
        guard !origin.isCleartext, origin.scheme == "https" else { return nil }
        let expected = InstallTicket.manifestPrefix + ticket.manifestToken + InstallTicket.manifestSuffix
        guard ticket.manifestPath == expected else { return nil }
        return compose(ticket.manifestPath, on: origin, prefix: manifestPrefix)
    }

    public static func source(grant: StoreGrant, origin: ServerOrigin, store: AppleStoreLink) -> URL? {
        guard !origin.isCleartext, origin.scheme == "https" else { return nil }
        let expected = StoreGrant.sourcePrefix + grant.sourceToken + StoreGrant.sourceSuffix
        guard grant.sourcePath == expected else { return nil }
        return compose(grant.sourcePath, on: origin, prefix: store.urlPrefix)
    }

    private static func compose(_ path: String, on origin: ServerOrigin, prefix: String) -> URL? {
        guard !path.contains("?"), !path.contains("#"), !path.contains("\\") else { return nil }
        guard let absolute = try? APIPath.url(path, on: origin), origin.owns(absolute),
              let components = URLComponents(url: absolute, resolvingAgainstBaseURL: false),
              components.percentEncodedPath == path, components.percentEncodedQuery == nil, components.fragment == nil,
              absolute.absoluteString == origin.value + path else { return nil }
        return URL(string: prefix + URIEncoding.component(absolute.absoluteString))
    }
}
