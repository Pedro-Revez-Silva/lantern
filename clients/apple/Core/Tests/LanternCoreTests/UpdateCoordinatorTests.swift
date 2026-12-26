import Foundation
@testable import LanternCore
import Observation
import XCTest

private final class Latch: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    private func park(_ continuation: CheckedContinuation<Void, Never>) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if opened { return false }
        waiters.append(continuation)
        return true
    }

    func wait() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            if !park(continuation) { continuation.resume() }
        }
    }

    func release() {
        lock.lock()
        opened = true
        let pending = waiters
        waiters = []
        lock.unlock()
        pending.forEach { $0.resume() }
    }
}

private final class FakeDistribution: DistributionTransport, @unchecked Sendable {
    struct Request: Equatable {
        let method: String
        let path: String
    }

    typealias Reply = @Sendable () async throws -> JSONValue

    private let lock = NSLock()
    private var sent: [Request] = []
    private var replies: [String: Reply] = [:]

    func on(_ method: String, _ path: String, _ reply: @escaping Reply) {
        lock.lock()
        replies["\(method) \(path)"] = reply
        lock.unlock()
    }

    var requests: [Request] {
        lock.lock()
        defer { lock.unlock() }
        return sent
    }

    func count(_ method: String, _ path: String) -> Int {
        requests.filter { $0.method == method && $0.path == path }.count
    }

    private func record(_ method: String, _ path: String) -> Reply? {
        lock.lock()
        defer { lock.unlock() }
        sent.append(Request(method: method, path: path))
        return replies["\(method) \(path)"]
    }

    func distributionJSON(path: String, method: String, body: JSONValue?, profile: String?) async throws -> JSONValue {
        guard let reply = record(method, path) else {
            throw LanternError.api(status: 500, message: "No scripted reply.", code: nil)
        }
        return try await reply()
    }
}

@MainActor
private final class UpdateSession {
    nonisolated static let releasePath = "apple-app/release"
    nonisolated static let ticketPath = "apple-app/install-ticket"
    nonisolated static let grantsPath = "apple-app/altstore-grants"

    let origin = try! ServerOrigin.parse("https://lantern.example.net", allowLocalCleartext: false).get()
    let token = String(repeating: "c", count: 64)
    let transport = FakeDistribution()
    var bootstrap: Bootstrap?
    var profileId: String? = "p1"
    var visitID = 1
    var generation = 1
    var eligible = true
    var now = 0.0
    var opened: [URL] = []
    var openResult = true
    var authFailures = 0
    private(set) var coordinator: UpdateCoordinator!

    init(sideload: Bool, demo: JSONValue? = false) {
        bootstrap = Self.bootstrap(demo: demo)
        let context = UpdateBuildContext(
            bundleIdentifier: sideload ? "com.example.resigned" : AppleRelease.bundleIdentifier,
            originalBundleIdentifier: sideload ? AppleRelease.bundleIdentifier : nil,
            buildNumber: 8,
            distributionKind: sideload ? .sideload : .adhoc,
            osVersion: OSVersionTuple(major: 17, minor: 4),
            isReSigned: sideload,
            trustedHome: origin,
            isDebug: false,
            isConfigured: true
        )
        coordinator = UpdateCoordinator(
            context: context,
            connection: { [unowned self] in
                UpdateConnection(http: transport, origin: origin, token: token, profileId: profileId, visitID: visitID,
                                 generation: generation, isDemo: Bootstrap.restrictsUpdates(bootstrap))
            },
            eligibility: { [unowned self] in eligible },
            clock: { [unowned self] in now },
            sleeper: { _ in try? await Task.sleep(for: .seconds(3600)) },
            opener: { [unowned self] url, done in
                opened.append(url)
                done(openResult)
            },
            authFailure: { [unowned self] _, _, _, _, _, _ in authFailures += 1 }
        )
    }

    nonisolated static func bootstrap(demo: JSONValue?) -> Bootstrap { UpdateSessionFixtures.bootstrap(demo: demo) }

