import Foundation
import Observation

public protocol DistributionTransport: AnyObject, Sendable {
    func distributionJSON(path: String, method: String, body: JSONValue?, profile: String?) async throws -> JSONValue
}

private final class OpenContinuationBox: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Bool, Never>?
    private var result: Bool?

    private func install(_ continuation: CheckedContinuation<Bool, Never>) {
        lock.lock()
        if let result {
            lock.unlock()
            continuation.resume(returning: result)
        } else {
            self.continuation = continuation
            lock.unlock()
        }
    }

    func finish(_ value: Bool) {
        lock.lock()
        if let continuation {
            self.continuation = nil
            if result == nil { result = value }
            lock.unlock()
            continuation.resume(returning: value)
        } else {
            if result == nil { result = value }
            lock.unlock()
        }
    }

    func wait() async -> Bool {
        await withTaskCancellationHandler(operation: {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                install(continuation)
            }
        }, onCancel: {
            finish(false)
        })
    }
}

public struct UpdateConnection {
    public let http: DistributionTransport
    public let origin: ServerOrigin
    public let token: String
    public let profileId: String?
    public let visitID: Int
    public let generation: Int
    public let isDemo: Bool

    public init(http: DistributionTransport, origin: ServerOrigin, token: String, profileId: String?, visitID: Int,
                generation: Int, isDemo: Bool)
    {
        self.http = http
        self.origin = origin
        self.token = token
        self.profileId = profileId
        self.visitID = visitID
        self.generation = generation
        self.isDemo = isDemo
    }
}

public struct UpdateBuildContext {
    public let bundleIdentifier: String
    public let originalBundleIdentifier: String?
    public let buildNumber: Int
    public let distributionKind: AppleDistributionKind?
    public let osVersion: OSVersionTuple
    public let isReSigned: Bool
    public let trustedHome: ServerOrigin?
    public let isDebug: Bool
    public let isConfigured: Bool

    public init(bundleIdentifier: String, originalBundleIdentifier: String?, buildNumber: Int,
                distributionKind: AppleDistributionKind?, osVersion: OSVersionTuple, isReSigned: Bool,
                trustedHome: ServerOrigin?, isDebug: Bool, isConfigured: Bool)
    {
        self.bundleIdentifier = bundleIdentifier
        self.originalBundleIdentifier = originalBundleIdentifier
        self.buildNumber = buildNumber
        self.distributionKind = distributionKind
        self.osVersion = osVersion
        self.isReSigned = isReSigned
        self.trustedHome = trustedHome
        self.isDebug = isDebug
        self.isConfigured = isConfigured
    }

    public var installed: InstalledAppleBuild? {
        guard !bundleIdentifier.isEmpty, buildNumber > 0 else { return nil }
        return InstalledAppleBuild(bundleIdentifier: bundleIdentifier,
                                   originalBundleIdentifier: originalBundleIdentifier,
                                   buildNumber: buildNumber,
                                   distributionKind: distributionKind,
                                   osVersion: osVersion,
                                   isReSigned: isReSigned)
    }

    public static func trustedOrigin(from text: String) -> ServerOrigin? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("$("),
              case let .success(origin) = ServerOrigin.parse(trimmed, allowLocalCleartext: false),
              !origin.isCleartext, origin.scheme == "https", origin.value == trimmed else {
            return nil
        }
        return origin
    }
}

@MainActor
@Observable
public final class UpdateCoordinator {
    public typealias Opener = @MainActor (URL, @escaping @MainActor (Bool) -> Void) -> Void
    public typealias AuthFailure = @MainActor (DistributionTransport, String, Int, Int, String?, String) async -> Void

    public static let metadataFreshness: Double = 300
    public static let handoffTimeout: Double = 10

    public enum State: Equatable {
        case idle
        case checking
        case current
        case compatible(AppleRelease)
        case requiresNewerOS(AppleRelease)
        case wrongChannel
        case unavailable
        case handingOff(AppleRelease)
        case retryable(String)
    }

