import Foundation
import LanternCore
import Observation
import SwiftUI

/// Every screen this app can show. A route carries only identities; each screen loads its own data.
enum Route: Equatable {
    case launching
    case connect(problem: String?)
    case connecting
    case pairing(notice: String?)
    case profiles(notice: String?)
    case pin(Profile)
    case library
    case title(titleId: String)
    case episode(titleId: String, episodeId: String)
    case versions(titleId: String, episodeId: String?)
    case channels
    case channel(channelId: String, notice: String?)
    case recordings
    case recording(recordingId: String)
    case preparing(PlayRequest)
    case player
    case stopped(Stopped)
    case disconnect
    case disconnectFailed(message: String)
    case savedOutage(message: String)

    /// Routes reached from the main menu; Menu/Back on tvOS leaves the app from these.
    var isRoot: Bool {
        switch self {
        case .library, .channels, .recordings, .profiles, .connect, .launching: return true
        default: return false
        }
    }
}

/// One explicit playback request; a fresh attempt is built from it each time.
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

/// A movie/episode version and the choices a reopen keeps or changes.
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
    /// `off`, a caption id, or nil to follow the saved subtitle language.
    var subtitle: String?
}

/// Playback ended without the viewer asking: explicit Retry at a verified point, or Back.
struct Stopped: Equatable {
    var request: PlayRequest
    var message: String
    var back: Route
}

/// A final position save that failed; offered once with an exact retry on the next screen.
struct UnsavedProgress: Equatable {
    let profileId: String
    let save: ProgressPlan.Save
}

/// Captured identity of one screen visit: late replies for an older ticket are discarded.
struct Ticket: Equatable, Sendable {
    let generation: Int
    let profileId: String?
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
    private(set) var bootstrap: Bootstrap?
    private(set) var profile: Profile?
    var preferences: Preferences?
    private(set) var remembered = false
    var unsaved: UnsavedProgress?
    /// The one player that may be on screen. Replaced only after the previous one was released.
    private(set) var player: PlayerController?
    /// Kept per profile visit for Back to the same search.
    var libraryCriteria = LibraryCriteria()
    var visible = true

    let credentials: CredentialStore
    let originPreference: OriginPreference
    let device: DeviceKind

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

    init(credentials: CredentialStore = CredentialStore(vault: KeychainVault()), originPreference: OriginPreference = OriginPreference(),
         device: DeviceKind)
    {
        self.credentials = credentials
        self.originPreference = originPreference
        self.device = device
        origin = originPreference.origin
    }

    // MARK: navigation

    var ticket: Ticket { Ticket(generation: generation, profileId: profile?.id) }

    func isCurrent(_ ticket: Ticket) -> Bool {
        ticket.generation == generation && ticket.profileId == profile?.id && visible
    }

    /// Shows `next`. A player on screen is released first, so a page can never replace a live player.
    func go(_ next: Route, remember: Bool = true) {
        if route == .player, next != .player { closePlayer() }
        if remember, route != next, !Self.transient(route) { history.append(route) }
        if history.count > 40 { history.removeFirst(history.count - 40) }
        generation += 1
        route = next
    }

    /// Replaces the current route without keeping it in history (Retry pages, stops).
    func replace(_ next: Route) { go(next, remember: false) }

    func back() {
        while let previous = history.popLast() {
            if !Self.transient(previous) {
                go(previous, remember: false)
                return
            }
        }
        go(profile == nil ? .profiles(notice: nil) : .library, remember: false)
    }

    func home() {
        history.removeAll()
        go(profile == nil ? .profiles(notice: nil) : .library, remember: false)
    }

    private static func transient(_ route: Route) -> Bool {
        switch route {
        case .launching, .connecting, .preparing, .player, .stopped, .pin, .disconnectFailed: return true
        default: return false
        }
    }

    // MARK: requests

    func api() throws -> LanternHTTP {
        guard let http else { throw LanternError.refused("Choose your Lantern server first.") }
        return http
    }

    /// One private request for the captured profile. 401/403/409 re-read the bootstrap:
    /// a revoked grant returns to pairing and another active profile returns to the picker.
    func call(_ path: String, method: String = "GET", body: JSONValue? = nil, ticket: Ticket) async throws -> JSONValue {
        let http = try api()
        let token = http.deviceToken
        do {
            return try await http.call(path, method: method, body: body, profile: ticket.profileId)
        } catch let error as LanternError {
            if let status = error.status, [401, 403, 409].contains(status), token != nil, http.deviceToken == token, isCurrent(ticket) {
                await recoverAccess(http: http, token: token!, profileId: ticket.profileId)
            }
            throw error
        }
    }

