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
        migrateLegacyLocked()
    }

    public static func credentialAccount(for origin: ServerOrigin) -> String {
        "device-credential-v2-" + SHA256Hex.digest(origin.value)
    }

    public static func retiredAccount(for origin: ServerOrigin) -> String {
        "device-credential-v1-retired-" + SHA256Hex.digest(origin.value)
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
        if legacyBound?.value == origin.value {
            migrateLegacyLocked()
            let v2 = vault(Self.credentialAccount(for: origin))
            let bound = OriginCredentialVault(origin: origin, v2: v2, legacy: legacyVault,
                                              tombstone: vault(Self.retiredAccount(for: origin)))
            lock.unlock()
            return CredentialStore(vault: bound, now: now)
        }
        let v2 = vault(Self.credentialAccount(for: origin))
        let tombstone = vault(Self.retiredAccount(for: origin))
        lock.unlock()
        return CredentialStore(vault: OriginCredentialVault(origin: origin, v2: v2, legacy: nil, tombstone: tombstone), now: now)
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
        guard let bound = legacyBound else { return }
        let tombstone = vault(Self.retiredAccount(for: bound))
        if tombstone.read() != nil { return }
        guard let raw = legacyVault.read() else { return }
        guard let value = try? JSON.parse(raw).objectValue, let originText = value.string("origin"),
              originText == bound.value else {
            _warning = Self.migrationWarning
            return
        }
        let legacyStore = CredentialStore(vault: legacyVault, now: now)
        guard let saved = legacyStore.read(origin: bound.value) else { return }
        let v2Vault = vault(Self.credentialAccount(for: bound))
        let v2Store = CredentialStore(vault: v2Vault, now: now)
        if v2Store.read(origin: bound.value) != nil {
            if legacyVault.remove(), legacyVault.read() == nil {
                _warning = nil
            } else {
                _warning = Self.migrationWarning
            }
            return
        }
        guard v2Store.remember(origin: saved.origin, token: saved.token, expiresAt: saved.expiresAt) else {
            _warning = Self.migrationWarning
            return
        }
        guard v2Store.read(origin: saved.origin) == saved else {
            _ = v2Vault.remove()
            _warning = Self.migrationWarning
            return
        }
        guard legacyVault.remove(), legacyVault.read() == nil else {
            _ = v2Vault.remove()
            _warning = Self.migrationWarning
            return
        }
        _warning = nil
    }

    private func forgetCredentialLocked(_ origin: ServerOrigin) -> Bool {
        let v2 = vault(Self.credentialAccount(for: origin))
        let v2Removed = v2.remove() && v2.read() == nil
        var legacyRemoved = true
        if legacyBound?.value == origin.value {
            let legacyOrigin = legacyVault.read().flatMap { raw in
                (try? JSON.parse(raw).objectValue)?.string("origin")
            }
            if legacyOrigin == nil || legacyOrigin == origin.value {
                let removed = legacyVault.remove()
                legacyRemoved = removed && legacyVault.read() == nil
            }
        }
        let tombstone = vault(Self.retiredAccount(for: origin))
        let marker = Data("retired".utf8)
        let markerStored = tombstone.write(marker) && tombstone.read() == marker
        if !markerStored, _warning == nil { _warning = Self.migrationWarning }
        return v2Removed && legacyRemoved
    }
}

private final class OriginCredentialVault: SecretVault {
    private struct CredentialFields: Equatable {
        let version: Int
        let origin: String
        let token: String
        let expiresAt: Double
    }

    private let origin: ServerOrigin
    private let v2: SecretVault
    private let legacy: SecretVault?
    private let tombstone: SecretVault

    init(origin: ServerOrigin, v2: SecretVault, legacy: SecretVault?, tombstone: SecretVault) {
        self.origin = origin
        self.v2 = v2
        self.legacy = legacy
        self.tombstone = tombstone
    }

    func read() -> Data? {
        if tombstone.read() != nil { return nil }
        if let data = v2.read() {
            if shapeMatches(data) { return data }
            _ = v2.remove()
        }
        guard let legacy, let data = legacy.read(), shapeMatches(data), rawOrigin(data) == origin.value else { return nil }
        return data
    }

    func write(_ data: Data) -> Bool {
        guard shapeMatches(data), rawOrigin(data) == origin.value, let expected = fields(data) else { return false }
        if v2.write(data), let readBack = v2.read(), fields(readBack) == expected {
            if tombstone.read() != nil {
                guard tombstone.remove(), tombstone.read() == nil else {
                    _ = v2.remove()
                    return false
                }
            }
            if let legacy, legacyMatchesOrigin(legacy) { _ = legacy.remove() }
            return true
        }
        _ = v2.remove()
        if tombstone.read() != nil { return false }
        guard let legacy, legacyMatchesOrigin(legacy), legacy.write(data), let readBack = legacy.read(),
              fields(readBack) == expected else { return false }
        return true
    }

    @discardableResult
    func remove() -> Bool {
        let v2Removed = v2.remove() && v2.read() == nil
        let legacyRemoved: Bool
        if let legacy, legacyMatchesOrigin(legacy) {
            let removed = legacy.remove()
            legacyRemoved = removed && legacy.read() == nil
        } else {
            legacyRemoved = true
        }
        let marker = Data("retired".utf8)
        let markerStored = tombstone.write(marker) && tombstone.read() == marker
        return v2Removed && legacyRemoved && markerStored
    }

    private func legacyMatchesOrigin(_ legacy: SecretVault) -> Bool {
        guard let data = legacy.read() else { return true }
        return rawOrigin(data) == origin.value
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