    public struct ConnectionKey: Equatable {
        public let origin: String
        public let visitID: Int
        public let tokenHash: String
        public let profileId: String?
        public let isDemo: Bool
    }

    private enum FetchResult: Sendable {
        case release(AppleRelease)
        case notFound
        case authFailure
        case releaseChanged
        case timedOut
        case failure(String)
    }

    private struct CheckCapture: @unchecked Sendable {
        let key: ConnectionKey
        let http: DistributionTransport
        let origin: ServerOrigin
        let token: String
        let profileId: String?
        let visitID: Int
        let generation: Int
    }

    public let context: UpdateBuildContext
    public private(set) var state: State = .idle
    public private(set) var lastRelease: AppleRelease?
    public private(set) var dismissedBuild: Int?
    public private(set) var grants: [StoreGrantSummary] = []
    public private(set) var grantsMessage: String?
    public private(set) var actionMessage: String?
    public private(set) var handoffMessage: String?
    public private(set) var isWorking = false

    private var schedule = UpdateSchedule()
    private var clock: () -> Double
    private var sleeper: @Sendable (Double) async -> Void
    private var connectionProvider: () -> UpdateConnection?
    private var eligibilityProvider: () -> Bool
    private var opener: Opener
    private var authFailure: AuthFailure
    private var lastKey: ConnectionKey?
    private var timerTask: Task<Void, Never>?
    private var checkTask: Task<Void, Never>?
    private var actionTask: Task<Void, Never>?
    private var actionNonce = 0
    private var grantsEpoch = 0
    private var eligible = false
    private var metadataFetchedAt: Double?

    public init(context: UpdateBuildContext,
                connection: @escaping () -> UpdateConnection?,
                eligibility: @escaping () -> Bool,
                clock: @escaping () -> Double = { ProcessInfo.processInfo.systemUptime },
                sleeper: @escaping @Sendable (Double) async -> Void = { seconds in
                    try? await Task.sleep(for: .seconds(seconds))
                },
                opener: @escaping Opener,
                authFailure: @escaping AuthFailure = { _, _, _, _, _, _ in })
    {
        self.context = context
        self.connectionProvider = connection
        self.eligibilityProvider = eligibility
        self.clock = clock
        self.sleeper = sleeper
        self.opener = opener
        self.authFailure = authFailure
    }

    public var isConfigured: Bool { context.isConfigured }
    public var trustedHome: ServerOrigin? { context.trustedHome }
    public var trustedHomeText: String? { context.trustedHome?.value }

    public var bannerRelease: AppleRelease? {
        guard context.isConfigured else { return nil }
        switch state {
        case let .compatible(release):
            if dismissedBuild == release.buildNumber { return nil }
            return release
        default:
            return nil
        }
    }

    public var hasStoreCapability: Bool {
        context.distributionKind == .sideload || lastRelease?.distributionKind == .sideload || !grants.isEmpty
    }

    public func refresh() {
        let connection = connectionProvider()
        let key: ConnectionKey? = connection.flatMap { keyFor($0) }
        if key != lastKey {
            cancelWork(resetState: true)
            lastKey = key
        }
        guard context.isConfigured, let connection, accessPolicy(connection).allows(.check),
              eligibilityProvider()
        else {
            let wasChecking = state == .checking
            eligible = false
            stopTimer()
            _ = schedule.setEligible(false, at: clock())
            if wasChecking {
                cancelCheck()
                state = .idle
            }
            return
        }
        eligible = true
        if let action = schedule.setEligible(true, at: clock()) {
            handle(action, connection: connection)
        }
        startTimerIfNeeded()
    }

    private func accessPolicy(_ connection: UpdateConnection) -> UpdateAccessPolicy {
        UpdateAccessPolicy(configured: context.isConfigured, isDebug: context.isDebug, isDemo: connection.isDemo,
                           sameTrustedHome: connection.origin == context.trustedHome)
    }