    private func recoverAccess(http: LanternHTTP, token: String, profileId: String?) async {
        let next: Bootstrap
        do { next = try Bootstrap.read(try await http.call("bootstrap", method: "GET", body: nil, profile: nil)) } catch { return }
        guard http.deviceToken == token else { return }
        if !next.profiles.isEmpty, next.activeProfile?.id == profileId { return }
        closePlayer()
        clearProfile()
        if !next.profiles.isEmpty {
            bootstrap = next
            history.removeAll()
            go(.profiles(notice: "Your profile changed on the server. Choose your profile again."), remember: false)
        } else {
            credentials.forget()
            clearConnection()
            history.removeAll()
            go(.pairing(notice: "This device’s sign-in ended or was revoked. Connect it again."), remember: false)
        }
    }

    // MARK: connection

    func launch() {
        guard let origin else { return go(.connect(problem: nil), remember: false) }
        useOrigin(origin)
        start(forcePairing: false)
    }

    func useOrigin(_ origin: ServerOrigin) {
        closePlayer()
        self.origin = origin
        originPreference.origin = origin
        http = LanternHTTP(origin: origin)
        artwork = ArtworkLoader(origin: origin)
        clearProfile()
        bootstrap = nil
    }

    func connect(address: String, allowCleartext: Bool) {
        switch ServerOrigin.parse(address, allowLocalCleartext: allowCleartext) {
        case let .failure(problem):
            replace(.connect(problem: problem.message))
        case let .success(origin):
            useOrigin(origin)
            start(forcePairing: true)
        }
    }

    /// Validates a remembered credential; never re-selects a profile silently.
    func start(forcePairing: Bool) {
        guard let origin, let http else { return replace(.connect(problem: nil)) }
        replace(.connecting)
        let ticket = self.ticket
        Task {
            if !forcePairing, let saved = credentials.read(origin: origin.value) {
                http.deviceToken = saved.token
                do {
                    let next = try Bootstrap.read(try await http.call("bootstrap", method: "GET", body: nil, profile: nil))
                    guard isCurrent(ticket) else { return }
                    if !next.profiles.isEmpty {
                        let cleared = try Bootstrap.read(try await http.call("profiles/clear", method: "POST", body: .object(JSONObject()), profile: nil))
                        guard isCurrent(ticket) else { return }
                        bootstrap = cleared
                        remembered = true
                        history.removeAll()
                        go(.profiles(notice: nil), remember: false)
                        return
                    }
                    // Revoked or expired: the saved credential is removed and the device pairs again.
                    credentials.forget()
                    http.deviceToken = nil
                } catch {
                    guard isCurrent(ticket) else { return }
                    // A timeout or outage never proves the credential invalid; ask before forgetting.
                    replace(.savedOutage(message: "Cannot reach Lantern. Your saved sign-in is kept on this device. Retry when the server is available."))
                    return
                }
            }
            guard isCurrent(ticket) else { return }
            history.removeAll()
            go(.pairing(notice: nil), remember: false)
        }
    }

    /// Explicit removal of a remembered credential after an outage (server grant not revoked).
    func forgetSavedAfterOutage() {
        credentials.forget()
        clearConnection()
        replace(.pairing(notice: "The saved sign-in was removed from this device. The server grant was not revoked."))
    }

    func completePairing(token: String, grantExpiry: Double, remember: Bool, ticket: Ticket) async throws -> String? {
        guard let http, let origin else { throw LanternError.refused("Choose your Lantern server first.") }
        http.deviceToken = token
        let next = try Bootstrap.read(try await http.call("bootstrap", method: "GET", body: nil, profile: nil))
        guard isCurrent(ticket) else { return nil }
        bootstrap = next
        if remember {
            remembered = credentials.remember(origin: origin.value, token: token, expiresAt: grantExpiry)
        } else {
            credentials.forget()
            remembered = false
        }
        history.removeAll()
        let notice = remember && !remembered ? "Connected for this visit. Secure storage could not remember this device." : nil
        go(.profiles(notice: notice), remember: false)
        return notice
    }

