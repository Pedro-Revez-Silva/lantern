import Foundation

public protocol KeyValueStorage: AnyObject {
    func string(forKey key: String) -> String?
    func setString(_ value: String?, forKey key: String)
}

extension UserDefaults: KeyValueStorage {
    public func setString(_ value: String?, forKey key: String) {
        set(value, forKey: key)
    }
}

public final class MemoryKeyValueStorage: KeyValueStorage {
    private var values: [String: String]

    public init(_ initial: [String: String] = [:]) {
        values = initial
    }

    public func string(forKey key: String) -> String? { values[key] }

    public func setString(_ value: String?, forKey key: String) {
        if let value {
            values[key] = value
        } else {
            values.removeValue(forKey: key)
        }
    }

    public var allValues: [String: String] { values }
}

public protocol CredentialVaultFactory: AnyObject {
    func vault(account: String) -> SecretVault
}

public enum SHA256Hex {
    private static let constants: [UInt32] = [
        0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
        0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
        0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
        0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
        0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
        0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
        0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
        0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
    ]

    public static func digest(_ text: String) -> String {
        digest(Data(text.utf8))
    }

    public static func digest(_ data: Data) -> String {
        var message = [UInt8](data)
        let bitLength = UInt64(message.count) * 8
        message.append(0x80)
        while message.count % 64 != 56 { message.append(0) }
        for shift in stride(from: 56, through: 0, by: -8) {
            message.append(UInt8((bitLength >> UInt64(shift)) & 0xFF))
        }
        var hash: [UInt32] = [0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19]
        var schedule = [UInt32](repeating: 0, count: 64)
        var offset = 0
        while offset < message.count {
            for index in 0 ..< 16 {
                let at = offset + index * 4
                schedule[index] = UInt32(message[at]) << 24 | UInt32(message[at + 1]) << 16
                    | UInt32(message[at + 2]) << 8 | UInt32(message[at + 3])
            }
            for index in 16 ..< 64 {
                let s0 = rotate(schedule[index - 15], 7) ^ rotate(schedule[index - 15], 18) ^ (schedule[index - 15] >> 3)
                let s1 = rotate(schedule[index - 2], 17) ^ rotate(schedule[index - 2], 19) ^ (schedule[index - 2] >> 10)
                schedule[index] = schedule[index - 16] &+ s0 &+ schedule[index - 7] &+ s1
            }
            var a = hash[0], b = hash[1], c = hash[2], d = hash[3]
            var e = hash[4], f = hash[5], g = hash[6], h = hash[7]
            for index in 0 ..< 64 {
                let s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)
                let choice = (e & f) ^ (~e & g)
                let temp1 = h &+ s1 &+ choice &+ constants[index] &+ schedule[index]
                let s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)
                let majority = (a & b) ^ (a & c) ^ (b & c)
                let temp2 = s0 &+ majority
                h = g
                g = f
                f = e
                e = d &+ temp1
                d = c
                c = b
                b = a
                a = temp1 &+ temp2
            }
            hash[0] = hash[0] &+ a
            hash[1] = hash[1] &+ b
            hash[2] = hash[2] &+ c
            hash[3] = hash[3] &+ d
            hash[4] = hash[4] &+ e
            hash[5] = hash[5] &+ f
            hash[6] = hash[6] &+ g
            hash[7] = hash[7] &+ h
            offset += 64
        }
        return hash.map { String(format: "%08x", $0) }.joined()
    }

    private static func rotate(_ value: UInt32, _ bits: UInt32) -> UInt32 {
        (value >> bits) | (value << (32 - bits))
    }
}

public final class ServerRegistry: @unchecked Sendable {
    public static let storageKey = "lantern.servers.v1"
    public static let legacyOriginKey = "lantern.origin.v1"
    public static let legacyBindingKey = "lantern.legacy-binding.v1"
    public static let legacyAccount = "device-credential-v1"
    public static let maxOrigins = 12
    public static let migrationWarning = "Your saved sign-in could not be updated on this device. Sign in again if your profile is requested."