    nonisolated static func release(sideload: Bool, minOS: String = "17.0") -> JSONValue {
        let name = sideload ? "release-sideload" : "release"
        let value = try! JSON.parse(Fixture.data(name, subdirectory: "Fixtures/apple"))
        return value.setting(["minOSVersion"], .string(minOS))
    }

    nonisolated static let ticket: JSONValue = .object(JSONObject([
        ("buildNumber", 9), ("sha256", .string(String(repeating: "a", count: 64))),
        ("manifestPath", "/api/apple-app/manifest/AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8.plist"),
        ("expiresAt", 1_800_000_000_000),
    ]))

    nonisolated static let grant: JSONValue = .object(JSONObject([
        ("id", .string(String(repeating: "b", count: 32))),
        ("sourcePath", "/api/apple-app/altstore/AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8.json"),
        ("expiresAt", 1_800_000_000_000), ("buildNumber", 9), ("sha256", .string(String(repeating: "a", count: 64))),
    ]))

    nonisolated static let noGrants: JSONValue = .object(JSONObject([("items", .array([]))]))

    func adoptRecovery(_ refreshed: Bootstrap) -> AccessRecovery {
        let recovery = AccessRecovery.resolve(current: bootstrap, refreshed: refreshed, activeProfileId: profileId)
        if case let .keepProfile(adopt, updatePolicyChanged) = recovery {
            bootstrap = adopt
            if updatePolicyChanged { coordinator.clear() }
            coordinator.refresh()
        }
        return recovery
    }