    public func clear() {
        cancelWork(resetState: true)
        lastKey = nil
        stopTimer()
    }

    private func cancelCheck() {
        checkTask?.cancel()
        checkTask = nil
    }

    private func cancelWork(resetState: Bool) {
        checkTask?.cancel()
        checkTask = nil
        actionTask?.cancel()
        actionTask = nil
        stopTimer()
        actionNonce += 1
        grantsEpoch += 1
        isWorking = false
        if resetState {
            state = .idle
            lastRelease = nil
            dismissedBuild = nil
            grants = []
            grantsMessage = nil
            actionMessage = nil
            handoffMessage = nil
            metadataFetchedAt = nil
            schedule = UpdateSchedule()
        }
    }

    private func stopTimer() {
        timerTask?.cancel()
        timerTask = nil
    }

    private func startTimerIfNeeded() {
        guard eligible, context.isConfigured, timerTask == nil else { return }
        let sleeper = self.sleeper
        timerTask = Task { [weak self] in
            while !Task.isCancelled {
                await sleeper(30)
                guard !Task.isCancelled else { return }
                self?.timerTick()
            }
        }
    }

    private func timerTick() {
        guard eligible, context.isConfigured else { return }
        if let action = schedule.tick(at: clock()) {
            handle(action, connection: connectionProvider())
        }
    }

    private func handle(_ action: UpdateSchedule.Action, connection: UpdateConnection?) {
        switch action {
        case let .check(token, timeout):
            startCheck(token: token, timeout: timeout, connection: connection ?? connectionProvider())
        case let .timedOut(token):
            handleTimeout(token)
        }
    }

    private func handleTimeout(_ token: Int) {
        checkTask?.cancel()
        checkTask = nil
        if state == .checking {
            state = .retryable("Checking for updates timed out. Try again when the connection is available.")
        }
    }

    private func startCheck(token: Int, timeout: Double, connection: UpdateConnection?) {
        guard let connection, accessPolicy(connection).allows(.check) else {
            _ = schedule.complete(token: token, outcome: .failure, at: clock())
            return
        }
        guard let capture = makeCapture(connection) else { return }
        state = .checking
        actionMessage = nil
        handoffMessage = nil
        checkTask?.cancel()
        let sleeper = self.sleeper
        checkTask = Task { [weak self] in
            guard !Task.isCancelled else { return }
            guard let self, self.schedule.inFlight?.token == token,
                  self.matches(capture, requireGeneration: false),
                  let current = self.connectionProvider(),
                  self.accessPolicy(current).allows(.check) else { return }
            let result = await Self.fetchWithTimeout(http: capture.http, originValue: capture.origin.value,
                                                     profileId: capture.profileId, timeout: timeout, sleeper: sleeper)
            guard !Task.isCancelled else { return }
            self.finishCheck(token: token, result: result, capture: capture)
        }
    }

    private func makeCapture(_ connection: UpdateConnection) -> CheckCapture? {
        guard let key = keyFor(connection) else { return nil }
        return CheckCapture(key: key, http: connection.http, origin: connection.origin, token: connection.token,
                            profileId: connection.profileId, visitID: connection.visitID, generation: connection.generation)
    }

    private func keyFor(_ connection: UpdateConnection) -> ConnectionKey? {
        ConnectionKey(origin: connection.origin.value, visitID: connection.visitID,
                      tokenHash: SHA256Hex.digest(connection.token), profileId: connection.profileId,
                      isDemo: connection.isDemo)
    }

    private func matches(_ capture: CheckCapture, requireGeneration: Bool = true) -> Bool {
        guard let connection = connectionProvider(), let key = keyFor(connection) else { return false }
        return key == capture.key && lastKey == capture.key && connection.http === capture.http
            && connection.origin == capture.origin && connection.token == capture.token
            && connection.visitID == capture.visitID && connection.profileId == capture.profileId
            && (!requireGeneration || connection.generation == capture.generation) && !connection.isDemo
    }

