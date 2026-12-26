import Foundation
#if canImport(Security)
import Security
#endif

public enum VaultReadResult: Equatable, Sendable {
    case value(Data)
    case missing
    case unavailable
}

/// One small secret record, keyed by a fixed account. Implementations never log values.
public protocol SecretVault: AnyObject {
    func readResult() -> VaultReadResult
    func write(_ data: Data) -> Bool
    @discardableResult func remove() -> Bool
}

public protocol RetirableSecretVault: SecretVault {
    func retireRecord(origin: String, token: String) -> LocalErasure
    func holdForVisit(token: String)
}

public extension SecretVault {
    func read() -> Data? {
        if case let .value(data) = readResult() { return data }
        return nil
    }
}

#if canImport(Security)
/// Keychain generic password, never synchronized to iCloud Keychain
/// (`kSecAttrSynchronizable` false) and `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`:
/// Apple documents that such items never migrate to another device, so a backup
/// restored onto a different device does not carry the credential. (A backup
/// restored onto the same device can; the origin and grant-expiry binding and the
/// server's revocation still apply.)
public final class KeychainVault: SecretVault {
    let service: String
    let account: String

    public init(service: String = "local.lantern.apple.device", account: String = "device-credential-v1") {
        self.service = service
        self.account = account
    }

    private var base: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    public func readResult() -> VaultReadResult {
        var query = base
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return .missing }
        guard status == errSecSuccess, let data = result as? Data else { return .unavailable }
        return .value(data)
    }

    public func write(_ data: Data) -> Bool {
        remove()
        var item = base
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    @discardableResult
    public func remove() -> Bool {
        let status = SecItemDelete(base as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
#endif

/// In-memory vault for tests and for a visit-only connection.
public final class MemoryVault: SecretVault {
    public var stored: Data?
    public var available: Bool
    public var readable = true

    public init(available: Bool = true) { self.available = available }

    public func readResult() -> VaultReadResult {
        guard readable else { return .unavailable }
        guard let stored else { return .missing }
        return .value(stored)
    }

    public func write(_ data: Data) -> Bool {
        guard available else { return false }
        stored = data
        return true
    }

    @discardableResult
    public func remove() -> Bool {
        stored = nil
        return true
    }
}

/// The remembered device credential, bound to the exact origin and grant
/// expiry. Household passwords, PINs and pairing codes are never stored. A
/// record for another origin, an expired grant or an unreadable record is
/// removed and the device pairs again. Operations are serialized, so a slow
/// save can never restore a credential after `forget()`.
public final class CredentialStore: @unchecked Sendable {
    public struct Saved: Equatable {
        public let origin: String
        public let token: String
        /// Server grant expiry, epoch milliseconds.
        public let expiresAt: Double
    }

    private let vault: SecretVault
    private let now: () -> Double
    private let lock = NSLock()

    public init(vault: SecretVault, now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 }) {
        self.vault = vault
        self.now = now
    }

    public static func validToken(_ token: String) -> Bool { Read.isHex(token, count: 64 ... 64) }

    public enum ReadOutcome: Equatable {
        case saved(Saved)
        case missing
        case unavailable
    }

    public func read(origin: String) -> Saved? {
        if case let .saved(saved) = readOutcome(origin: origin) { return saved }
        return nil
    }

    public func readOutcome(origin: String) -> ReadOutcome {
        lock.lock()
        defer { lock.unlock() }
        let data: Data
        switch vault.readResult() {
        case .unavailable: return .unavailable
        case .missing: return .missing
        case let .value(found): data = found
        }
        guard data.count <= 4096, let value = try? JSON.parse(data).objectValue,
              value["version"]?.isExactly(1) == true,
              let savedOrigin = value.string("origin"), let token = value.string("token"),
              let expiresAt = value.number("expiresAt")
        else {
            vault.remove()
            return .missing
        }
        guard savedOrigin == origin, Self.validToken(token), expiresAt > now() else {
            vault.remove()
            return .missing
        }
        return .saved(Saved(origin: savedOrigin, token: token, expiresAt: expiresAt))
    }

    /// False when secure storage is unavailable; the connection then lasts for this visit only.
    public func remember(origin: String, token: String, expiresAt: Double) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard Self.validToken(token) else { return false }
        (vault as? RetirableSecretVault)?.holdForVisit(token: token)
        guard expiresAt.isFinite, expiresAt > now() else { return false }
        let record: JSONValue = .object(JSONObject([
            ("version", 1), ("origin", .string(origin)), ("token", .string(token)), ("expiresAt", .number(expiresAt)),
        ]))
        if vault.write(JSON.data(record)) { return true }
        vault.remove()
        return false
    }

    @discardableResult
    public func forget() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return vault.remove()
    }

    public func forgetForVisit(token: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        (vault as? RetirableSecretVault)?.holdForVisit(token: token)
        return vault.remove()
    }

    public func retire(origin: String, token: String?) -> LocalErasure {
        guard let token else { return .notSaved }
        if let retirable = vault as? RetirableSecretVault {
            return retirable.retireRecord(origin: origin, token: token)
        }
        switch readOutcome(origin: origin) {
        case .unavailable:
            return .failed
        case .missing:
            return .notSaved
        case let .saved(saved):
            guard saved.token == token else { return .superseded }
            guard forget() else { return .failed }
            return readOutcome(origin: origin) == .missing ? .erased : .failed
        }
    }
}