    private let storage: KeyValueStorage
    private let vaults: CredentialVaultFactory
    private let now: () -> Double
    private let lock = NSLock()
    private let legacyVault: SecretVault
    private var vaultCache: [String: SecretVault] = [:]
    private let visitTokens = VisitTokens()
    private var _origins: [ServerOrigin] = []
    private var _selected: ServerOrigin?
    private var legacyBound: ServerOrigin?
    private var _warning: String?

    public init(storage: KeyValueStorage, vaults: CredentialVaultFactory,
                now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 })
    {
        self.storage = storage
        self.vaults = vaults
        self.now = now
        let legacy = vaults.vault(account: Self.legacyAccount)
        self.legacyVault = legacy
        self.vaultCache[Self.legacyAccount] = legacy
        loadLocked()
        finishPendingErasuresLocked()
        migrateLegacyLocked()
    }

    public static func credentialAccount(for origin: ServerOrigin) -> String {
        "device-credential-v2-" + SHA256Hex.digest(origin.value)
    }

    public static func retiredAccount(for origin: ServerOrigin) -> String {
        "device-credential-v1-retired-" + SHA256Hex.digest(origin.value)
    }

    public static func forgottenAccount(for origin: ServerOrigin) -> String {
        "device-credential-v2-forgotten-" + SHA256Hex.digest(origin.value)
    }

    public static func erasureKey(for origin: ServerOrigin) -> String {
        "lantern.erasure-pending.v1." + SHA256Hex.digest(origin.value)
    }

    public var origins: [ServerOrigin] {
        lock.lock()
        defer { lock.unlock() }
        return _origins
    }

    public var selected: ServerOrigin? {
        lock.lock()
        defer { lock.unlock() }
        return _selected
    }

    public var selectedOrigin: ServerOrigin? { selected }

    public var storageWarning: String? {
        lock.lock()
        defer { lock.unlock() }
        return _warning
    }

    public var legacyBoundOrigin: ServerOrigin? {
        lock.lock()
        defer { lock.unlock() }
        return legacyBound
    }

    @discardableResult
    public func add(_ origin: ServerOrigin) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if _origins.contains(where: { $0.value == origin.value }) { return true }
        guard _origins.count < Self.maxOrigins else { return false }
        _origins.append(origin)
        persistLocked()
        return true
    }

    @discardableResult
    public func select(_ origin: ServerOrigin) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let match = _origins.first(where: { $0.value == origin.value }) else { return false }
        _selected = match
        persistLocked()
        return true
    }

    @discardableResult
    public func remove(_ origin: ServerOrigin) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard _origins.contains(where: { $0.value == origin.value }) else { return false }
        guard forgetCredentialLocked(origin) else {
            if _warning == nil { _warning = Self.migrationWarning }
            return false
        }
        guard let index = _origins.firstIndex(where: { $0.value == origin.value }) else { return false }
        let removed = _origins.remove(at: index)
        if _selected?.value == removed.value { _selected = _origins.first }
        persistLocked()
        return true
    }

    @discardableResult
    public func forgetCredential(_ origin: ServerOrigin) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return forgetCredentialLocked(origin)
    }

    public func credentials(for origin: ServerOrigin) -> CredentialStore {
        lock.lock()
        if legacyBound?.value == origin.value { migrateLegacyLocked() }
        let bound = originVaultLocked(origin)
        lock.unlock()
        return CredentialStore(vault: bound, now: now)
    }

    private func originVaultLocked(_ origin: ServerOrigin) -> OriginCredentialVault {
        OriginCredentialVault(origin: origin,
                              v2: vault(Self.credentialAccount(for: origin)),
                              legacy: legacyBound?.value == origin.value ? legacyVault : nil,
                              retired: vault(Self.retiredAccount(for: origin)),
                              forgotten: vault(Self.forgottenAccount(for: origin)),
                              visitTokens: visitTokens,
                              storage: storage,
                              lock: lock)
    }

    private func finishPendingErasuresLocked() {
        for origin in _origins where storage.string(forKey: Self.erasureKey(for: origin)) != nil {
            _ = originVaultLocked(origin).eraseLocked()
        }
    }

    public func vault(for origin: ServerOrigin) -> SecretVault {
        lock.lock()
        defer { lock.unlock() }
        return vault(Self.credentialAccount(for: origin))
    }

    private func vault(_ account: String) -> SecretVault {
        if let existing = vaultCache[account] { return existing }
        let created = vaults.vault(account: account)
        vaultCache[account] = created
        return created
    }

    private func loadLocked() {
        var loaded: [ServerOrigin] = []
        var selected: ServerOrigin?
        var parsedState = false
        if let text = storage.string(forKey: Self.storageKey), let data = text.data(using: .utf8),
           let value = try? JSON.parse(data), let o = value.objectValue, let rawOrigins = o.array("origins")
        {
            parsedState = true
            for item in rawOrigins {
                guard let text = item.stringValue, let origin = ServerOrigin.restore(text),
                      !loaded.contains(where: { $0.value == origin.value }),
                      loaded.count < Self.maxOrigins else { continue }
                loaded.append(origin)
            }
            if let text = o.string("selected"), let origin = ServerOrigin.restore(text),
               loaded.contains(where: { $0.value == origin.value }) {
                selected = origin
            }
        }
        let legacyPreference = storage.string(forKey: Self.legacyOriginKey).flatMap(ServerOrigin.restore)
        if !parsedState, let legacyPreference {
            loaded = [legacyPreference]
            selected = legacyPreference
        }
        var rawLegacyOrigin: ServerOrigin?
        if let raw = legacyVault.read(), let value = try? JSON.parse(raw).objectValue,
           let text = value.string("origin") {
            rawLegacyOrigin = ServerOrigin.restore(text)
        }
        let persistedBinding = storage.string(forKey: Self.legacyBindingKey).flatMap(ServerOrigin.restore)
        if let persistedBinding {
            legacyBound = persistedBinding
        } else {
            let resolvedBinding = legacyPreference ?? rawLegacyOrigin
            legacyBound = resolvedBinding
            if let resolvedBinding {
                storage.setString(resolvedBinding.value, forKey: Self.legacyBindingKey)
            }
        }
        _origins = loaded
        _selected = selected
        if !parsedState, legacyPreference != nil || storage.string(forKey: Self.storageKey) != nil {
            persistLocked()
        }
    }

    private func persistLocked() {
        let object = JSONObject([
            ("origins", .array(_origins.map { .string($0.value) })),
            ("selected", _selected.map { .string($0.value) } ?? .null),
        ])
        storage.setString(JSON.serialize(.object(object)), forKey: Self.storageKey)
    }

    private func migrateLegacyLocked() {
        guard let bound = legacyBound, storage.string(forKey: Self.erasureKey(for: bound)) == nil else { return }
        let retired = vault(Self.retiredAccount(for: bound))
        switch retired.readResult() {
        case .value:
            return
        case .unavailable:
            _warning = Self.migrationWarning
            return
        case .missing:
            break
        }
        guard vault(Self.forgottenAccount(for: bound)).readResult() == .missing else { return }
        let raw: Data
        switch legacyVault.readResult() {
        case .missing:
            return
        case .unavailable:
            _warning = Self.migrationWarning
            return
        case let .value(found):
            raw = found
        }
        guard let value = try? JSON.parse(raw).objectValue, let originText = value.string("origin"),
              originText == bound.value else {
            _warning = Self.migrationWarning
            return
        }
        let legacyStore = CredentialStore(vault: legacyVault, now: now)
        guard let saved = legacyStore.read(origin: bound.value) else { return }
        let v2Vault = vault(Self.credentialAccount(for: bound))
        let v2Store = CredentialStore(vault: v2Vault, now: now)
        switch v2Store.readOutcome(origin: bound.value) {
        case .unavailable:
            _warning = Self.migrationWarning
            return
        case .saved:
            let retiredStored = OriginCredentialVault.storeMarker(in: retired)
            let legacyRemoved = legacyVault.remove() && legacyVault.readResult() == .missing
            _warning = retiredStored || legacyRemoved ? nil : Self.migrationWarning
            return
        case .missing:
            break
        }
        guard v2Store.remember(origin: saved.origin, token: saved.token, expiresAt: saved.expiresAt) else {
            _warning = Self.migrationWarning
            return
        }
        switch v2Store.readOutcome(origin: saved.origin) {
        case .saved(saved):
            break
        case .unavailable:
            _warning = Self.migrationWarning
            return
        case .saved, .missing:
            _ = v2Vault.remove()
            _warning = Self.migrationWarning
            return
        }
        let legacyRemoved = legacyVault.remove()
        switch legacyVault.readResult() {
        case .missing where legacyRemoved:
            _ = OriginCredentialVault.storeMarker(in: retired)
            _warning = nil
        case .unavailable where legacyRemoved:
            _ = OriginCredentialVault.storeMarker(in: retired)
            _warning = Self.migrationWarning
        default:
            _ = v2Vault.remove()
            _warning = Self.migrationWarning
        }
    }

    private func forgetCredentialLocked(_ origin: ServerOrigin) -> Bool {
        let erasure = originVaultLocked(origin).eraseLocked()
        if !erasure.markersStored, _warning == nil { _warning = Self.migrationWarning }
        return erasure.erased
    }
}