    private func finishCheck(token: Int, result: FetchResult, capture: CheckCapture) {
        checkTask = nil
        guard matches(capture, requireGeneration: false) else { return }
        let now = clock()
        let scheduleOutcome: UpdateSchedule.Outcome
        switch result {
        case .release:
            scheduleOutcome = .success
        case .notFound:
            scheduleOutcome = .notFound
        case .releaseChanged, .authFailure, .timedOut, .failure:
            scheduleOutcome = .failure
        }
        guard schedule.complete(token: token, outcome: scheduleOutcome, at: now) else {
            if schedule.inFlight?.token == token, schedule.tick(at: now) == .timedOut(token: token) {
                handleTimeout(token)
            }
            return
        }
        switch result {
        case let .release(release):
            applyDecision(release)
            metadataFetchedAt = now
        case .notFound:
            lastRelease = nil
            state = .unavailable
        case .timedOut:
            state = .retryable("Checking for updates timed out. Try again when the connection is available.")
        case let .failure(message):
            state = .retryable(message)
        case .authFailure:
            state = .retryable("Sign in again to check for updates.")
            let callback = authFailure
            let capture = capture
            Task { await callback(capture.http, capture.token, capture.visitID, capture.generation, capture.profileId, capture.origin.value) }
        case .releaseChanged:
            state = .retryable("The available update changed. Check for updates again.")
        }
    }

    private func applyDecision(_ release: AppleRelease) {
        lastRelease = release
        guard let installed = context.installed else {
            state = .unavailable
            return
        }
        switch AppleUpdateDecision.decide(release: release, installed: installed) {
        case .current:
            state = .current
        case let .compatible(found):
            state = .compatible(found)
        case let .requiresNewerOS(found):
            state = .requiresNewerOS(found)
        case .wrongChannel:
            state = .wrongChannel
        }
    }

    private func currentEligibleConnection() -> UpdateConnection? {
        guard context.isConfigured, !context.isDebug, let connection = connectionProvider(),
              accessPolicy(connection).allows(.check), eligibilityProvider() else {
            return nil
        }
        return connection
    }

    public func checkForUpdates() {
        guard context.isConfigured else {
            state = .unavailable
            actionMessage = "This build has no trusted update source."
            return
        }
        if let current = connectionProvider(), current.isDemo {
            actionMessage = "Updates are not available in demo mode."
            return
        }
        guard let connection = currentEligibleConnection() else {
            if connectionProvider()?.origin != context.trustedHome, let home = context.trustedHome {
                actionMessage = "Updates come from \(home.value). Switch to that server to check."
            } else {
                state = .retryable("Connect to your trusted Lantern server and try again.")
            }
            return
        }
        if lastKey == nil || lastKey != keyFor(connection) {
            cancelWork(resetState: true)
            lastKey = keyFor(connection)
        }
        eligible = true
        if let action = schedule.setEligible(true, at: clock()) {
            handle(action, connection: connection)
        } else if let action = schedule.manual(at: clock()) {
            handle(action, connection: connection)
        }
        startTimerIfNeeded()
    }

    public func later() {
        if case let .compatible(release) = state {
            dismissedBuild = release.buildNumber
        }
        cancelPendingActions()
    }

    public func cancelPendingActions() {
        actionTask?.cancel()
        actionTask = nil
        actionNonce += 1
        grantsEpoch += 1
        isWorking = false
    }

    public func openWebSettings() {
        guard context.isConfigured, !context.isDebug, let connection = connectionProvider(),
              accessPolicy(connection).allows(.openURL),
              let home = context.trustedHome, let url = URL(string: home.value + "/library"), home.owns(url) else { return }
        opener(url) { _ in }
    }