public enum LocalErasure: Equatable, Sendable {
    case erased
    case notSaved
    case superseded
    case failed

    public var confirmed: Bool { self != .failed }
}

public struct DisconnectReport: Equatable, Sendable {
    public enum Remote: Equatable, Sendable {
        case revoked
        case alreadyEnded
    }

    public let remote: Remote
    public let local: LocalErasure

    public init(remote: Remote, local: LocalErasure) {
        self.remote = remote
        self.local = local
    }

    public var localErasureConfirmed: Bool { local.confirmed }

    public var message: String {
        switch (remote, local.confirmed) {
        case (.revoked, true):
            return "This device was disconnected. Its sign-in was revoked and removed."
        case (.alreadyEnded, true):
            return "This device’s sign-in had already ended. Its saved sign-in was removed."
        case (.revoked, false):
            return "The server sign-in was revoked, but Lantern could not remove the saved sign-in from secure storage on this device. Try again."
        case (.alreadyEnded, false):
            return "This device’s sign-in had already ended, but Lantern could not remove the saved sign-in from secure storage on this device. Try again."
        }
    }
}

public struct DisconnectErasure: Equatable {
    private struct Retry: Equatable {
        let origin: ServerOrigin
        let token: String?
        let remote: DisconnectReport.Remote
    }

    private var pending: Retry?

    public init() {}

    public var isPending: Bool { pending != nil }

    public mutating func begin(origin: ServerOrigin, token: String?, remote: DisconnectReport.Remote,
                               registry: ServerRegistry) -> DisconnectReport
    {
        attempt(Retry(origin: origin, token: token, remote: remote), registry: registry)
    }

    public mutating func retry(registry: ServerRegistry) -> DisconnectReport? {
        guard let pending else { return nil }
        return attempt(pending, registry: registry)
    }

    private mutating func attempt(_ retry: Retry, registry: ServerRegistry) -> DisconnectReport {
        let local = registry.credentials(for: retry.origin).retire(origin: retry.origin.value, token: retry.token)
        let report = DisconnectReport(remote: retry.remote, local: local)
        pending = report.localErasureConfirmed ? nil : retry
        return report
    }
}

/// The non-secret server address the viewer chose (origin only, no credential).
public final class OriginPreference {
    private let defaults: UserDefaults
    private let key = "lantern.origin.v1"

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public var origin: ServerOrigin? {
        get { defaults.string(forKey: key).flatMap(ServerOrigin.restore) }
        set {
            if let newValue { defaults.set(newValue.value, forKey: key) } else { defaults.removeObject(forKey: key) }
        }
    }
}
