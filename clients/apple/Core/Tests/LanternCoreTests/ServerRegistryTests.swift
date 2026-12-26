import Foundation
@testable import LanternCore
import XCTest

private final class TestVault: SecretVault {
    var data: Data?
    var failWrite = false
    var failRemove = false
    var failRead = false
    var failReadAfterRemove = false
    var removeAttempts = 0
    var corruptWrite: Data?

    init(data: Data? = nil) { self.data = data }

    func readResult() -> VaultReadResult {
        if failRead { return .unavailable }
        guard let data else { return .missing }
        return .value(data)
    }

    func write(_ newData: Data) -> Bool {
        if failWrite { return false }
        data = corruptWrite ?? newData
        return true
    }

    @discardableResult
    func remove() -> Bool {
        removeAttempts += 1
        if failRemove { return false }
        data = nil
        if failReadAfterRemove { failRead = true }
        return true
    }
}

private final class TestVaultFactory: CredentialVaultFactory {
    var vaults: [String: TestVault] = [:]

    subscript(account: String) -> TestVault {
        if let existing = vaults[account] { return existing }
        let created = TestVault()
        vaults[account] = created
        return created
    }

    func vault(account: String) -> SecretVault { self[account] }
}

final class ServerRegistryTests: XCTestCase {
    let tokenA = String(repeating: "a", count: 64)
    let tokenB = String(repeating: "b", count: 64)
    let expires = Double(2_000_000_000_000)
    let originA = try! ServerOrigin.parse("https://a.example", allowLocalCleartext: false).get()
    let originB = try! ServerOrigin.parse("https://b.example", allowLocalCleartext: false).get()

    func record(origin: String, token: String, expiresAt: Double? = nil) -> Data {
        JSON.data(.object(JSONObject([
            ("version", 1), ("origin", .string(origin)), ("token", .string(token)),
            ("expiresAt", .number(expiresAt ?? 2_000_000_000_000)),
        ])))
    }

    func now() -> Double { 1_000_000_000_000 }

    func testSHA256AndAccountNames() {
        XCTAssertEqual(SHA256Hex.digest("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(SHA256Hex.digest(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        XCTAssertEqual(SHA256Hex.digest("https://a.example"), "38612c965a9c4c35d713439919804ad960eb54d0ad41b4362ffd85343d4bbb4f")
        XCTAssertEqual(SHA256Hex.digest("https://lantern.example.net"), "efacc60c80dcf87b9ec5f6703f671813610c06124f04f6fe3a01490849fd2825")
        XCTAssertEqual(ServerRegistry.credentialAccount(for: originA), "device-credential-v2-" + SHA256Hex.digest(originA.value))
        XCTAssertEqual(ServerRegistry.retiredAccount(for: originA), "device-credential-v1-retired-" + SHA256Hex.digest(originA.value))
        XCTAssertEqual(ServerRegistry.forgottenAccount(for: originA), "device-credential-v2-forgotten-" + SHA256Hex.digest(originA.value))
    }

    func testMigratesV1ToV2WithReadBackBeforeDeletingLegacy() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        factory[ServerRegistry.legacyAccount].data = record(origin: originA.value, token: tokenA)
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(registry.storageWarning)
        XCTAssertEqual(registry.origins, [originA])
        XCTAssertEqual(registry.selected, originA)
        XCTAssertEqual(registry.legacyBoundOrigin, originA)
        XCTAssertNil(factory[ServerRegistry.legacyAccount].data)
        let migrated = try JSON.parse(try XCTUnwrap(factory[ServerRegistry.credentialAccount(for: originA)].data)).objectValue
        XCTAssertEqual(migrated?.string("origin"), originA.value)
        XCTAssertEqual(migrated?.string("token"), tokenA)
        XCTAssertEqual(migrated?.number("expiresAt"), expires)
        let saved = try XCTUnwrap(registry.credentials(for: originA).read(origin: originA.value))
        XCTAssertEqual(saved.origin, originA.value)
        XCTAssertEqual(saved.token, tokenA)
        XCTAssertEqual(saved.expiresAt, expires)
        let stored = try XCTUnwrap(storage.string(forKey: ServerRegistry.storageKey))
        let storedObject = try XCTUnwrap(try JSON.parse(stored).objectValue)
        XCTAssertEqual(storedObject.keySet, ["origins", "selected"])
        XCTAssertEqual(storedObject.string("selected"), originA.value)
        XCTAssertFalse(stored.contains(tokenA))
        XCTAssertFalse(stored.contains("device-credential"))
    }

    func testMigrationReadBackFailureRetainsLegacyAndWarns() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        legacy.data = record(origin: originA.value, token: tokenA)
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        v2.corruptWrite = record(origin: originA.value, token: tokenB)
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
        XCTAssertNil(v2.data)
        let fallback = try XCTUnwrap(registry.credentials(for: originA).read(origin: originA.value))
        XCTAssertEqual(fallback.token, tokenA)
        v2.corruptWrite = nil
        let retried = try XCTUnwrap(registry.credentials(for: originA).read(origin: originA.value))
        XCTAssertEqual(retried.token, tokenA)
        XCTAssertNil(registry.storageWarning)
        XCTAssertNil(legacy.data)
        let migrated = try JSON.parse(try XCTUnwrap(v2.data)).objectValue
        XCTAssertEqual(migrated?.string("token"), tokenA)
    }