private final class VisitTokens {
    var digests: [String: String] = [:]
    var saved: [String: String] = [:]
}

private final class OriginCredentialVault: RetirableSecretVault {
    private struct CredentialFields: Equatable {
        let version: Int
        let origin: String
        let token: String
        let expiresAt: Double
    }

    struct Erasure {
        let erased: Bool
        let markersStored: Bool
    }

    private static let marker = Data("retired".utf8)

    private let origin: ServerOrigin
    private let v2: SecretVault
    private let legacy: SecretVault?
    private let retired: SecretVault
    private let forgotten: SecretVault
    private let visitTokens: VisitTokens
    private let storage: KeyValueStorage
    private let lock: NSLock

    private var erasurePending: Bool {
        get { storage.string(forKey: ServerRegistry.erasureKey(for: origin)) != nil }
        set { storage.setString(newValue ? "pending" : nil, forKey: ServerRegistry.erasureKey(for: origin)) }
    }

    init(origin: ServerOrigin, v2: SecretVault, legacy: SecretVault?, retired: SecretVault, forgotten: SecretVault,
         visitTokens: VisitTokens, storage: KeyValueStorage, lock: NSLock)
    {
        self.origin = origin
        self.v2 = v2
        self.legacy = legacy
        self.retired = retired
        self.forgotten = forgotten
        self.visitTokens = visitTokens
        self.storage = storage
        self.lock = lock
    }