    public func openStore(_ store: AppleStoreLink) {
        guard !isWorking, context.isConfigured, !context.isDebug, let connection = currentEligibleConnection(),
              accessPolicy(connection).allows(.openURL), !grants.isEmpty,
              let url = URL(string: store.openScheme) else { return }
        opener(url) { _ in }
    }

    private func startAction(_ work: @escaping @MainActor (Int) async -> Void) {
        actionTask?.cancel()
        actionTask = nil
        actionNonce += 1
        let nonce = actionNonce
        isWorking = true
        actionMessage = nil
        handoffMessage = nil
        actionTask = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            await work(nonce)
            guard !Task.isCancelled else { return }
            self.finishAction(nonce)
        }
    }

    private func finishAction(_ nonce: Int) {
        guard actionNonce == nonce else { return }
        isWorking = false
        actionTask = nil
    }

    private func stillOwns(_ nonce: Int, _ capture: CheckCapture) -> Bool {
        !Task.isCancelled && nonce == actionNonce && matches(capture) && eligibilityProvider()
    }

    private func reviewedCompatible(_ release: AppleRelease, installed: InstalledAppleBuild, origin: ServerOrigin) -> Bool {
        guard context.isConfigured, !context.isDebug, release.homeServer == origin.value else { return false }
        return AppleUpdateDecision.decide(release: release, installed: installed) == .compatible(release)
    }

    private func mayHandOff(_ release: AppleRelease, capture: CheckCapture, installed: InstalledAppleBuild, nonce: Int,
                            expecting expected: State) -> Bool
    {
        stillOwns(nonce, capture) && reviewedCompatible(release, installed: installed, origin: capture.origin)
            && state == expected
    }

    private func handOff(_ url: URL, release: AppleRelease, capture: CheckCapture, installed: InstalledAppleBuild,
                         nonce: Int, message: String) -> OpenContinuationBox?
    {
        guard mayHandOff(release, capture: capture, installed: installed, nonce: nonce,
                         expecting: .compatible(release)) else { return nil }
        state = .handingOff(release)
        handoffMessage = message
        actionMessage = nil
        guard mayHandOff(release, capture: capture, installed: installed, nonce: nonce,
                         expecting: .handingOff(release)) else {
            if state == .handingOff(release) {
                state = .compatible(release)
                handoffMessage = nil
            }
            return nil
        }
        let box = OpenContinuationBox()
        opener(url) { opened in
            box.finish(opened)
        }
        return box
    }

    private func awaitOpen(_ box: OpenContinuationBox) async -> Bool {
        let sleeper = self.sleeper
        return await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                await box.wait()
            }
            group.addTask {
                await sleeper(Self.handoffTimeout)
                return false
            }
            let first = await group.next() ?? false
            group.cancelAll()
            return first
        }
    }

    private func confirmReviewedRelease(_ release: AppleRelease, capture: CheckCapture, profileId: String,
                                        installed: InstalledAppleBuild, nonce: Int, wasDismissed: Int?) async -> Bool
    {
        guard stillOwns(nonce, capture) else { return false }
        let now = clock()
        if metadataFetchedAt == nil || now - (metadataFetchedAt ?? 0) > Self.metadataFreshness {
            let fresh = await Self.fetchWithTimeout(http: capture.http, originValue: capture.origin.value,
                                                    profileId: profileId, timeout: UpdateSchedule.timeoutInterval,
                                                    sleeper: sleeper)
            guard stillOwns(nonce, capture) else { return false }
            switch fresh {
            case let .release(updated):
                metadataFetchedAt = clock()
                guard updated == release,
                      reviewedCompatible(updated, installed: installed, origin: capture.origin) else {
                    applyDecision(updated)
                    dismissedBuild = wasDismissed == updated.buildNumber ? nil : wasDismissed
                    actionMessage = "The available update changed. Review the new version and try again."
                    return false
                }
            case .notFound:
                state = .unavailable
                return false
            case .authFailure:
                await handleAuthFailure(capture)
                return false
            case .releaseChanged:
                actionMessage = "The available update changed. Check for updates again."
                return false
            case .timedOut:
                state = .retryable("Checking for updates timed out. Try again when the connection is available.")
                return false
            case let .failure(message):
                state = .retryable(message)
                return false
            }
        }
        return mayHandOff(release, capture: capture, installed: installed, nonce: nonce, expecting: .compatible(release))
    }

    public func installUpdate() {
        guard !isWorking, context.isConfigured, !context.isDebug else { return }
        guard let connection = currentEligibleConnection(), let profileId = connection.profileId,
              let installed = context.installed, let capture = makeCapture(connection) else { return }
        guard case let .compatible(release) = state, release.allowsOTA else { return }
        guard reviewedCompatible(release, installed: installed, origin: connection.origin) else {
            applyDecision(release)
            return
        }
        let wasDismissed = dismissedBuild
        dismissedBuild = nil
        startAction { [weak self] nonce in
            await self?.performInstallUpdate(release: release, capture: capture, profileId: profileId, installed: installed,
                                             nonce: nonce, wasDismissed: wasDismissed)
        }
    }

    private func performInstallUpdate(release: AppleRelease, capture: CheckCapture, profileId: String,
                                      installed: InstalledAppleBuild, nonce: Int, wasDismissed: Int?) async
    {
        guard await confirmReviewedRelease(release, capture: capture, profileId: profileId, installed: installed,
                                           nonce: nonce, wasDismissed: wasDismissed) else { return }
        let body = JSONObject([
            ("buildNumber", .number(Double(release.buildNumber))),
            ("sha256", .string(release.sha256)),
        ])
        do {
            let value = try await capture.http.distributionJSON(path: "apple-app/install-ticket", method: "POST",
                                                                body: .object(body), profile: profileId)
            guard stillOwns(nonce, capture) else { return }
            let ticket = try InstallTicket.read(value, release: release)
            guard let url = AppleInstallLink.manifest(ticket: ticket, origin: capture.origin) else {
                throw LanternError.unreadable
            }
            guard let pending = handOff(url, release: release, capture: capture, installed: installed, nonce: nonce,
                                        message: "Finish installing in iOS.") else { return }
            let opened = await awaitOpen(pending)
            guard stillOwns(nonce, capture) else { return }
            if opened {
                state = .handingOff(release)
                handoffMessage = "Finish installing in iOS."
                actionMessage = nil
            } else {
                state = .compatible(release)
                actionMessage = "Lantern could not open the installer. Open web settings to continue."
            }
        } catch let error as LanternError {
            guard stillOwns(nonce, capture) else { return }
            if error.status == 409 && error.code == "apple-release-changed" {
                actionMessage = "The available update changed. Checking again…"
                await refreshAfterConflict(capture: capture, nonce: nonce)
            } else if let status = error.status, status == 401 || status == 403 {
                await handleAuthFailure(capture)
            } else {
                state = .retryable(error.message)
            }
        } catch {
            guard stillOwns(nonce, capture) else { return }
            state = .retryable("Lantern sent an update reply this app cannot read.")
        }
    }

    private func handleAuthFailure(_ capture: CheckCapture) async {
        state = .retryable("Sign in again to check for updates.")
        let callback = authFailure
        await callback(capture.http, capture.token, capture.visitID, capture.generation, capture.profileId, capture.origin.value)
    }

    private func refreshAfterConflict(capture: CheckCapture, nonce: Int) async {
        let result = await Self.fetchWithTimeout(http: capture.http, originValue: capture.origin.value,
                                                 profileId: capture.profileId, timeout: UpdateSchedule.timeoutInterval,
                                                 sleeper: sleeper)
        guard stillOwns(nonce, capture) else { return }
        switch result {
        case let .release(updated):
            metadataFetchedAt = clock()
            applyDecision(updated)
            actionMessage = "The available update changed. Review the new version and try again."
        case .notFound:
            state = .unavailable
            actionMessage = "The update is no longer offered by this server."
        case .authFailure:
            await handleAuthFailure(capture)
        case .timedOut:
            state = .retryable("Checking for updates timed out. Try again when the connection is available.")
        case .releaseChanged:
            actionMessage = "The available update changed. Check for updates again."
        case let .failure(message):
            state = .retryable(message)
        }
    }

    public func enrollStore(_ store: AppleStoreLink) {
        guard !isWorking, context.isConfigured, !context.isDebug else { return }
        guard let connection = currentEligibleConnection(), let profileId = connection.profileId,
              let installed = context.installed, let capture = makeCapture(connection) else { return }
        guard case let .compatible(release) = state, release.distributionKind == .sideload,
              release.altstoreSourcePath == AppleRelease.altstoreTemplate,
              reviewedCompatible(release, installed: installed, origin: connection.origin) else { return }
        let wasDismissed = dismissedBuild
        startAction { [weak self] nonce in
            await self?.performEnrollStore(store, release: release, capture: capture, profileId: profileId,
                                           installed: installed, nonce: nonce, wasDismissed: wasDismissed)
        }
    }

    private func performEnrollStore(_ store: AppleStoreLink, release: AppleRelease, capture: CheckCapture,
                                    profileId: String, installed: InstalledAppleBuild, nonce: Int,
                                    wasDismissed: Int?) async
    {
        guard await confirmReviewedRelease(release, capture: capture, profileId: profileId, installed: installed,
                                           nonce: nonce, wasDismissed: wasDismissed) else { return }
        let body = JSONObject([
            ("buildNumber", .number(Double(release.buildNumber))),
            ("sha256", .string(release.sha256)),
        ])
        do {
            let value = try await capture.http.distributionJSON(path: "apple-app/altstore-grants", method: "POST",
                                                                body: .object(body), profile: profileId)
            guard stillOwns(nonce, capture) else { return }
            let grant = try StoreGrant.read(value, release: release)
            guard let url = AppleInstallLink.source(grant: grant, origin: capture.origin, store: store) else {
                throw LanternError.unreadable
            }
            let message = "Continue adding the source in \(store.displayName)."
            guard let pending = handOff(url, release: release, capture: capture, installed: installed, nonce: nonce,
                                        message: message) else { return }
            let opened = await awaitOpen(pending)
            guard stillOwns(nonce, capture) else { return }
            if opened {
                state = .handingOff(release)
                handoffMessage = message
                actionMessage = nil
            } else {
                state = .compatible(release)
                actionMessage = "Lantern could not open \(store.displayName). Open web settings to continue."
            }
            await refreshGrants()
        } catch let error as LanternError {
            guard stillOwns(nonce, capture) else { return }
            if let status = error.status, status == 401 || status == 403 {
                await handleAuthFailure(capture)
            } else {
                actionMessage = error.message
            }
        } catch {
            guard stillOwns(nonce, capture) else { return }
            actionMessage = "Lantern sent a source reply this app cannot read."
        }
    }

    public func refreshGrants() async {
        guard context.isConfigured, !context.isDebug, let connection = currentEligibleConnection(),
              let profileId = connection.profileId, let capture = makeCapture(connection) else { return }
        grantsEpoch += 1
        let epoch = grantsEpoch
        do {
            let value = try await capture.http.distributionJSON(path: "apple-app/altstore-grants", method: "GET",
                                                                body: nil, profile: profileId)
            let list = try StoreGrantSummary.readList(value)
            guard epoch == grantsEpoch, matches(capture) else { return }
            grants = list
            grantsMessage = nil
        } catch let error as LanternError {
            guard epoch == grantsEpoch, matches(capture) else { return }
            if let status = error.status, status == 401 || status == 403 {
                await handleAuthFailure(capture)
            } else {
                grantsMessage = error.message
            }
        } catch {
            guard epoch == grantsEpoch, matches(capture) else { return }
            grantsMessage = "Lantern sent a source list this app cannot read."
        }
    }

    public func revokeGrant(_ summary: StoreGrantSummary) {
        guard !isWorking, context.isConfigured, !context.isDebug else { return }
        guard let connection = currentEligibleConnection(), let profileId = connection.profileId,
              let capture = makeCapture(connection) else { return }
        startAction { [weak self] nonce in
            await self?.performRevokeGrant(summary, capture: capture, profileId: profileId, nonce: nonce)
        }
    }

    private func performRevokeGrant(_ summary: StoreGrantSummary, capture: CheckCapture, profileId: String,
                                    nonce: Int) async
    {
        guard stillOwns(nonce, capture) else { return }
        do {
            let value = try await capture.http.distributionJSON(path: "apple-app/altstore-grants/\(summary.id)",
                                                                method: "DELETE", body: nil, profile: profileId)
            guard stillOwns(nonce, capture) else { return }
            guard value.objectValue?.bool("ok") == true else { throw LanternError.unreadable }
            grantsEpoch += 1
            grants.removeAll { $0.id == summary.id }
            grantsMessage = "Source revoked on this server."
            actionMessage = nil
        } catch let error as LanternError {
            guard stillOwns(nonce, capture) else { return }
            if let status = error.status, status == 401 || status == 403 {
                await handleAuthFailure(capture)
            } else {
                grantsMessage = error.message
            }
        } catch {
            guard stillOwns(nonce, capture) else { return }
            grantsMessage = "Lantern sent a revocation reply this app cannot read."
        }
    }

    private nonisolated static func fetchWithTimeout(http: DistributionTransport, originValue: String, profileId: String?,
                                                    timeout: Double, sleeper: @escaping @Sendable (Double) async -> Void) async -> FetchResult
    {
        guard !Task.isCancelled else { return .failure("Checking for updates was cancelled.") }
        return await withTaskGroup(of: FetchResult.self) { group in
            group.addTask {
                guard !Task.isCancelled else { return .failure("Checking for updates was cancelled.") }
                return await fetchRelease(http: http, originValue: originValue, profileId: profileId)
            }
            group.addTask {
                await sleeper(timeout)
                return .timedOut
            }
            let first = await group.next() ?? .timedOut
            group.cancelAll()
            return first
        }
    }

    private nonisolated static func fetchRelease(http: DistributionTransport, originValue: String, profileId: String?) async -> FetchResult {
        guard !Task.isCancelled else { return .failure("Checking for updates was cancelled.") }
        guard let origin = ServerOrigin.restore(originValue) else { return .failure("This server address is no longer valid.") }
        do {
            let value = try await http.distributionJSON(path: "apple-app/release", method: "GET", body: nil, profile: profileId)
            let release = try AppleRelease.read(value, expectedHome: origin)
            return .release(release)
        } catch let error as LanternError {
            if let status = error.status {
                if status == 404 { return .notFound }
                if status == 401 || status == 403 || status == 409 { return .authFailure }
                return .failure(error.message)
            }
            if error == .redirect { return .failure(error.message) }
            if error == .abandoned { return .failure("Checking for updates was cancelled.") }
            return .failure(error.message)
        } catch {
            return .failure("Lantern sent an update reply this app cannot read.")
        }
    }
}

public extension AppleStoreLink {
    var displayName: String {
        switch self {
        case .altStoreClassic: return "AltStore"
        case .altStoreLegacy: return "AltStore"
        case .sideStore: return "SideStore"
        }
    }

    var openScheme: String {
        switch self {
        case .altStoreClassic, .altStoreLegacy: return "altstore://"
        case .sideStore: return "sidestore://"
        }
    }
}
