import LanternCore
import SwiftUI
import UIKit

@main
struct LanternApp: App {
    @State private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        #if os(tvOS)
        let device = AppModel.DeviceKind.tv
        #else
        let device: AppModel.DeviceKind = UIDevice.current.userInterfaceIdiom == .pad ? .pad : .phone
        #endif
        let model = AppModel(device: device)
        // UI tests start from a clean, unpaired state (never used by normal launches).
        if ProcessInfo.processInfo.arguments.contains("--lantern-ui-test-reset") {
            model.credentials.forget()
            model.originPreference.origin = nil
            model.origin = nil
        }
        _model = State(initialValue: model)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onAppear { if model.route == .launching { model.launch() } }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background: hide()
            case .active: model.shown()
            default: break
            }
        }
    }

    /// Tracked players and leases close before suspension. The bounded saves and
    /// stops run inside a background task so the system allows them to finish.
    private func hide() {
        let application = UIApplication.shared
        var identifier = UIBackgroundTaskIdentifier.invalid
        identifier = application.beginBackgroundTask(withName: "lantern.close") {
            application.endBackgroundTask(identifier)
            identifier = .invalid
        }
        model.hidden()
        Task {
            // Saves are bounded to 10 s and closes to 5 s each; give them time, then finish.
            try? await Task.sleep(for: .seconds(16))
            if identifier != .invalid { application.endBackgroundTask(identifier) }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            switch model.route {
            case .launching, .connecting: ConnectingView()
            case let .connect(problem): ConnectView(problem: problem)
            case let .savedOutage(message): SavedOutageView(message: message)
            case let .pairing(notice): PairingView(notice: notice)
            case let .profiles(notice): ProfilesView(notice: notice)
            case let .pin(profile): PinView(profile: profile)
            case .library: LibraryView()
            case let .title(titleId): TitleView(titleId: titleId)
            case let .episode(titleId, episodeId): EpisodeView(titleId: titleId, episodeId: episodeId)
            case let .versions(titleId, episodeId): VersionsView(titleId: titleId, episodeId: episodeId)
            case .channels: ChannelsView()
            case let .channel(channelId, notice): ChannelView(channelId: channelId, notice: notice)
            case .recordings: RecordingsView()
            case let .recording(recordingId): RecordingView(recordingId: recordingId)
            case let .preparing(request): PreparingView(request: request)
            case .player:
                if let controller = model.player {
                    PlayerScreen(controller: controller)
                } else {
                    ConnectingView()
                }
            case let .stopped(stopped): StoppedView(stopped: stopped)
            case .disconnect: DisconnectView()
            case let .disconnectFailed(message): DisconnectFailedView(message: message)
            }
        }
        // A new identity per navigation: a late reply can never repaint a newer screen.
        .id(model.generation)
    }
}