    func quiesce() async {
        for _ in 0 ..< 5 {
            for _ in 0 ..< 20 { await Task.yield() }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    func until(_ condition: @MainActor () -> Bool) async -> Bool {
        for _ in 0 ..< 500 {
            if condition() { return true }
            await Task.yield()
            try? await Task.sleep(for: .milliseconds(5))
        }
        return condition()
    }

    func reachCompatible(sideload: Bool) async throws -> AppleRelease {
        let reply = Self.release(sideload: sideload)
        transport.on("GET", Self.releasePath) { reply }
        transport.on("GET", Self.grantsPath) { Self.noGrants }
        coordinator.refresh()
        _ = await until { if case .compatible = self.coordinator.state { return true } else { return false } }
        guard case let .compatible(release) = coordinator.state else {
            throw LanternError.refused("The coordinator never reviewed a compatible release.")
        }
        return release
    }

    func onNextStateChange(_ react: @escaping @MainActor () -> Void) {
        withObservationTracking {
            _ = coordinator.state
        } onChange: {
            MainActor.assumeIsolated { react() }
        }
    }
}

final class UpdateCoordinatorTests: XCTestCase {
    @MainActor
    func testInstallIssuesOneTicketAndHandsOffOnce() async throws {
        let session = UpdateSession(sideload: false)
        defer { session.coordinator.clear() }
        let release = try await session.reachCompatible(sideload: false)
        session.transport.on("POST", UpdateSession.ticketPath) { UpdateSession.ticket }
        session.coordinator.installUpdate()
        XCTAssertTrue(session.coordinator.isWorking)
        let finished = await session.until { !session.coordinator.isWorking }
        XCTAssertTrue(finished)
        XCTAssertEqual(session.transport.count("POST", UpdateSession.ticketPath), 1)
        XCTAssertEqual(session.opened.count, 1)
        XCTAssertTrue(try XCTUnwrap(session.opened.first).absoluteString.hasPrefix(AppleInstallLink.manifestPrefix))
        XCTAssertEqual(session.coordinator.state, .handingOff(release))
        XCTAssertEqual(session.coordinator.handoffMessage, "Finish installing in iOS.")
    }

    @MainActor
    func testCancellationAtTheHandoffTransitionNeverReachesTheOpener() async throws {
        let session = UpdateSession(sideload: false)
        defer { session.coordinator.clear() }
        let release = try await session.reachCompatible(sideload: false)
        let issuance = Latch()
        session.transport.on("POST", UpdateSession.ticketPath) {
            await issuance.wait()
            return UpdateSession.ticket
        }
        session.coordinator.installUpdate()
        let posted = await session.until { session.transport.count("POST", UpdateSession.ticketPath) == 1 }
        XCTAssertTrue(posted)
        XCTAssertEqual(session.coordinator.state, .compatible(release))
        var cancelled = false
        session.onNextStateChange {
            cancelled = true
            session.coordinator.cancelPendingActions()
        }
        issuance.release()
        let observed = await session.until { cancelled }
        XCTAssertTrue(observed)
        await session.quiesce()
        XCTAssertEqual(session.opened.count, 0)
        XCTAssertEqual(session.coordinator.state, .compatible(release))
        XCTAssertNil(session.coordinator.handoffMessage)
        XCTAssertFalse(session.coordinator.isWorking)
    }

    @MainActor
    func testCancellationQueuedOnTheHandoffTransitionIsNeverFollowedByAnOpen() async throws {
        for sideload in [false, true] {
            let session = UpdateSession(sideload: sideload)
            defer { session.coordinator.clear() }
            _ = try await session.reachCompatible(sideload: sideload)
            let issuance = Latch()
            let path = sideload ? UpdateSession.grantsPath : UpdateSession.ticketPath
            session.transport.on("POST", path) {
                await issuance.wait()
                return sideload ? UpdateSession.grant : UpdateSession.ticket
            }
            if sideload { session.coordinator.enrollStore(.sideStore) } else { session.coordinator.installUpdate() }
            let posted = await session.until { session.transport.count("POST", path) == 1 }
            XCTAssertTrue(posted)
            var opensAtCancellation: Int?
            session.onNextStateChange {
                Task { @MainActor in
                    opensAtCancellation = session.opened.count
                    session.coordinator.cancelPendingActions()
                }
            }
            issuance.release()
            let observed = await session.until { opensAtCancellation != nil }
            XCTAssertTrue(observed)
            await session.quiesce()
            XCTAssertEqual(session.opened.count, opensAtCancellation, "sideload=\(sideload)")
            XCTAssertFalse(session.coordinator.isWorking)
        }
    }

    @MainActor
    func testCancellationOrIdentityLossDuringIssuanceNeverOpens() async throws {
        let losses: [(String, @MainActor (UpdateSession) -> Void)] = [
            ("cancel", { $0.coordinator.cancelPendingActions() }),
            ("later", { $0.coordinator.later() }),
            ("visit", { $0.visitID += 1 }),
            ("profile", { $0.profileId = "p2" }),
            ("generation", { $0.generation += 1 }),
            ("eligibility", { $0.eligible = false }),
            ("demo", { $0.bootstrap = UpdateSession.bootstrap(demo: true) }),
            ("clear", { $0.coordinator.clear() }),
        ]
        for sideload in [false, true] {
            for (name, lose) in losses {
                let session = UpdateSession(sideload: sideload)
                defer { session.coordinator.clear() }
                _ = try await session.reachCompatible(sideload: sideload)
                let issuance = Latch()
                let path = sideload ? UpdateSession.grantsPath : UpdateSession.ticketPath
                session.transport.on("POST", path) {
                    await issuance.wait()
                    return sideload ? UpdateSession.grant : UpdateSession.ticket
                }
                if sideload { session.coordinator.enrollStore(.sideStore) } else { session.coordinator.installUpdate() }
                let posted = await session.until { session.transport.count("POST", path) == 1 }
                XCTAssertTrue(posted, name)
                lose(session)
                issuance.release()
                await session.quiesce()
                XCTAssertEqual(session.opened.count, 0, "\(name) sideload=\(sideload)")
                if case .handingOff = session.coordinator.state { XCTFail("\(name) sideload=\(sideload) reached handoff") }
            }
        }
    }

    @MainActor
    func testQueuedActionsAreGatedBeforeTheirFirstRequest() async throws {
        let losses: [(String, @MainActor (UpdateSession) -> Void)] = [
            ("cancel", { $0.coordinator.cancelPendingActions() }),
            ("later", { $0.coordinator.later() }),
            ("visit", { $0.visitID += 1 }),
            ("profile", { $0.profileId = "p2" }),
            ("eligibility", { $0.eligible = false }),
            ("demo", { $0.bootstrap = UpdateSession.bootstrap(demo: true) }),
        ]
        for (name, lose) in losses {
            let enroll = UpdateSession(sideload: true)
            defer { enroll.coordinator.clear() }
            _ = try await enroll.reachCompatible(sideload: true)
            enroll.transport.on("POST", UpdateSession.grantsPath) { UpdateSession.grant }
            let before = enroll.transport.requests
            enroll.coordinator.enrollStore(.sideStore)
            lose(enroll)
            await enroll.quiesce()
            XCTAssertEqual(enroll.transport.count("POST", UpdateSession.grantsPath), 0, name)
            XCTAssertEqual(enroll.transport.requests, before, name)
            XCTAssertEqual(enroll.opened.count, 0, name)

            let install = UpdateSession(sideload: false)
            defer { install.coordinator.clear() }
            _ = try await install.reachCompatible(sideload: false)
            install.transport.on("POST", UpdateSession.ticketPath) { UpdateSession.ticket }
            install.now = 301
            let installBefore = install.transport.requests
            install.coordinator.installUpdate()
            lose(install)
            await install.quiesce()
            XCTAssertEqual(install.transport.requests, installBefore, name)
            XCTAssertEqual(install.opened.count, 0, name)

            let revoke = UpdateSession(sideload: true)
            defer { revoke.coordinator.clear() }
            _ = try await revoke.reachCompatible(sideload: true)
            let summary = try StoreGrantSummary.read(.object(JSONObject([
                ("id", .string(String(repeating: "b", count: 32))), ("createdAt", 1_700_000_000_000),
                ("expiresAt", 1_800_000_000_000),
            ])))
            let revokePath = "apple-app/altstore-grants/\(summary.id)"
            revoke.transport.on("DELETE", revokePath) { .object(JSONObject([("ok", true)])) }
            revoke.coordinator.revokeGrant(summary)
            lose(revoke)
            await revoke.quiesce()
            XCTAssertEqual(revoke.transport.count("DELETE", revokePath), 0, name)
        }
    }

    @MainActor
    func testEnrollStoreIssuesOneGrantAndOpensTheStoreOnce() async throws {
        let session = UpdateSession(sideload: true)
        defer { session.coordinator.clear() }
        let release = try await session.reachCompatible(sideload: true)
        session.transport.on("POST", UpdateSession.grantsPath) { UpdateSession.grant }
        session.now = 300
        session.coordinator.enrollStore(.sideStore)
        let finished = await session.until { !session.coordinator.isWorking }
        XCTAssertTrue(finished)
        XCTAssertEqual(session.transport.count("GET", UpdateSession.releasePath), 1)
        XCTAssertEqual(session.transport.count("POST", UpdateSession.grantsPath), 1)
        XCTAssertEqual(session.opened.count, 1)
        XCTAssertTrue(try XCTUnwrap(session.opened.first).absoluteString.hasPrefix(AppleStoreLink.sideStore.urlPrefix))
        XCTAssertEqual(session.coordinator.state, .handingOff(release))
    }

    @MainActor
    func testStaleReleaseOnEnrollStoreIsFullyRedecidedBeforeAnyGrantRequest() async throws {
        let session = UpdateSession(sideload: true)
        defer { session.coordinator.clear() }
        let reviewed = try await session.reachCompatible(sideload: true)
        let changed = UpdateSession.release(sideload: true, minOS: "99.0")
        session.transport.on("GET", UpdateSession.releasePath) { changed }
        session.transport.on("POST", UpdateSession.grantsPath) { UpdateSession.grant }
        session.now = 301
        session.coordinator.enrollStore(.sideStore)
        let finished = await session.until { !session.coordinator.isWorking }
        XCTAssertTrue(finished)
        let updated = try AppleRelease.read(changed, expectedHome: session.origin)
        XCTAssertEqual(updated.sha256, reviewed.sha256)
        XCTAssertEqual(updated.buildNumber, reviewed.buildNumber)
        XCTAssertNotEqual(updated, reviewed)
        XCTAssertEqual(session.transport.count("GET", UpdateSession.releasePath), 2)
        XCTAssertEqual(session.transport.count("POST", UpdateSession.grantsPath), 0)
        XCTAssertEqual(session.opened.count, 0)
        XCTAssertEqual(session.coordinator.state, .requiresNewerOS(updated))
        XCTAssertEqual(session.coordinator.actionMessage, "The available update changed. Review the new version and try again.")

        let unchanged = UpdateSession(sideload: true)
        defer { unchanged.coordinator.clear() }
        let same = try await unchanged.reachCompatible(sideload: true)
        unchanged.transport.on("POST", UpdateSession.grantsPath) { UpdateSession.grant }
        unchanged.now = 301
        unchanged.coordinator.enrollStore(.altStoreClassic)
        let completed = await unchanged.until { !unchanged.coordinator.isWorking }
        XCTAssertTrue(completed)
        XCTAssertEqual(unchanged.transport.count("GET", UpdateSession.releasePath), 2)
        XCTAssertEqual(unchanged.transport.count("POST", UpdateSession.grantsPath), 1)
        XCTAssertEqual(unchanged.opened.count, 1)
        XCTAssertEqual(unchanged.coordinator.state, .handingOff(same))

        let unavailable = UpdateSession(sideload: true)
        defer { unavailable.coordinator.clear() }
        _ = try await unavailable.reachCompatible(sideload: true)
        unavailable.transport.on("GET", UpdateSession.releasePath) {
            throw LanternError.api(status: 404, message: "No release.", code: nil)
        }
        unavailable.transport.on("POST", UpdateSession.grantsPath) { UpdateSession.grant }
        unavailable.now = 301
        unavailable.coordinator.enrollStore(.sideStore)
        let ended = await unavailable.until { !unavailable.coordinator.isWorking }
        XCTAssertTrue(ended)
        XCTAssertEqual(unavailable.transport.count("POST", UpdateSession.grantsPath), 0)
        XCTAssertEqual(unavailable.opened.count, 0)
        XCTAssertEqual(unavailable.coordinator.state, .unavailable)
    }

    @MainActor
    func testStaleReleaseOnInstallIsFullyRedecidedBeforeAnyTicketRequest() async throws {
        let session = UpdateSession(sideload: false)
        defer { session.coordinator.clear() }
        _ = try await session.reachCompatible(sideload: false)
        let changed = UpdateSession.release(sideload: false, minOS: "99.0")
        session.transport.on("GET", UpdateSession.releasePath) { changed }
        session.transport.on("POST", UpdateSession.ticketPath) { UpdateSession.ticket }
        session.now = 301
        session.coordinator.installUpdate()
        let finished = await session.until { !session.coordinator.isWorking }
        XCTAssertTrue(finished)
        XCTAssertEqual(session.transport.count("POST", UpdateSession.ticketPath), 0)
        XCTAssertEqual(session.opened.count, 0)
        XCTAssertEqual(session.coordinator.state, .requiresNewerOS(try AppleRelease.read(changed, expectedHome: session.origin)))
    }

    @MainActor
    func testSameProfileRecoveryAdoptsDemoPolicyAndDiscardsAPendingCheck() async throws {
        let refreshedPolicies: [(String, JSONValue?)] = [
            ("true", true), ("absent", nil), ("string", "no"), ("number", 0), ("null", .null),
        ]
        for (name, demo) in refreshedPolicies {
            let session = UpdateSession(sideload: false)
            defer { session.coordinator.clear() }
            XCTAssertFalse(Bootstrap.restrictsUpdates(session.bootstrap))
            let pending = Latch()
            let reply = UpdateSession.release(sideload: false)
            session.transport.on("GET", UpdateSession.releasePath) {
                await pending.wait()
                return reply
            }
            session.coordinator.refresh()
            XCTAssertEqual(session.coordinator.state, .checking, name)
            let asked = await session.until { session.transport.count("GET", UpdateSession.releasePath) == 1 }
            XCTAssertTrue(asked, name)

            let recovery = session.adoptRecovery(UpdateSession.bootstrap(demo: demo))
            guard case let .keepProfile(adopted, updatePolicyChanged) = recovery else { return XCTFail(name) }
            XCTAssertTrue(updatePolicyChanged, name)
            XCTAssertTrue(adopted.demoMode, name)
            XCTAssertTrue(Bootstrap.restrictsUpdates(session.bootstrap), name)
            XCTAssertEqual(session.coordinator.state, .idle, name)

            pending.release()
            await session.quiesce()
            XCTAssertEqual(session.coordinator.state, .idle, name)
            XCTAssertNil(session.coordinator.lastRelease, name)
            XCTAssertNil(session.coordinator.bannerRelease, name)
            session.coordinator.checkForUpdates()
            session.coordinator.installUpdate()
            session.coordinator.enrollStore(.sideStore)
            session.coordinator.openWebSettings()
            await session.quiesce()
            XCTAssertEqual(session.transport.requests.count, 1, name)
            XCTAssertEqual(session.opened.count, 0, name)
            XCTAssertEqual(session.coordinator.actionMessage, "Updates are not available in demo mode.", name)
        }
    }

    @MainActor
    func testSameProfileRecoveryAdoptsDemoPolicyAndDiscardsAPendingGrantOrTicket() async throws {
        let refreshedPolicies: [(String, JSONValue?)] = [("true", true), ("absent", nil), ("string", "yes")]
        for sideload in [true, false] {
            for (name, demo) in refreshedPolicies {
                let session = UpdateSession(sideload: sideload)
                defer { session.coordinator.clear() }
                _ = try await session.reachCompatible(sideload: sideload)
                let issuance = Latch()
                let path = sideload ? UpdateSession.grantsPath : UpdateSession.ticketPath
                session.transport.on("POST", path) {
                    await issuance.wait()
                    return sideload ? UpdateSession.grant : UpdateSession.ticket
                }
                if sideload { session.coordinator.enrollStore(.sideStore) } else { session.coordinator.installUpdate() }
                let posted = await session.until { session.transport.count("POST", path) == 1 }
                XCTAssertTrue(posted, name)
                XCTAssertTrue(session.coordinator.isWorking, name)
                let sentBefore = session.transport.requests

                let recovery = session.adoptRecovery(UpdateSession.bootstrap(demo: demo))
                guard case .keepProfile(_, true) = recovery else { return XCTFail("\(name) sideload=\(sideload)") }
                XCTAssertEqual(session.coordinator.state, .idle, name)
                XCTAssertFalse(session.coordinator.isWorking, name)
                XCTAssertNil(session.coordinator.lastRelease, name)

                issuance.release()
                await session.quiesce()
                XCTAssertEqual(session.opened.count, 0, "\(name) sideload=\(sideload)")
                XCTAssertEqual(session.coordinator.state, .idle, name)
                XCTAssertEqual(session.transport.requests, sentBefore, name)
            }
        }
    }

    @MainActor
    func testDelayedGrantListCannotRestoreARevokedSource() async throws {
        let session = UpdateSession(sideload: true)
        defer { session.coordinator.clear() }
        _ = try await session.reachCompatible(sideload: true)
        let id = String(repeating: "d", count: 32)
        let listed = JSONValue.object(JSONObject([("items", .array([.object(JSONObject([
            ("id", .string(id)), ("createdAt", 1_700_000_000_000), ("expiresAt", 1_800_000_000_000),
        ]))]))]))
        session.transport.on("GET", UpdateSession.grantsPath) { listed }
        await session.coordinator.refreshGrants()
        let summary = try XCTUnwrap(session.coordinator.grants.first)

        let delayed = Latch()
        session.transport.on("GET", UpdateSession.grantsPath) {
            await delayed.wait()
            return listed
        }
        let sentBefore = session.transport.count("GET", UpdateSession.grantsPath)
        let refresh = Task { await session.coordinator.refreshGrants() }
        let asked = await session.until { session.transport.count("GET", UpdateSession.grantsPath) == sentBefore + 1 }
        XCTAssertTrue(asked)

        let revocationPath = "\(UpdateSession.grantsPath)/\(id)"
        session.transport.on("DELETE", revocationPath) { .object(JSONObject([("ok", true)])) }
        session.coordinator.revokeGrant(summary)
        let revoked = await session.until { !session.coordinator.isWorking }
        XCTAssertTrue(revoked)
        XCTAssertEqual(session.transport.count("DELETE", revocationPath), 1)
        XCTAssertEqual(session.coordinator.grants, [])

        delayed.release()
        await refresh.value
        XCTAssertEqual(session.coordinator.grants, [])
        XCTAssertEqual(session.coordinator.grantsMessage, "Source revoked on this server.")
    }

    func testAccessRecoveryResolution() throws {
        let open = UpdateSessionFixtures.bootstrap(demo: false)
        let demo = UpdateSessionFixtures.bootstrap(demo: true)
        let unknown = UpdateSessionFixtures.bootstrap(demo: nil)
        XCTAssertTrue(Bootstrap.restrictsUpdates(nil))
        XCTAssertFalse(Bootstrap.restrictsUpdates(open))
        XCTAssertTrue(Bootstrap.restrictsUpdates(demo))
        XCTAssertTrue(Bootstrap.restrictsUpdates(unknown))
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: open, activeProfileId: "p1"),
                       .keepProfile(adopt: open, updatePolicyChanged: false))
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: demo, activeProfileId: "p1"),
                       .keepProfile(adopt: demo, updatePolicyChanged: true))
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: unknown, activeProfileId: "p1"),
                       .keepProfile(adopt: unknown, updatePolicyChanged: true))
        XCTAssertEqual(AccessRecovery.resolve(current: demo, refreshed: open, activeProfileId: "p1"),
                       .keepProfile(adopt: open, updatePolicyChanged: true))
        XCTAssertEqual(AccessRecovery.resolve(current: demo, refreshed: unknown, activeProfileId: "p1"),
                       .keepProfile(adopt: unknown, updatePolicyChanged: false))
        XCTAssertEqual(AccessRecovery.resolve(current: nil, refreshed: open, activeProfileId: "p1"),
                       .keepProfile(adopt: open, updatePolicyChanged: true))
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: demo, activeProfileId: "p2"), .chooseProfile(adopt: demo))
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: demo, activeProfileId: nil), .chooseProfile(adopt: demo))
        let signedOut = try Bootstrap.read(.object(JSONObject([("profiles", .array([])), ("demo", false)])))
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: signedOut, activeProfileId: "p1"), .signedOut)
        XCTAssertEqual(AccessRecovery.resolve(current: open, refreshed: signedOut, activeProfileId: nil), .signedOut)
    }

    @MainActor
    func testCancelledQueuedCheckBeforeYieldSendsZeroTransportRequests() async throws {
        for (name, demo) in [
            ("true", Optional(JSONValue.bool(true))),
            ("absent", nil),
            ("string", Optional(JSONValue.string("false"))),
            ("number", Optional(JSONValue.number(0))),
        ] {
            let session = UpdateSession(sideload: false)
            let reply = UpdateSession.release(sideload: false)
            session.transport.on("GET", UpdateSession.releasePath) { reply }
            session.coordinator.refresh()
            let recovery = session.adoptRecovery(UpdateSession.bootstrap(demo: demo))
            guard case .keepProfile(_, true) = recovery else { return XCTFail(name) }
            session.coordinator.clear()
            session.coordinator.refresh()
            await session.quiesce()
            XCTAssertEqual(session.transport.requests.count, 0, name)
            XCTAssertEqual(session.coordinator.state, .idle, name)
        }
    }
}

private enum UpdateSessionFixtures {
    static func bootstrap(demo: JSONValue?) -> Bootstrap {
        let profile = JSONValue.object(JSONObject([
            ("id", "p1"), ("accountId", "a1"), ("name", "Viewer"), ("locked", false),
        ]))
        var object = JSONObject([("profiles", .array([profile])), ("activeProfile", profile)])
        if let demo { object["demo"] = demo }
        return try! Bootstrap.read(.object(object))
    }
}
