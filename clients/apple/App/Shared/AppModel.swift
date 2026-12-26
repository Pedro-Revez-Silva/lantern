import Foundation
import LanternCore
import Observation
import SwiftUI

enum Route: Equatable {
    case launching
    case connect(problem: String?)
    case connecting
    case pairing(notice: String?)
    case profiles(notice: String?)
    case profileClearing(notice: String?)
    case pin(Profile)
    case home
    case library
    case title(titleId: String)
    case episode(titleId: String, episodeId: String)
    case versions(titleId: String, episodeId: String?)
    case channels
    case channel(channelId: String, notice: String?)
    case recordings
    case recording(recordingId: String)
    case saved
    case servers
    case connectLink(ServerOrigin)
    case preparing(PlayRequest)
    case player
    indirect case stopped(Stopped)
    case disconnect
    case disconnectFailed(message: String)
    case savedOutage(message: String)

    var rootDestination: RootDestination? {
        switch self {
        case .home: return .home
        case .library, .title, .episode, .versions: return .library
        case .channels, .channel, .recordings, .recording: return .channels
        case .saved: return .saved
        default: return nil
        }
    }

    var isRoot: Bool {
        switch self {
        case .home, .library, .channels, .saved, .profiles, .profileClearing, .connect, .launching: return true
        default: return false
        }
    }
}

enum LiveSegment: String, CaseIterable, Identifiable, Equatable {
    case channels = "Channels"
    case recordings = "Recordings"

    var id: String { rawValue }
}

enum RootDestination: String, CaseIterable, Identifiable, Hashable {
    case home
    case library
    case channels
    case saved

    var id: String { rawValue }

    var title: String {
        switch self {
        case .home: return "Home"
        case .library: return "Library"
        case .channels: return "Live TV"
        case .saved: return "Saved"
        }
    }

    var systemImage: String {
        switch self {
        case .home: return "house"
        case .library: return "rectangle.stack"
        case .channels: return "tv"
        case .saved: return "bookmark"
        }
    }

    var visitRoot: VisitRoot {
        switch self {
        case .home: return .home
        case .library: return .library
        case .channels: return .channels
        case .saved: return .saved
        }
    }

    var route: Route {
        switch self {
        case .home: return .home
        case .library: return .library
        case .channels: return .channels
        case .saved: return .saved
        }
    }
}

enum PlayRequest: Equatable {
    case vod(VodTarget)
    case live(channel: TvChannel)
    case catchup(channel: TvChannel, programme: CatchupProgramme)
    case recording(recording: Recording, start: Double)

    var label: String {
        switch self {
        case let .vod(target): return target.heading
        case let .live(channel): return channel.name
        case let .catchup(_, programme): return programme.title
        case let .recording(recording, _): return recording.title
        }
    }
}

struct VodTarget: Equatable {
    var title: Title
    var episode: Episode?
    var version: MediaVersion
    var list: MediaVersionList
    var start: Double
    var options: VodOptions