    func clearConnection() {
        closePlayer()
        http?.deviceToken = nil
        clearProfile()
        bootstrap = nil
        remembered = false
    }

    /// Clears every profile-scoped state before another account can be rendered.
    func clearProfile() {
        profile = nil
        preferences = nil
        unsaved = nil
        libraryCriteria = LibraryCriteria()
    }

    func selectProfile(_ chosen: Profile, pin: String?, ticket: Ticket) async throws {
        var body = JSONObject([("profileId", .string(chosen.id))])
        if let pin { body["pin"] = .string(pin) }
        let next = try Bootstrap.read(try await call("profiles/select", method: "POST", body: .object(body), ticket: ticket))
        guard isCurrent(ticket) else { return }
        guard let active = next.activeProfile, active.id == chosen.id else { throw LanternError.refused("Choose a valid profile.") }
        let prefs = try Preferences.read(try await api().call("preferences", method: "GET", body: nil, profile: active.id))
        guard isCurrent(ticket) else { return }
        clearProfile()
        bootstrap = next
        profile = active
        preferences = prefs
        history.removeAll()
        go(.library, remember: false)
    }

    func switchProfile() {
        let ticket = self.ticket
        closePlayer()
        Task {
            do {
                let cleared = try Bootstrap.read(try await api().call("profiles/clear", method: "POST", body: .object(JSONObject()), profile: nil))
                guard ticket.generation == generation else { return }
                clearProfile()
                bootstrap = cleared
                history.removeAll()
                go(.profiles(notice: nil), remember: false)
            } catch {
                guard ticket.generation == generation else { return }
                replace(.profiles(notice: (error as? LanternError)?.message ?? LanternError.connection.message))
            }
        }
    }

    /// Revokes the server grant while the original credential is still available.
    func confirmDisconnect() async {
        guard let http else { return }
        closePlayer()
        do {
            _ = try await http.call("tv-devices/disconnect", method: "POST", body: .object(JSONObject()), profile: nil)
            credentials.forget()
            clearConnection()
            history.removeAll()
            go(.pairing(notice: "This device was disconnected. Its sign-in was revoked and removed."), remember: false)
        } catch let error as LanternError where error.status == 401 {
            credentials.forget()
            clearConnection()
            history.removeAll()
            go(.pairing(notice: "This device’s sign-in had already ended. Its saved sign-in was removed."), remember: false)
        } catch {
            replace(.disconnectFailed(message: "\((error as? LanternError)?.message ?? LanternError.connection.message) The server sign-in was not revoked."))
        }
    }

    func removeLocalOnly() {
        credentials.forget()
        clearConnection()
        history.removeAll()
        go(.pairing(notice: "The saved sign-in was removed from this device. The server grant was not revoked."), remember: false)
    }

    // MARK: playback ownership

    /// Adopts a fully verified player. The previous one (if any) was released by `go`.
    func adopt(_ controller: PlayerController, ticket: Ticket) -> Bool {
        guard isCurrent(ticket), case .preparing = route else { return false }
        player = controller
        go(.player, remember: false)
        return true
    }

    /// Releases the on-screen player now; its saves/stops finish without navigating.
    func closePlayer() {
        guard let current = player else { return }
        player = nil
        current.close()
    }

    /// The player itself stopped (lost lease, error, hide): explicit Retry or Back.
    func playerStopped(_ controller: PlayerController, stopped: Stopped) {
        guard player === controller else { return }
        player = nil
        generation += 1
        route = .stopped(stopped)
    }

    func recordUnsaved(_ value: UnsavedProgress) {
        // Only for the profile it belongs to; never shown to another profile.
        if value.profileId == profile?.id { unsaved = value }
    }

    // MARK: app visibility

    /// Hide/background: tracked players and leases close before suspension, with explicit Retry on return.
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
                                     back: history.last ?? .library))
        }
    }

    func shown() {
        guard !visible else { return }
        visible = true
        generation += 1
    }
}

struct LibraryCriteria: Equatable {
    var query = ""
    var kind = "all"
    var availableOnly = false

    var path: String {
        var params: [String] = []
        let q = query.trimmingCharacters(in: .whitespaces)
        if !q.isEmpty { params.append("q=" + URIEncoding.component(q)) }
        if kind != "all" { params.append("kind=" + kind) }
        if availableOnly { params.append("available=true") }
        return params.isEmpty ? "catalogue" : "catalogue?" + params.joined(separator: "&")
    }
}