    func testMigrationWriteFailureKeepsLegacyUsable() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        legacy.data = record(origin: originA.value, token: tokenA)
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        v2.failWrite = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
        let fallback = try XCTUnwrap(registry.credentials(for: originA).read(origin: originA.value))
        XCTAssertEqual(fallback.token, tokenA)
    }

    func testLegacyBindsToOriginalOriginBeforeSwitching() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        factory[ServerRegistry.legacyAccount].data = record(origin: originA.value, token: tokenA)
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originB))
        XCTAssertTrue(registry.select(originB))
        XCTAssertEqual(registry.selected, originB)
        XCTAssertNotNil(factory[ServerRegistry.credentialAccount(for: originA)].data)
        XCTAssertNil(factory[ServerRegistry.credentialAccount(for: originB)].data)
        XCTAssertNil(registry.credentials(for: originB).read(origin: originB.value))
        XCTAssertEqual(registry.credentials(for: originA).read(origin: originA.value)?.token, tokenA)
        XCTAssertNil(factory[ServerRegistry.legacyAccount].data)
    }

    func testMismatchedLegacyRecordIsNeverProbedOrDeleted() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        legacy.data = record(origin: originB.value, token: tokenB)
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertEqual(legacy.data, record(origin: originB.value, token: tokenB))
        XCTAssertNil(factory[ServerRegistry.credentialAccount(for: originA)].data)
        XCTAssertNil(factory[ServerRegistry.credentialAccount(for: originB)].data)
        XCTAssertNil(registry.credentials(for: originB).read(origin: originB.value))
        XCTAssertEqual(registry.credentials(for: originB).read(origin: originA.value), nil)
        XCTAssertEqual(legacy.data, record(origin: originB.value, token: tokenB))
    }

    func testCapDedupeSelectionAndPersistence() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        var origins: [ServerOrigin] = []
        for index in 0 ..< 12 {
            let origin = try ServerOrigin.parse("https://s\(index).example", allowLocalCleartext: false).get()
            origins.append(origin)
            XCTAssertTrue(registry.add(origin))
        }
        XCTAssertEqual(registry.origins.count, 12)
        let thirteenth = try ServerOrigin.parse("https://s12.example", allowLocalCleartext: false).get()
        XCTAssertFalse(registry.add(thirteenth))
        let alias = try ServerOrigin.parse("https://S0.example:443", allowLocalCleartext: false).get()
        XCTAssertEqual(alias.value, "https://s0.example")
        XCTAssertTrue(registry.add(alias))
        XCTAssertEqual(registry.origins.count, 12)
        XCTAssertTrue(registry.select(origins[1]))
        XCTAssertFalse(registry.select(thirteenth))
        XCTAssertEqual(registry.selected, origins[1])
        XCTAssertTrue(registry.remove(origins[1]))
        XCTAssertEqual(registry.selected, origins[0])
        XCTAssertFalse(registry.remove(thirteenth))
        XCTAssertEqual(registry.origins.count, 11)
        XCTAssertTrue(registry.add(thirteenth))
        let reloaded = ServerRegistry(storage: storage, vaults: TestVaultFactory(), now: now)
        XCTAssertEqual(reloaded.origins.map(\.value), registry.origins.map(\.value))
        XCTAssertEqual(reloaded.selected, registry.selected)
        let stored = try XCTUnwrap(storage.string(forKey: ServerRegistry.storageKey))
        let object = try XCTUnwrap(try JSON.parse(stored).objectValue)
        XCTAssertEqual(object.keySet, ["origins", "selected"])
    }

    func testCorruptAndStaleStorageRecovery() throws {
        let corruptStorage = MemoryKeyValueStorage([
            ServerRegistry.storageKey: "not json",
            ServerRegistry.legacyOriginKey: originA.value,
        ])
        let recovered = ServerRegistry(storage: corruptStorage, vaults: TestVaultFactory(), now: now)
        XCTAssertEqual(recovered.origins, [originA])
        XCTAssertEqual(recovered.selected, originA)
        let repaired = try XCTUnwrap(corruptStorage.string(forKey: ServerRegistry.storageKey))
        XCTAssertEqual(try JSON.parse(repaired).objectValue?.string("selected"), originA.value)
        let stored = try JSON.serialize(.object(JSONObject([
            ("origins", .array([.string(originA.value), .string(originA.value), .string("bad"), .string(originB.value)])),
            ("selected", .string("https://missing.example")),
        ])))
        let staleStorage = MemoryKeyValueStorage([ServerRegistry.storageKey: stored])
        let stale = ServerRegistry(storage: staleStorage, vaults: TestVaultFactory(), now: now)
        XCTAssertEqual(stale.origins, [originA, originB])
        XCTAssertNil(stale.selected)
        let overflow = (0 ..< 15).map { "https://o\($0).example" }
        let overflowStorage = MemoryKeyValueStorage([
            ServerRegistry.storageKey: try JSON.serialize(.object(JSONObject([
                ("origins", .array(overflow.map { .string($0) })),
                ("selected", .string("https://o0.example")),
            ]))),
        ])
        let capped = ServerRegistry(storage: overflowStorage, vaults: TestVaultFactory(), now: now)
        XCTAssertEqual(capped.origins.count, 12)
        XCTAssertEqual(capped.selected?.value, "https://o0.example")
    }

    func testForgetRemovesCredentialAndPreventsResurrection() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        factory[ServerRegistry.legacyAccount].data = record(origin: originA.value, token: tokenA)
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(factory[ServerRegistry.credentialAccount(for: originA)].data)
        let store = registry.credentials(for: originA)
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenB, expiresAt: 2_100_000_000_000))
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenB)
        XCTAssertTrue(registry.forgetCredential(originA))
        XCTAssertNil(factory[ServerRegistry.credentialAccount(for: originA)].data)
        XCTAssertNil(store.read(origin: originA.value))
        let reloaded = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(reloaded.credentials(for: originA).read(origin: originA.value))
        XCTAssertEqual(reloaded.origins, [originA])
        XCTAssertTrue(reloaded.remove(originA))
        XCTAssertEqual(reloaded.origins, [])
        XCTAssertNil(reloaded.selected)
    }

    func testForgetTombstonePreventsLegacyResurrectionWhenRemovalFails() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        legacy.data = record(origin: originA.value, token: tokenA)
        legacy.failRemove = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertNotNil(legacy.data)
        XCTAssertNil(factory[ServerRegistry.credentialAccount(for: originA)].data)
        XCTAssertFalse(registry.forgetCredential(originA))
        XCTAssertNotNil(factory[ServerRegistry.retiredAccount(for: originA)].data)
        legacy.failRemove = false
        let reloaded = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(reloaded.credentials(for: originA).read(origin: originA.value))
        XCTAssertNil(factory[ServerRegistry.credentialAccount(for: originA)].data)
        XCTAssertNil(legacy.data)
        XCTAssertNil(storage.string(forKey: ServerRegistry.erasureKey(for: originA)))
    }

    func testFailedV2MigrationBindingSurvivesSelectionChangeAndForgetBlocksResurrection() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        legacy.data = record(origin: originA.value, token: tokenA)
        let v2A = factory[ServerRegistry.credentialAccount(for: originA)]
        v2A.failWrite = true
        let first = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(first.storageWarning)
        XCTAssertTrue(first.add(originB))
        XCTAssertTrue(first.select(originB))
        storage.setString(originB.value, forKey: ServerRegistry.legacyOriginKey)
        let restarted = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertEqual(restarted.legacyBoundOrigin, originA)
        XCTAssertTrue(restarted.remove(originA))
        XCTAssertEqual(restarted.origins, [originB])
        XCTAssertEqual(restarted.selected, originB)
        XCTAssertNil(legacy.data)
        XCTAssertTrue(restarted.add(originA))
        v2A.failWrite = false
        let repaired = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(repaired.credentials(for: originA).read(origin: originA.value))
        XCTAssertNil(legacy.data)
        XCTAssertNil(v2A.data)
        XCTAssertNotNil(factory[ServerRegistry.retiredAccount(for: originA)].data)
    }

    func testInactiveRemovalAndBothVaultFailuresNeverCommitOrReportSuccess() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        XCTAssertTrue(registry.select(originA))
        XCTAssertTrue(registry.add(originB))
        let storeB = registry.credentials(for: originB)
        XCTAssertTrue(storeB.remember(origin: originB.value, token: tokenB, expiresAt: expires))
        let v2B = factory[ServerRegistry.credentialAccount(for: originB)]
        v2B.failRemove = true
        XCTAssertFalse(registry.remove(originB))
        XCTAssertTrue(registry.origins.contains(originB))
        XCTAssertEqual(registry.selected, originA)
        XCTAssertNil(storeB.read(origin: originB.value))
        v2B.failRemove = false
        XCTAssertTrue(registry.remove(originB))
        XCTAssertEqual(registry.origins, [originA])
        XCTAssertNil(v2B.data)
        XCTAssertNotNil(factory[ServerRegistry.retiredAccount(for: originB)].data)
        XCTAssertTrue(registry.add(originB))
        let reloaded = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(reloaded.credentials(for: originB).read(origin: originB.value))
        XCTAssertTrue(reloaded.add(originA))
        let legacyStorage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let legacyFactory = TestVaultFactory()
        let legacy = legacyFactory[ServerRegistry.legacyAccount]
        legacy.data = record(origin: originA.value, token: tokenA)
        let v2A = legacyFactory[ServerRegistry.credentialAccount(for: originA)]
        v2A.failWrite = true
        let legacyRegistry = ServerRegistry(storage: legacyStorage, vaults: legacyFactory, now: now)
        XCTAssertNotNil(legacyRegistry.storageWarning)
        legacy.failRemove = true
        v2A.failRemove = true
        XCTAssertFalse(legacyRegistry.remove(originA))
        XCTAssertTrue(legacyRegistry.origins.contains(originA))
        XCTAssertNil(legacyRegistry.credentials(for: originA).read(origin: originA.value))
        let restart = ServerRegistry(storage: legacyStorage, vaults: legacyFactory, now: now)
        XCTAssertTrue(restart.origins.contains(originA))
        XCTAssertNil(restart.credentials(for: originA).read(origin: originA.value))
        legacy.failRemove = false
        v2A.failRemove = false
        XCTAssertTrue(restart.remove(originA))
        XCTAssertFalse(restart.origins.contains(originA))
        XCTAssertNil(legacy.data)
        XCTAssertNil(v2A.data)
    }

    func testDirectForgetAndLaterDeliberateRepairHandleRetirementMarker() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        factory[ServerRegistry.legacyAccount].data = record(origin: originA.value, token: tokenA)
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        let store = registry.credentials(for: originA)
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenA)
        XCTAssertTrue(store.forget())
        XCTAssertNil(store.read(origin: originA.value))
        XCTAssertNotNil(factory[ServerRegistry.retiredAccount(for: originA)].data)
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenB, expiresAt: 2_100_000_000_000))
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenB)
        XCTAssertNotNil(factory[ServerRegistry.retiredAccount(for: originA)].data)
        XCTAssertNil(factory[ServerRegistry.forgottenAccount(for: originA)].data)
        let reloaded = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertEqual(reloaded.credentials(for: originA).read(origin: originA.value)?.token, tokenB)
        XCTAssertTrue(reloaded.forgetCredential(originA))
        XCTAssertNil(reloaded.credentials(for: originA).read(origin: originA.value))
        XCTAssertNotNil(factory[ServerRegistry.retiredAccount(for: originA)].data)
    }

    func testCredentialStoreStorageFailureNeverContainsSecret() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        XCTAssertTrue(registry.select(originA))
        let store = registry.credentials(for: originA)
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: 2_000_000_000_000))
        let stored = try XCTUnwrap(storage.string(forKey: ServerRegistry.storageKey))
        XCTAssertFalse(stored.contains(tokenA))
        XCTAssertFalse(stored.contains("token"))
        XCTAssertFalse(stored.contains("expires"))
        let value = try XCTUnwrap(try JSON.parse(stored).objectValue)
        XCTAssertEqual(value.keySet, ["origins", "selected"])
    }

    func testRetiredLegacySlotNeverReturnsAfterRepairEvenWhenNewCopyIsUnreadable() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let retired = factory[ServerRegistry.retiredAccount(for: originA)]
        legacy.data = record(origin: originA.value, token: tokenA)
        legacy.failRemove = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertNil(v2.data)
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
        let store = registry.credentials(for: originA)
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenA)

        XCTAssertFalse(store.forget())
        XCTAssertNotNil(retired.data)
        XCTAssertNil(store.read(origin: originA.value))
        XCTAssertEqual(store.readOutcome(origin: originA.value), .missing)

        XCTAssertTrue(store.remember(origin: originA.value, token: tokenB, expiresAt: expires))
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenB)
        XCTAssertNotNil(retired.data)
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
        let repaired = try XCTUnwrap(v2.data)

        v2.failRead = true
        let restarted = ServerRegistry(storage: storage, vaults: factory, now: now)
        let unreadable = restarted.credentials(for: originA)
        XCTAssertNil(unreadable.read(origin: originA.value))
        XCTAssertEqual(unreadable.readOutcome(origin: originA.value), .unavailable)
        XCTAssertEqual(v2.data, repaired)
        XCTAssertNotNil(retired.data)

        v2.failRead = false
        let recovered = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertEqual(recovered.credentials(for: originA).read(origin: originA.value)?.token, tokenB)
        XCTAssertEqual(v2.data, repaired)

        v2.data = nil
        let emptied = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(emptied.credentials(for: originA).read(origin: originA.value))
        XCTAssertNil(v2.data)
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
    }

    func testUnreadableNewCopyIsNeverReplacedOrRolledBackByLegacyMigration() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        legacy.data = record(origin: originA.value, token: tokenA)
        v2.data = record(origin: originA.value, token: tokenB)
        v2.failRead = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertEqual(v2.data, record(origin: originA.value, token: tokenB))
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
        let store = registry.credentials(for: originA)
        XCTAssertEqual(store.readOutcome(origin: originA.value), .unavailable)
        XCTAssertNil(store.read(origin: originA.value))
        XCTAssertEqual(v2.data, record(origin: originA.value, token: tokenB))
        v2.failRead = false
        XCTAssertEqual(registry.credentials(for: originA).read(origin: originA.value)?.token, tokenB)
        XCTAssertNil(legacy.data)
        XCTAssertNil(registry.storageWarning)
    }

    func testUnreadableMarkersFailClosedWithoutUsingLegacyOrDeletingAnything() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let retired = factory[ServerRegistry.retiredAccount(for: originA)]
        let forgotten = factory[ServerRegistry.forgottenAccount(for: originA)]
        legacy.data = record(origin: originA.value, token: tokenA)
        retired.failRead = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertNil(v2.data)
        XCTAssertEqual(registry.credentials(for: originA).readOutcome(origin: originA.value), .unavailable)
        XCTAssertEqual(legacy.data, record(origin: originA.value, token: tokenA))
        retired.failRead = false
        v2.data = record(origin: originA.value, token: tokenB)
        forgotten.failRead = true
        let store = registry.credentials(for: originA)
        XCTAssertEqual(store.readOutcome(origin: originA.value), .unavailable)
        XCTAssertEqual(v2.data, record(origin: originA.value, token: tokenB))
        forgotten.failRead = false
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenB)
    }

    func testRepairFailsClosedWhenLegacyCanBeNeitherRetiredNorDeleted() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let retired = factory[ServerRegistry.retiredAccount(for: originA)]
        legacy.data = record(origin: originA.value, token: tokenA)
        legacy.failRemove = true
        retired.failWrite = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        let store = registry.credentials(for: originA)
        XCTAssertFalse(store.remember(origin: originA.value, token: tokenB, expiresAt: expires))
        XCTAssertNil(v2.data)
        XCTAssertNotEqual(store.read(origin: originA.value)?.token, tokenB)
        retired.failWrite = false
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenB, expiresAt: expires))
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenB)
        v2.failRead = true
        XCTAssertNil(ServerRegistry(storage: storage, vaults: factory, now: now).credentials(for: originA).read(origin: originA.value))
    }

    func testDisconnectReportsLocalErasureSeparatelyFromRemoteRevocation() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        let store = registry.credentials(for: originA)
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let forgotten = factory[ServerRegistry.forgottenAccount(for: originA)]
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: expires))

        v2.failRemove = true
        forgotten.failWrite = true
        let failed = store.retire(origin: originA.value, token: tokenA)
        XCTAssertEqual(failed, .failed)
        XCTAssertNil(store.read(origin: originA.value))
        let revokedOnly = DisconnectReport(remote: .revoked, local: failed)
        XCTAssertFalse(revokedOnly.localErasureConfirmed)
        XCTAssertFalse(revokedOnly.message.contains("revoked and removed"))
        XCTAssertTrue(revokedOnly.message.contains("revoked"))
        XCTAssertTrue(revokedOnly.message.contains("could not remove"))
        let endedOnly = DisconnectReport(remote: .alreadyEnded, local: failed)
        XCTAssertFalse(endedOnly.localErasureConfirmed)
        XCTAssertFalse(endedOnly.message.contains("was removed"))
        XCTAssertTrue(endedOnly.message.contains("could not remove"))

        forgotten.failWrite = false
        let hidden = store.retire(origin: originA.value, token: tokenA)
        XCTAssertEqual(hidden, .failed)
        XCTAssertNil(store.read(origin: originA.value))
        XCTAssertNotNil(v2.data)
        XCTAssertFalse(DisconnectReport(remote: .revoked, local: hidden).localErasureConfirmed)

        v2.failRemove = false
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: expires))
        XCTAssertEqual(store.retire(origin: originA.value, token: tokenB), .superseded)
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenA)
        XCTAssertEqual(store.retire(origin: originA.value, token: nil), .notSaved)
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenA)
        v2.failRead = true
        XCTAssertEqual(store.retire(origin: originA.value, token: tokenA), .failed)
        XCTAssertNotNil(v2.data)
        v2.failRead = false
        let erased = store.retire(origin: originA.value, token: tokenA)
        XCTAssertEqual(erased, .erased)
        XCTAssertNil(v2.data)
        XCTAssertEqual(store.retire(origin: originA.value, token: tokenA), .notSaved)
        let complete = DisconnectReport(remote: .revoked, local: erased)
        XCTAssertTrue(complete.localErasureConfirmed)
        XCTAssertEqual(complete.message, "This device was disconnected. Its sign-in was revoked and removed.")
        XCTAssertEqual(DisconnectReport(remote: .alreadyEnded, local: .notSaved).message,
                       "This device’s sign-in had already ended. Its saved sign-in was removed.")
    }

    func testDisconnectAfterFailedSessionOnlyRepairErasesTheEarlierSignIn() throws {
        for remember in [false, true] {
            for storageRecovers in [true, false] {
                let label = "remember=\(remember) storageRecovers=\(storageRecovers)"
                let storage = MemoryKeyValueStorage()
                let factory = TestVaultFactory()
                let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
                XCTAssertTrue(registry.add(originA))
                let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
                let forgotten = factory[ServerRegistry.forgottenAccount(for: originA)]
                XCTAssertTrue(registry.credentials(for: originA).remember(origin: originA.value, token: tokenA, expiresAt: expires))

                v2.failRemove = true
                v2.failWrite = true
                forgotten.failWrite = true
                let pairing = registry.credentials(for: originA)
                if remember {
                    XCTAssertFalse(pairing.remember(origin: originA.value, token: tokenB, expiresAt: expires), label)
                } else {
                    XCTAssertFalse(pairing.forgetForVisit(token: tokenB), label)
                }
                XCTAssertNil(pairing.read(origin: originA.value), label)
                XCTAssertNotNil(v2.data, label)

                v2.failRemove = !storageRecovers
                v2.failWrite = !storageRecovers
                forgotten.failWrite = !storageRecovers
                var erasure = DisconnectErasure()
                var report = erasure.begin(origin: originA, token: tokenB, remote: .revoked, registry: registry)
                if !storageRecovers {
                    XCTAssertEqual(report.local, .failed, label)
                    XCTAssertTrue(erasure.isPending, label)
                    XCTAssertFalse(report.message.contains("revoked and removed"), label)
                    v2.failRemove = false
                    forgotten.failWrite = false
                    report = try XCTUnwrap(erasure.retry(registry: registry))
                }
                XCTAssertEqual(report.local, .erased, label)
                XCTAssertFalse(erasure.isPending, label)
                XCTAssertNil(v2.data, label)
                let coldLaunch = ServerRegistry(storage: storage, vaults: factory, now: now)
                XCTAssertNil(coldLaunch.credentials(for: originA).read(origin: originA.value), label)
            }
        }
    }

    func testDisconnectAfterFailedSessionOnlyRepairErasesAnEarlierLegacySignIn() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let retired = factory[ServerRegistry.retiredAccount(for: originA)]
        legacy.data = record(origin: originA.value, token: tokenA)
        legacy.failRemove = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        retired.failWrite = true
        XCTAssertFalse(registry.credentials(for: originA).forgetForVisit(token: tokenB))
        XCTAssertNil(registry.credentials(for: originA).read(origin: originA.value))
        XCTAssertNotNil(legacy.data)

        legacy.failRemove = false
        retired.failWrite = false
        XCTAssertEqual(registry.credentials(for: originA).retire(origin: originA.value, token: tokenB), .erased)
        XCTAssertNil(legacy.data)
        let coldLaunch = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(coldLaunch.credentials(for: originA).read(origin: originA.value))
    }

    func testColdLaunchBeforeRetryNeverRestoresTheSignInAwaitingErasure() throws {
        for remember in [false, true] {
            let label = "remember=\(remember)"
            let storage = MemoryKeyValueStorage()
            let factory = TestVaultFactory()
            let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
            XCTAssertTrue(registry.add(originA))
            let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
            let forgotten = factory[ServerRegistry.forgottenAccount(for: originA)]
            let key = ServerRegistry.erasureKey(for: originA)
            XCTAssertTrue(registry.credentials(for: originA).remember(origin: originA.value, token: tokenA, expiresAt: expires))
            XCTAssertNil(storage.string(forKey: key), label)

            v2.failRemove = true
            v2.failWrite = true
            forgotten.failWrite = true
            let pairing = registry.credentials(for: originA)
            if remember {
                XCTAssertFalse(pairing.remember(origin: originA.value, token: tokenB, expiresAt: expires), label)
            } else {
                XCTAssertFalse(pairing.forgetForVisit(token: tokenB), label)
            }
            var erasure = DisconnectErasure()
            XCTAssertEqual(erasure.begin(origin: originA, token: tokenB, remote: .revoked, registry: registry).local,
                           .failed, label)

            let stillFailing = ServerRegistry(storage: storage, vaults: factory, now: now)
            XCTAssertEqual(stillFailing.credentials(for: originA).readOutcome(origin: originA.value), .missing, label)
            XCTAssertNotNil(v2.data, label)
            XCTAssertNotNil(storage.string(forKey: key), label)
            XCTAssertFalse(try XCTUnwrap(storage.string(forKey: key)).contains(tokenA), label)

            v2.failRemove = false
            v2.failWrite = false
            forgotten.failWrite = false
            let recovered = ServerRegistry(storage: storage, vaults: factory, now: now)
            XCTAssertNil(v2.data, label)
            XCTAssertNil(storage.string(forKey: key), label)
            XCTAssertNil(recovered.credentials(for: originA).read(origin: originA.value), label)
        }
    }

    func testPendingErasureFinishesOnTheNextReadAndYieldsToANewerSavedSignIn() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let forgotten = factory[ServerRegistry.forgottenAccount(for: originA)]
        let key = ServerRegistry.erasureKey(for: originA)
        let store = registry.credentials(for: originA)
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: expires))

        v2.failRemove = true
        forgotten.failWrite = true
        XCTAssertFalse(store.forget())
        let restarted = ServerRegistry(storage: storage, vaults: factory, now: now)
        v2.failRemove = false
        forgotten.failWrite = false
        XCTAssertNil(restarted.credentials(for: originA).read(origin: originA.value))
        XCTAssertNil(v2.data)
        XCTAssertNil(storage.string(forKey: key))

        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: expires))
        v2.failRemove = true
        forgotten.failWrite = true
        XCTAssertFalse(store.forget())
        v2.failRemove = false
        forgotten.failWrite = false
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenB, expiresAt: expires))
        XCTAssertNil(storage.string(forKey: key))
        let replaced = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertEqual(replaced.credentials(for: originA).read(origin: originA.value)?.token, tokenB)
    }

    func testDisconnectWithUnreadableStorageStaysErasedAcrossLaunch() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let first = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(first.add(originA))
        XCTAssertTrue(first.credentials(for: originA).remember(origin: originA.value, token: tokenA, expiresAt: expires))
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]

        let launched = ServerRegistry(storage: storage, vaults: factory, now: now)
        v2.failRead = true
        v2.failRemove = true
        XCTAssertEqual(launched.credentials(for: originA).retire(origin: originA.value, token: tokenA), .failed)

        v2.failRead = false
        v2.failRemove = false
        let recovered = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(recovered.credentials(for: originA).read(origin: originA.value))
        XCTAssertNil(v2.data)

        XCTAssertTrue(recovered.credentials(for: originA).remember(origin: originA.value, token: tokenB, expiresAt: expires))
        v2.failRead = true
        XCTAssertEqual(recovered.credentials(for: originA).retire(origin: originA.value, token: tokenA), .superseded)
        v2.failRead = false
        XCTAssertNil(storage.string(forKey: ServerRegistry.erasureKey(for: originA)))
        XCTAssertEqual(recovered.credentials(for: originA).read(origin: originA.value)?.token, tokenB)
    }

    func testColdLaunchNeverMigratesALegacySignInAwaitingErasure() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let retired = factory[ServerRegistry.retiredAccount(for: originA)]
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let key = ServerRegistry.erasureKey(for: originA)
        legacy.data = record(origin: originA.value, token: tokenA)
        legacy.failRemove = true
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        retired.failWrite = true
        XCTAssertFalse(registry.credentials(for: originA).forgetForVisit(token: tokenB))

        let stillFailing = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(stillFailing.credentials(for: originA).read(origin: originA.value))
        XCTAssertNil(v2.data)
        XCTAssertNotNil(legacy.data)
        XCTAssertNotNil(storage.string(forKey: key))

        legacy.failRemove = false
        retired.failWrite = false
        let recovered = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNil(legacy.data)
        XCTAssertNil(v2.data)
        XCTAssertNil(storage.string(forKey: key))
        XCTAssertNil(recovered.credentials(for: originA).read(origin: originA.value))
    }

    func testLateSessionOnlyRetirementKeepsANewerReplacement() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        let store = registry.credentials(for: originA)
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        let tokenC = String(repeating: "c", count: 64)
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: expires))
        v2.failRemove = true
        factory[ServerRegistry.forgottenAccount(for: originA)].failWrite = true
        XCTAssertFalse(store.forgetForVisit(token: tokenB))

        v2.failRemove = false
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenC, expiresAt: expires))
        XCTAssertEqual(registry.credentials(for: originA).retire(origin: originA.value, token: tokenB), .superseded)
        XCTAssertEqual(store.read(origin: originA.value)?.token, tokenC)
    }

    func testConfirmedRevocationHoldsItsOwnRetryIdentityUntilErasureSucceeds() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        XCTAssertTrue(registry.credentials(for: originA).remember(origin: originA.value, token: tokenA, expiresAt: expires))

        var erasure = DisconnectErasure()
        XCTAssertFalse(erasure.isPending)
        XCTAssertNil(erasure.retry(registry: registry))

        v2.failRemove = true
        let first = erasure.begin(origin: originA, token: tokenA, remote: .revoked, registry: registry)
        XCTAssertEqual(first, DisconnectReport(remote: .revoked, local: .failed))
        XCTAssertTrue(erasure.isPending)
        let second = try XCTUnwrap(erasure.retry(registry: registry))
        XCTAssertEqual(second, DisconnectReport(remote: .revoked, local: .failed))
        XCTAssertTrue(erasure.isPending)

        v2.failRemove = false
        let third = try XCTUnwrap(erasure.retry(registry: registry))
        XCTAssertEqual(third, DisconnectReport(remote: .revoked, local: .erased))
        XCTAssertFalse(erasure.isPending)
        XCTAssertNil(erasure.retry(registry: registry))
        XCTAssertNil(v2.data)
    }

    func testRepeatedDisconnectRetryInspectsHiddenV2RecordUntilDeleted() throws {
        let storage = MemoryKeyValueStorage()
        let factory = TestVaultFactory()
        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertTrue(registry.add(originA))
        let store = registry.credentials(for: originA)
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        XCTAssertTrue(store.remember(origin: originA.value, token: tokenA, expiresAt: expires))

        v2.failRemove = true
        let first = store.retire(origin: originA.value, token: tokenA)
        XCTAssertEqual(first, .failed)
        XCTAssertNil(store.read(origin: originA.value))
        XCTAssertNotNil(v2.data)
        let attemptsAfterFirst = v2.removeAttempts

        let second = store.retire(origin: originA.value, token: tokenA)
        XCTAssertEqual(second, .failed)
        XCTAssertGreaterThan(v2.removeAttempts, attemptsAfterFirst)
        XCTAssertNotNil(v2.data)
        XCTAssertFalse(DisconnectReport(remote: .revoked, local: second).localErasureConfirmed)

        v2.failRemove = false
        let third = store.retire(origin: originA.value, token: tokenA)
        XCTAssertEqual(third, .erased)
        XCTAssertNil(v2.data)
        XCTAssertEqual(store.retire(origin: originA.value, token: tokenA), .notSaved)
    }

    func testMigrationKeepsVerifiedV2WhenLegacyVerificationReadIsUnavailable() throws {
        let storage = MemoryKeyValueStorage([ServerRegistry.legacyOriginKey: originA.value])
        let factory = TestVaultFactory()
        let legacy = factory[ServerRegistry.legacyAccount]
        let v2 = factory[ServerRegistry.credentialAccount(for: originA)]
        legacy.data = record(origin: originA.value, token: tokenA)
        legacy.failReadAfterRemove = true

        let registry = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertNotNil(registry.storageWarning)
        XCTAssertEqual(v2.data, record(origin: originA.value, token: tokenA))
        XCTAssertNil(legacy.data)

        legacy.failRead = false
        let reloaded = ServerRegistry(storage: storage, vaults: factory, now: now)
        XCTAssertEqual(reloaded.credentials(for: originA).read(origin: originA.value)?.token, tokenA)
    }
}