    var heading: String {
        [title.name, episode?.label, list.versions.count > 1 ? version.displayName : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

struct VodOptions: Equatable {
    var direct = false
    var audio: Int?
    var burnIn: Int?
    var burnInMode: VodRequest.BurnInMode = .all
    var subtitle: String?
}

struct Stopped: Equatable {
    var request: PlayRequest
    var message: String
    var back: Route
}

struct UnsavedProgress: Equatable {
    let profileId: String
    let visitID: Int
    let origin: String
    let target: String
    let position: Double
    let save: ProgressPlan.Save

    func matches(visitID: Int, origin: ServerOrigin?, profileId: String?) -> Bool {
        self.visitID == visitID && self.origin == origin?.value && self.profileId == profileId
    }
}

struct Ticket: Equatable, Sendable {
    let generation: Int
    let profileId: String?
    let visitID: Int
    let origin: String?
}

@MainActor
@Observable
final class AppModel {
    private(set) var route: Route = .launching
    private(set) var history: [Route] = []
    private(set) var generation = 0
    var origin: ServerOrigin?
    private(set) var http: LanternHTTP?
    @ObservationIgnored private(set) var artwork: ArtworkLoader?
    private(set) var artworkRevision = 0
    private(set) var bootstrap: Bootstrap?
    private(set) var profile: Profile?
    var preferences: Preferences?
    private(set) var remembered = false
    var unsaved: UnsavedProgress?
    private(set) var player: PlayerController?
    var catalogueCriteria = CatalogueCriteria()
    var visible = true
    private(set) var visitID = 0
    private(set) var rootResetToken = 0
    private(set) var pendingConnectLink: ServerOrigin?
    private(set) var contentRevision = 0
    private(set) var selectedSeasons: [String: Int] = [:]
    private(set) var visitMemory = VisitMemory()
    private(set) var sidePanelPresented = false
    var liveSegment: LiveSegment = .channels
    private(set) var cataloguePagesLoaded = 0
    private(set) var recordingsPagesLoaded = 0
    private(set) var recordingsCursor: String?
    @ObservationIgnored private var pendingTitleMutations: Set<String> = []
    @ObservationIgnored private var connectingForcePairing: Bool?
    @ObservationIgnored private let artworkGate = ArtworkLiveGate()
    @ObservationIgnored private var artworkToken = 0
    @ObservationIgnored private let legacyVault: SecretVault?
    @ObservationIgnored private let isolatedForUITests: Bool
    @ObservationIgnored private var profileClearNonce = 0
    @ObservationIgnored private var profileClearTask: Task<Void, Never>?
    @ObservationIgnored private var disconnectNonce = 0
    private(set) var erasure = DisconnectErasure()

    let registry: ServerRegistry
    let originPreference: OriginPreference
    let device: DeviceKind

    #if os(iOS)
    private(set) var update: UpdateCoordinator?
    #endif

    enum DeviceKind {
        case phone, pad, tv

        var pairingLabel: String {
            switch self {
            case .phone: return "Lantern for iPhone"
            case .pad: return "Lantern for iPad"
            case .tv: return "Lantern for Apple TV"
            }
        }
    }

    init(registry: ServerRegistry = ServerRegistry(storage: UserDefaults.standard, vaults: LanternVaultFactory()),
         originPreference: OriginPreference = OriginPreference(),
         legacyVault: SecretVault? = nil,
         isolatedForUITests: Bool = false,
         device: DeviceKind)
    {
        self.registry = registry
        self.originPreference = originPreference
        self.legacyVault = legacyVault
        self.isolatedForUITests = isolatedForUITests
        self.device = device
        origin = registry.selected
        #if os(iOS)
        update = nil
        update = makeUpdateCoordinator()
        #endif
    }

    #if os(iOS)
    private func makeUpdateCoordinator() -> UpdateCoordinator {
        UpdateCoordinator(context: UpdateBuildContext.live(),
                          connection: { [weak self] in self?.updateConnection() },
                          eligibility: { [weak self] in self?.updateEligibility() ?? false },
                          opener: UpdateCoordinator.systemOpen,
                          authFailure: { [weak self] http, token, visitID, generation, profileId, originValue in
                              await self?.recoverDistributionAccess(http: http, token: token, visitID: visitID,
                                                                    generation: generation, profileId: profileId,
                                                                    originValue: originValue)
                          })
    }

    private func updateConnection() -> UpdateConnection? {
        guard let http, let origin, let token = http.deviceToken, CredentialStore.validToken(token) else { return nil }
        return UpdateConnection(http: http, origin: origin, token: token, profileId: profile?.id, visitID: visitID,
                                generation: generation, isDemo: Bootstrap.restrictsUpdates(bootstrap))
    }

    private func updateEligibility() -> Bool {
        guard visible else { return false }
        if case .profiles = route { return true }
        guard profile != nil else { return false }
        switch route {
        case .launching, .connect, .connecting, .pairing, .profileClearing, .pin, .preparing, .player, .disconnect,
             .disconnectFailed, .savedOutage, .connectLink:
            return false
        default:
            return true
        }
    }

    private func recoverDistributionAccess(http: DistributionTransport, token: String, visitID: Int, generation: Int,
                                           profileId: String?, originValue: String) async
    {
        guard let current = self.http, current === http, current.deviceToken == token, self.visitID == visitID,
              self.generation == generation, origin?.value == originValue, visible else { return }
        let ticket = Ticket(generation: generation, profileId: profileId, visitID: visitID, origin: originValue)
        await recoverAccess(http: current, token: token, ticket: ticket)
    }
    #endif

    private func refreshUpdate() {
        #if os(iOS)
        update?.refresh()
        #endif
    }

    private func adoptRefreshedBootstrap(_ next: Bootstrap, updatePolicyChanged: Bool) {
        bootstrap = next
        #if os(iOS)
        if updatePolicyChanged { update?.clear() }
        #endif
        refreshUpdate()
    }

    private var artworkCacheLimit: Int {
        switch device {
        case .phone: return 24 * 1024 * 1024
        case .pad: return 48 * 1024 * 1024
        case .tv: return 64 * 1024 * 1024
        }
    }

    private func invalidateArtwork() {
        artworkGate.set(nil)
        artworkToken += 1
        artworkRevision += 1
        artwork?.invalidate()
        artwork = nil
    }

    func rebuildArtwork() {
        invalidateArtwork()
        guard let origin else { return }
        logicalArtworkRebuild(origin: origin)
    }

    private func logicalArtworkRebuild(origin: ServerOrigin) {
        let token = artworkToken
        artworkGate.set(ArtworkLiveIdentity(profileId: profile?.id, origin: origin.value, token: token))
        artwork = ArtworkLoader(origin: origin, profileId: profile?.id, deviceToken: http?.deviceToken,
                                epoch: visitID, cacheLimitBytes: artworkCacheLimit,
                                liveGate: artworkGate, liveToken: token)
    }

    func memoryWarning() {
        rebuildArtwork()
    }

    static func configuredHomeServer() -> ServerOrigin? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "LanternHomeServer") as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("$("),
              case let .success(origin) = ServerOrigin.parse(trimmed, allowLocalCleartext: false),
              !origin.isCleartext, origin.value == trimmed else { return nil }
        return origin
    }

    var suggestedHome: ServerOrigin? { Self.configuredHomeServer() }
    var storageWarning: String? { registry.storageWarning }
    var currentCredentials: CredentialStore? {
        guard let origin else { return nil }
        return registry.credentials(for: origin)
    }

    #if DEBUG
    @discardableResult
    func resetForUITest() -> Bool {
        guard isolatedForUITests else { return false }
        profileClearTask?.cancel()
        profileClearTask = nil
        profileClearNonce += 1
        disconnectNonce += 1
        var cleared = true
        for saved in registry.origins {
            if !registry.remove(saved) { cleared = false }
        }
        if let legacyVault, !(legacyVault.remove() && legacyVault.readResult() == .missing) { cleared = false }
        originPreference.origin = nil
        if originPreference.origin != nil { cleared = false }
        closePlayer()
        clearConnection()
        origin = nil
        http = nil
        invalidateArtwork()
        pendingConnectLink = nil
        history.removeAll()
        generation = 0
        catalogueCriteria = CatalogueCriteria()
        selectedSeasons = [:]
        visitMemory = VisitMemory()
        liveSegment = .channels
        cataloguePagesLoaded = 0
        recordingsPagesLoaded = 0
        recordingsCursor = nil
        connectingForcePairing = nil
        pendingTitleMutations = []
        route = .connect(problem: cleared ? nil : "Lantern could not clear the isolated UI test storage.")
        #if os(iOS)
        update?.clear()
        #endif
        return cleared
    }
    #endif

    var ticket: Ticket {
        Ticket(generation: generation, profileId: profile?.id, visitID: visitID, origin: origin?.value)
    }

    func isCurrent(_ ticket: Ticket) -> Bool {
        ticket.generation == generation && ticket.profileId == profile?.id && ticket.visitID == visitID
            && ticket.origin == origin?.value && visible
    }

    func updateCatalogueCriteria(_ next: CatalogueCriteria, ticket: Ticket) -> Bool {
        guard isCurrent(ticket) else { return false }
        catalogueCriteria = next
        return true
    }

    private func rotateVisit() {
        visitID += 1
    }

    func go(_ next: Route, remember: Bool = true) {
        if route == .player, next != .player { closePlayer() }
        let leavingDisconnect: Bool
        switch route {
        case .disconnect, .disconnectFailed: leavingDisconnect = true
        default: leavingDisconnect = false
        }
        if leavingDisconnect {
            switch next {
            case .disconnect, .disconnectFailed: break
            default: disconnectNonce += 1
            }
        }
        if next != .connecting { connectingForcePairing = nil }
        if remember, route != next, !Self.transient(route) { history.append(route) }
        if history.count > 40 { history.removeFirst(history.count - 40) }
        generation += 1
        sidePanelPresented = false
        route = next
        refreshUpdate()
        presentPendingConnectLinkIfPossible()
    }

    func replace(_ next: Route) { go(next, remember: false) }

    func back() {
        guard !erasure.isPending else { return }
        while let previous = history.popLast() {
            if !Self.transient(previous) {
                go(previous, remember: false)
                return
            }
        }
        go(profile == nil ? .profiles(notice: nil) : .home, remember: false)
    }

    func home() {
        history.removeAll()
        go(profile == nil ? .profiles(notice: nil) : .home, remember: false)
    }

    func selectTab(_ destination: RootDestination) {
        guard profile != nil else { return }
        if route.rootDestination == destination {
            rootResetToken += 1
            visitMemory.resetRoot(destination.visitRoot)
        }
        history.removeAll()
        replace(destination.route)
    }

    private static func transient(_ route: Route) -> Bool {
        switch route {
        case .launching, .connecting, .profileClearing, .preparing, .player, .stopped, .pin, .disconnectFailed,
             .connectLink:
            return true
        default:
            return false
        }
    }

    func api() throws -> LanternHTTP {
        guard let http else { throw LanternError.refused("Choose your Lantern server first.") }
        return http
    }

    func call(_ path: String, method: String = "GET", body: JSONValue? = nil, ticket: Ticket) async throws -> JSONValue {
        guard isCurrent(ticket), let http = self.http else { throw LanternError.abandoned }
        let token = http.deviceToken
        do {
            return try await http.call(path, method: method, body: body, profile: ticket.profileId)
        } catch let error as LanternError {
            if let status = error.status, [401, 403, 409].contains(status), token != nil, self.http === http,
               http.deviceToken == token, isCurrent(ticket) {
                await recoverAccess(http: http, token: token!, ticket: ticket)
            }
            throw error
        }
    }

    private func recoverAccess(http: LanternHTTP, token: String, ticket: Ticket) async {
        let next: Bootstrap
        do { next = try Bootstrap.read(try await http.call("bootstrap", method: "GET", body: nil, profile: nil)) } catch { return }
        guard self.http === http, http.deviceToken == token, ticket.visitID == visitID,
              ticket.generation == generation, visible else { return }
        switch AccessRecovery.resolve(current: bootstrap, refreshed: next, activeProfileId: ticket.profileId) {
        case let .keepProfile(adopt, updatePolicyChanged):
            adoptRefreshedBootstrap(adopt, updatePolicyChanged: updatePolicyChanged)
        case let .chooseProfile(adopt):
            closePlayer()
            clearProfile()
            bootstrap = adopt
            history.removeAll()
            go(.profiles(notice: "Your profile changed on the server. Choose your profile again."), remember: false)
        case .signedOut:
            closePlayer()
            let origin = self.origin
            clearProfile()
            if let origin { _ = registry.credentials(for: origin).forget() }
            clearConnection()
            history.removeAll()
            go(.pairing(notice: "This device’s sign-in ended or was revoked. Connect it again."), remember: false)
        }
    }


    func launch() {
        guard let origin else { return go(.connect(problem: nil), remember: false) }
        useOrigin(origin)
        start(forcePairing: false)
    }

    func useOrigin(_ origin: ServerOrigin) {
        profileClearTask?.cancel()
        profileClearTask = nil
        profileClearNonce += 1
        closePlayer()
        self.origin = origin
        _ = registry.add(origin)
        _ = registry.select(origin)
        originPreference.origin = origin
        http = LanternHTTP(origin: origin)
        erasure = DisconnectErasure()
        clearProfile()
        rebuildArtwork()
        bootstrap = nil
        remembered = false
        history.removeAll()
        refreshUpdate()
    }

    func connect(address: String, allowCleartext: Bool) {
        switch ServerOrigin.parse(address, allowLocalCleartext: allowCleartext) {
        case let .failure(problem):
            replace(.connect(problem: problem.message))
        case let .success(origin):
            if !registry.origins.contains(where: { $0.value == origin.value }), registry.origins.count >= ServerRegistry.maxOrigins {
                replace(.connect(problem: "This device can remember up to \(ServerRegistry.maxOrigins) servers. Remove one before adding another."))
                return
            }
            useOrigin(origin)
            start(forcePairing: true)
        }
    }

    func switchServer(_ origin: ServerOrigin) {
        closePlayer()
        useOrigin(origin)
        start(forcePairing: false)
    }

    func removeServer(_ origin: ServerOrigin) {
        if self.origin?.value == origin.value {
            closePlayer()
            guard registry.remove(origin) else {
                contentRevision += 1
                return
            }
            clearConnection()
            self.origin = nil
            http = nil
            invalidateArtwork()
            originPreference.origin = nil
            history.removeAll()
            pendingConnectLink = nil
            replace(.connect(problem: nil))
            #if os(iOS)
            update?.clear()
            #endif
        } else if !registry.remove(origin) {
            contentRevision += 1
        }
    }

    func start(forcePairing: Bool) {
        guard let origin, let http else { return replace(.connect(problem: nil)) }
        connectingForcePairing = forcePairing
        replace(.connecting)
        let ticket = self.ticket
        let visit = visitID
        let originValue = origin.value
        let store = registry.credentials(for: origin)
        Task {
            var notice: String?
            let outcome: CredentialStore.ReadOutcome = forcePairing ? .missing : store.readOutcome(origin: originValue)
            if outcome == .unavailable {
                notice = "Lantern could not read this device’s saved sign-in from secure storage. Connect it again, or try later."
            }
            if case let .saved(saved) = outcome {
                http.deviceToken = saved.token
                rebuildArtwork()
                do {
                    let next = try Bootstrap.read(try await http.call("bootstrap", method: "GET", body: nil, profile: nil))
                    guard self.http === http, http.deviceToken == saved.token, isCurrent(ticket), visitID == visit else { return }
                    if !next.profiles.isEmpty {
                        let cleared = try Bootstrap.read(try await http.call("profiles/clear", method: "POST", body: .object(JSONObject()), profile: nil))
                        guard self.http === http, http.deviceToken == saved.token, isCurrent(ticket), visitID == visit else { return }
                        bootstrap = cleared
                        remembered = true
                        history.removeAll()
                        go(.profiles(notice: nil), remember: false)
                        return
                    }
                    store.forget()
                    http.deviceToken = nil
                    rebuildArtwork()
                } catch {
                    guard self.http === http, http.deviceToken == saved.token, isCurrent(ticket), visitID == visit else { return }
                    replace(.savedOutage(message: "Cannot reach Lantern. Your saved sign-in is kept on this device. Retry when the server is available."))
                    return
                }
            }
            guard self.http === http, isCurrent(ticket), visitID == visit else { return }
            history.removeAll()
            go(.pairing(notice: notice), remember: false)
        }
    }

    func forgetSavedAfterOutage() {
        if let origin, !registry.credentials(for: origin).forget() {
            replace(.savedOutage(message: "Lantern could not remove the saved sign-in from secure storage. Retry when storage is available."))
            return
        }
        clearConnection()
        replace(.pairing(notice: "The saved sign-in was removed from this device. The server grant was not revoked."))
    }

    func completePairing(token: String, grantExpiry: Double, remember: Bool, ticket: Ticket) async throws -> String? {
        guard let http, let origin else { throw LanternError.refused("Choose your Lantern server first.") }
        http.deviceToken = token
        let next: Bootstrap
        do {
            next = try Bootstrap.read(try await http.call("bootstrap", method: "GET", body: nil, profile: nil))
        } catch {
            if self.http === http, http.deviceToken == token { http.deviceToken = nil }
            rebuildArtwork()
            throw error
        }
        guard self.http === http, isCurrent(ticket) else {
            if self.http === http, http.deviceToken == token { http.deviceToken = nil }
            rebuildArtwork()
            return nil
        }
        bootstrap = next
        let store = registry.credentials(for: origin)
        if remember {
            remembered = store.remember(origin: origin.value, token: token, expiresAt: grantExpiry)
        } else {
            let forgotten = store.forgetForVisit(token: token)
            remembered = false
            if !forgotten {
                rebuildArtwork()
                history.removeAll()
                let notice = "Connected for this visit. Secure storage could not remove an earlier saved sign-in."
                go(.profiles(notice: notice), remember: false)
                return notice
            }
        }
        rebuildArtwork()
        history.removeAll()
        let notice = remember && !remembered ? "Connected for this visit. Secure storage could not remember this device." : nil
        go(.profiles(notice: notice), remember: false)
        return notice
    }

    func clearConnection() {
        profileClearTask?.cancel()
        profileClearTask = nil
        profileClearNonce += 1
        disconnectNonce += 1
        erasure = DisconnectErasure()
        closePlayer()
        http?.deviceToken = nil
        clearProfile()
        bootstrap = nil
        remembered = false
    }

    func clearProfile() {
        invalidateArtwork()
        profile = nil
        preferences = nil
        unsaved = nil
        catalogueCriteria = CatalogueCriteria()
        selectedSeasons = [:]
        visitMemory = VisitMemory()
        liveSegment = .channels
        cataloguePagesLoaded = 0
        recordingsPagesLoaded = 0
        recordingsCursor = nil
        pendingTitleMutations = []
        contentRevision += 1
        rotateVisit()
        refreshUpdate()
    }

    func setLiveSegment(_ segment: LiveSegment) {
        liveSegment = segment
    }

    func setCataloguePagesLoaded(_ count: Int) {
        cataloguePagesLoaded = max(0, count)
    }

    func setRecordingsProgress(pages: Int, cursor: String?) {
        recordingsPagesLoaded = max(0, pages)
        recordingsCursor = cursor
    }

    func setSeason(_ season: Int, for titleId: String) {
        selectedSeasons[titleId] = season
    }

    func season(for titleId: String) -> Int? {
        selectedSeasons[titleId]
    }

    func setSidePanelPresented(_ presented: Bool) {
        if sidePanelPresented != presented { sidePanelPresented = presented }
    }

    func rememberPosition(_ surface: VisitSurface, anchor: String, focus: String?) {
        visitMemory.remember(surface, anchor: anchor, focus: focus)
    }

    func position(_ surface: VisitSurface) -> VisitPosition? {
        visitMemory.position(surface)
    }

    func forgetPosition(_ surface: VisitSurface) {
        visitMemory.forget(surface)
    }

    var guideFilters: GuideFilters {
        visitMemory.guideFilters
    }

    func setGuideFilters(_ next: GuideFilters) {
        visitMemory.setGuideFilters(next)
    }

    func contentChanged() {
        contentRevision += 1
    }

    func beginTitleMutation(_ key: String) -> Bool {
        guard !pendingTitleMutations.contains(key) else { return false }
        pendingTitleMutations.insert(key)
        return true
    }

    func endTitleMutation(_ key: String) {
        pendingTitleMutations.remove(key)
    }

    func selectProfile(_ chosen: Profile, pin: String?, ticket: Ticket) async throws {
        guard let http = self.http, let token = http.deviceToken else { throw LanternError.refused("Choose your Lantern server first.") }
        var body = JSONObject([("profileId", .string(chosen.id))])
        if let pin { body["pin"] = .string(pin) }
        let next = try Bootstrap.read(try await call("profiles/select", method: "POST", body: .object(body), ticket: ticket))
        guard self.http === http, http.deviceToken == token, isCurrent(ticket) else { return }
        guard let active = next.activeProfile, active.id == chosen.id else { throw LanternError.refused("Choose a valid profile.") }
        let prefs = try Preferences.read(try await http.call("preferences", method: "GET", body: nil, profile: active.id))
        guard self.http === http, http.deviceToken == token, isCurrent(ticket) else { return }
        clearProfile()
        bootstrap = next
        profile = active
        preferences = prefs
        rebuildArtwork()
        history.removeAll()
        go(.home, remember: false)
    }

    func switchProfile() {
        guard let http = self.http, let token = http.deviceToken, let originValue = origin?.value else { return }
        closePlayer()
        clearProfile()
        bootstrap = nil
        history.removeAll()
        profileClearNonce += 1
        let nonce = profileClearNonce
        replace(.profileClearing(notice: nil))
        launchProfileClear(http: http, token: token, originValue: originValue, nonce: nonce)
    }

    func retryProfileClear() {
        guard case .profileClearing = route, let http = self.http, let token = http.deviceToken,
              let originValue = origin?.value else { return }
        closePlayer()
        profileClearNonce += 1
        let nonce = profileClearNonce
        replace(.profileClearing(notice: nil))
        launchProfileClear(http: http, token: token, originValue: originValue, nonce: nonce)
    }

    private func launchProfileClear(http: LanternHTTP, token: String, originValue: String, nonce: Int) {
        profileClearTask?.cancel()
        profileClearTask = Task { [weak self] in
            let outcome: Result<Bootstrap, Error>
            do {
                let cleared = try Bootstrap.read(try await http.call("profiles/clear", method: "POST",
                                                                     body: .object(JSONObject()), profile: nil))
                outcome = .success(cleared)
            } catch {
                outcome = .failure(error)
            }
            guard !Task.isCancelled else { return }
            self?.finishProfileClear(outcome, http: http, token: token, originValue: originValue, nonce: nonce)
        }
    }

    private func finishProfileClear(_ outcome: Result<Bootstrap, Error>, http: LanternHTTP, token: String,
                                    originValue: String, nonce: Int)
    {
        guard nonce == profileClearNonce, self.http === http, http.deviceToken == token,
              origin?.value == originValue, case .profileClearing = route else { return }
        profileClearTask = nil
        switch outcome {
        case let .success(cleared):
            profile = nil
            bootstrap = cleared
            history.removeAll()
            go(.profiles(notice: nil), remember: false)
        case let .failure(error):
            if let lantern = error as? LanternError, lantern.status == 401 {
                if let origin { _ = registry.credentials(for: origin).forget() }
                clearConnection()
                history.removeAll()
                go(.pairing(notice: "This device’s sign-in ended. Connect it again."), remember: false)
                return
            }
            replace(.profileClearing(notice: (error as? LanternError)?.message ?? LanternError.connection.message))
        }
    }

    private func isActiveDisconnect(nonce: Int, http: LanternHTTP, token: String?, originValue: String, visit: Int) -> Bool {
        let onDisconnectRoute: Bool
        switch route {
        case .disconnect, .disconnectFailed: onDisconnectRoute = true
        default: onDisconnectRoute = false
        }
        return nonce == disconnectNonce && self.http === http && self.origin?.value == originValue
            && self.http?.deviceToken == token && visitID == visit && onDisconnectRoute
    }

    private func finishDisconnect(_ remote: DisconnectReport.Remote, nonce: Int, http: LanternHTTP, token: String?,
                                  origin: ServerOrigin, visit: Int)
    {
        var next = DisconnectErasure()
        let report = next.begin(origin: origin, token: token, remote: remote, registry: registry)
        let holdsRevokedToken = token != nil && self.http === http && http.deviceToken == token
        guard holdsRevokedToken
            || isActiveDisconnect(nonce: nonce, http: http, token: token, originValue: origin.value, visit: visit)
        else { return }
        showErasure(next, report: report)
    }

    private func showErasure(_ next: DisconnectErasure, report: DisconnectReport) {
        clearConnection()
        history.removeAll()
        erasure = next
        if next.isPending {
            replace(.disconnectFailed(message: report.message))
        } else {
            go(.pairing(notice: report.message), remember: false)
        }
    }

    func confirmDisconnect() async {
        var retried = erasure
        if let report = retried.retry(registry: registry) {
            showErasure(retried, report: report)
            return
        }
        guard let http, let origin else { return }
        let token = http.deviceToken
        let originValue = origin.value
        let visit = visitID
        disconnectNonce += 1
        let nonce = disconnectNonce
        closePlayer()
        do {
            _ = try await http.call("tv-devices/disconnect", method: "POST", body: .object(JSONObject()), profile: nil)
            finishDisconnect(.revoked, nonce: nonce, http: http, token: token, origin: origin, visit: visit)
        } catch let error as LanternError where error.status == 401 {
            finishDisconnect(.alreadyEnded, nonce: nonce, http: http, token: token, origin: origin, visit: visit)
        } catch {
            guard isActiveDisconnect(nonce: nonce, http: http, token: token, originValue: originValue, visit: visit) else { return }
            replace(.disconnectFailed(message: "\((error as? LanternError)?.message ?? LanternError.connection.message) The server sign-in was not revoked."))
        }
    }

    func removeLocalOnly() {
        if let origin {
            guard registry.credentials(for: origin).forget() else {
                replace(.disconnectFailed(message: "Lantern could not remove the saved sign-in from secure storage. Try again."))
                return
            }
        }
        let revoked = erasure.isPending
        clearConnection()
        history.removeAll()
        go(.pairing(notice: revoked ? "The saved sign-in was removed from this device. Its server sign-in was already revoked."
                                    : "The saved sign-in was removed from this device. The server grant was not revoked."),
           remember: false)
    }


    func receiveConnectLink(_ url: URL) {
        guard let origin = ConnectLink.parse(url) else { return }
        pendingConnectLink = origin
        presentPendingConnectLinkIfPossible()
    }

    private var isBusyForConnectLink: Bool {
        if player != nil { return true }
        switch route {
        case .launching, .connecting, .pairing, .profileClearing, .pin, .preparing, .player, .disconnect,
             .disconnectFailed, .connectLink:
            return true
        default:
            return false
        }
    }

    private func presentPendingConnectLinkIfPossible() {
        guard let origin = pendingConnectLink, !isBusyForConnectLink else { return }
        pendingConnectLink = nil
        go(.connectLink(origin), remember: true)
    }

    func confirmConnectLink(_ origin: ServerOrigin) {
        pendingConnectLink = nil
        if !registry.origins.contains(where: { $0.value == origin.value }), registry.origins.count >= ServerRegistry.maxOrigins {
            replace(.connect(problem: "This device can remember up to \(ServerRegistry.maxOrigins) servers. Remove one before adding another."))
            return
        }
        useOrigin(origin)
        start(forcePairing: false)
    }

    func cancelConnectLink() {
        pendingConnectLink = nil
        guard case .connectLink = route else { return }
        back()
    }


    func adopt(_ controller: PlayerController, ticket: Ticket) -> Bool {
        guard isCurrent(ticket), case .preparing = route else { return false }
        player = controller
        go(.player, remember: false)
        return true
    }

    func closePlayer() {
        guard let current = player else { return }
        player = nil
        current.close()
    }

    func playerStopped(_ controller: PlayerController, stopped: Stopped) {
        guard player === controller else { return }
        player = nil
        generation += 1
        route = .stopped(stopped)
        refreshUpdate()
    }

    func recordUnsaved(_ value: UnsavedProgress) {
        guard value.position.isFinite, value.save.path.hasPrefix("media-versions/") || value.save.path.hasPrefix("recordings/") else {
            return
        }
        if value.profileId == profile?.id, value.visitID == visitID, value.origin == origin?.value {
            unsaved = value
        }
    }

    func retryUnsaved(_ value: UnsavedProgress) async -> String {
        guard value.matches(visitID: visitID, origin: origin, profileId: profile?.id) else {
            return "This playback position belongs to a previous connection."
        }
        let ticket = self.ticket
        do {
            _ = try await call(value.save.path, method: "POST", body: value.save.body, ticket: ticket)
            if ticket.visitID == visitID, origin?.value == value.origin, profile?.id == value.profileId, unsaved == value {
                unsaved = nil
            }
            return "Position saved."
        } catch {
            return LanternError.text(error)
        }
    }

    func discardUnsaved(_ value: UnsavedProgress) {
        if unsaved == value { unsaved = nil }
    }


    func hidden() {
        guard visible else { return }
        visible = false
        generation += 1
        if let current = player {
            player = nil
            let stopped = current.hideStop()
            route = .stopped(stopped)
        } else if case let .preparing(request) = route {
            route = .stopped(Stopped(request: request, message: "Playback stopped when Lantern was hidden. Your position is unchanged.",
                                     back: history.last ?? .home))
        }
        refreshUpdate()
    }

    func shown() {
        guard !visible else { return }
        visible = true
        generation += 1
        if route == .connecting, let forcePairing = connectingForcePairing {
            start(forcePairing: forcePairing)
            return
        }
        if case let .profileClearing(notice) = route, notice == nil, profileClearTask == nil,
           let http = self.http, let token = http.deviceToken, let originValue = origin?.value {
            closePlayer()
            profileClearNonce += 1
            let nonce = profileClearNonce
            replace(.profileClearing(notice: nil))
            launchProfileClear(http: http, token: token, originValue: originValue, nonce: nonce)
            return
        }
        refreshUpdate()
    }
}