    static func storeMarker(in vault: SecretVault) -> Bool {
        if vault.readResult() == .value(marker) { return true }
        return vault.write(marker) && vault.readResult() == .value(marker)
    }

    func readResult() -> VaultReadResult {
        lock.lock()
        defer { lock.unlock() }
        if erasurePending {
            _ = eraseLocked()
            return .missing
        }
        switch forgotten.readResult() {
        case .value: return .missing
        case .unavailable: return .unavailable
        case .missing: break
        }
        switch v2.readResult() {
        case .unavailable:
            return .unavailable
        case let .value(data):
            if shapeMatches(data) { return .value(data) }
            _ = v2.remove()
        case .missing:
            break
        }
        guard let legacy else { return .missing }
        switch retired.readResult() {
        case .value: return .missing
        case .unavailable: return .unavailable
        case .missing: break
        }
        switch legacy.readResult() {
        case .unavailable:
            return .unavailable
        case .missing:
            return .missing
        case let .value(data):
            return shapeMatches(data) ? .value(data) : .missing
        }
    }

    func write(_ data: Data) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let expected = fields(data) else { return false }
        guard retireLegacyLocked() else { return false }
        guard v2.write(data), case let .value(readBack) = v2.readResult(), fields(readBack) == expected else {
            _ = v2.remove()
            return false
        }
        guard forgotten.readResult() == .missing || (forgotten.remove() && forgotten.readResult() == .missing) else {
            _ = v2.remove()
            return false
        }
        _ = removeLegacyLocked()
        erasurePending = false
        visitTokens.digests[origin.value] = nil
        visitTokens.saved[origin.value] = SHA256Hex.digest(expected.token)
        return true
    }

    @discardableResult
    func remove() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return eraseLocked().erased
    }

    func eraseLocked() -> Erasure {
        erasurePending = true
        visitTokens.saved[origin.value] = nil
        let v2Removed = v2.remove() && v2.readResult() == .missing
        let retiredStored = Self.storeMarker(in: retired)
        let legacyRemoved = removeLegacyLocked()
        let forgottenStored = v2Removed || Self.storeMarker(in: forgotten)
        if v2Removed && legacyRemoved { erasurePending = false }
        return Erasure(erased: v2Removed && legacyRemoved, markersStored: retiredStored && forgottenStored)
    }

    func holdForVisit(token: String) {
        lock.lock()
        defer { lock.unlock() }
        visitTokens.digests[origin.value] = SHA256Hex.digest(token)
    }

    func retireRecord(origin targetOrigin: String, token targetToken: String) -> LocalErasure {
        lock.lock()
        defer { lock.unlock() }
        guard targetOrigin == origin.value else { return .notSaved }
        let target = SHA256Hex.digest(targetToken)
        if erasurePending || visitTokens.digests[origin.value] == target { return eraseForRetirementLocked() }
        if let saved = visitTokens.saved[origin.value], saved != target { return .superseded }
        switch v2.readResult() {
        case .unavailable:
            erasurePending = true
            return .failed
        case let .value(data):
            if let existing = fields(data), existing.origin == targetOrigin {
                return existing.token == targetToken ? eraseForRetirementLocked() : .superseded
            }
        case .missing:
            break
        }
        guard let legacy else { return .notSaved }
        switch legacy.readResult() {
        case .unavailable:
            erasurePending = true
            return .failed
        case .missing:
            return .notSaved
        case let .value(data):
            guard let existing = fields(data), existing.origin == targetOrigin else { return .notSaved }
            return existing.token == targetToken ? eraseForRetirementLocked() : .superseded
        }
    }

    private func eraseForRetirementLocked() -> LocalErasure {
        eraseLocked().erased ? .erased : .failed
    }

    private func retireLegacyLocked() -> Bool {
        if Self.storeMarker(in: retired) { return true }
        guard legacy != nil else { return true }
        return removeLegacyLocked()
    }

    private func removeLegacyLocked() -> Bool {
        guard let legacy else { return true }
        switch legacy.readResult() {
        case .missing:
            return true
        case .unavailable:
            return false
        case let .value(data):
            if let owner = rawOrigin(data), owner != origin.value { return true }
            return legacy.remove() && legacy.readResult() == .missing
        }
    }

    private func shapeMatches(_ data: Data) -> Bool {
        fields(data) != nil
    }

    private func rawOrigin(_ data: Data) -> String? {
        (try? JSON.parse(data).objectValue)?.string("origin")
    }

    private func fields(_ data: Data) -> CredentialFields? {
        guard data.count <= 4096, let o = try? JSON.parse(data).objectValue,
              o["version"]?.isExactly(1) == true, let originText = o.string("origin"), originText == origin.value,
              let token = o.string("token"), CredentialStore.validToken(token),
              let expires = o.number("expiresAt"), expires.isFinite else { return nil }
        return CredentialFields(version: 1, origin: originText, token: token, expiresAt: expires)
    }
}
