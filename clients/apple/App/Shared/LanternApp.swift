import Combine
import LanternCore
import SwiftUI
import UIKit

final class LanternVaultFactory: CredentialVaultFactory {
    let service: String

    init(service: String = "local.lantern.apple.device") {
        self.service = service
    }

    func vault(account: String) -> SecretVault {
        KeychainVault(service: service, account: account)
    }
}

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
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--lantern-ui-test-reset") {
            let suite = "local.lantern.apple.uitest"
            let defaults = UserDefaults(suiteName: suite)!
            let factory = LanternVaultFactory(service: "local.lantern.apple.device.uitest")
            let registry = ServerRegistry(storage: defaults, vaults: factory)
            let preference = OriginPreference(defaults: defaults)
            let legacy = factory.vault(account: ServerRegistry.legacyAccount)
            let testModel = AppModel(registry: registry, originPreference: preference, legacyVault: legacy,
                                     isolatedForUITests: true, device: device)
            testModel.resetForUITest()
            defaults.removePersistentDomain(forName: suite)
            _model = State(initialValue: testModel)
            return
        }
        #endif
        let factory = LanternVaultFactory()
        let registry = ServerRegistry(storage: UserDefaults.standard, vaults: factory)
        let preference = OriginPreference()
        let legacy = factory.vault(account: ServerRegistry.legacyAccount)
        let model = AppModel(registry: registry, originPreference: preference, legacyVault: legacy, device: device)
        _model = State(initialValue: model)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(LanternTheme.amber)
                .modifier(ConnectLinkHandler(model: model))
                .modifier(MemoryWarningHandler(model: model))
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

    private func hide() {
        #if os(iOS)
        let application = UIApplication.shared
        var identifier = UIBackgroundTaskIdentifier.invalid
        identifier = application.beginBackgroundTask(withName: "lantern.close") {
            application.endBackgroundTask(identifier)
            identifier = .invalid
        }
        model.hidden()
        Task {
            try? await Task.sleep(for: .seconds(16))
            if identifier != .invalid { application.endBackgroundTask(identifier) }
        }
        #else
        model.hidden()
        #endif
    }
}

struct ConnectLinkHandler: ViewModifier {
    let model: AppModel

    func body(content: Content) -> some View {
        #if os(iOS)
        content.onOpenURL { url in model.receiveConnectLink(url) }
        #else
        content
        #endif
    }
}

struct MemoryWarningHandler: ViewModifier {
    let model: AppModel

    func body(content: Content) -> some View {
        #if os(iOS)
        content.onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            model.memoryWarning()
        }
        #else
        content
        #endif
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
            case let .profileClearing(notice): ProfileClearingView(notice: notice)
            case let .pin(profile): PinView(profile: profile)
            case .home:
                ShellView(destination: .home) { HomeView() }
            case .library:
                ShellView(destination: .library) { LibraryView() }
            case .channels:
                ShellView(destination: .channels) { ChannelsView() }
            case .saved:
                ShellView(destination: .saved) { SavedView() }
            case .servers:
                ShellView(destination: nil) { ServersView() }
            case let .connectLink(origin):
                ConnectLinkConfirmationView(origin: origin)
            case let .title(titleId):
                ShellView(destination: .library) { TitleView(titleId: titleId) }
            case let .episode(titleId, episodeId):
                ShellView(destination: .library) { EpisodeView(titleId: titleId, episodeId: episodeId) }
            case let .versions(titleId, episodeId):
                ShellView(destination: .library) { VersionsView(titleId: titleId, episodeId: episodeId) }
            case let .channel(channelId, notice):
                ShellView(destination: .channels) { ChannelView(channelId: channelId, notice: notice) }
            case .recordings:
                ShellView(destination: .channels) { RecordingsView() }
            case let .recording(recordingId):
                ShellView(destination: .channels) { RecordingView(recordingId: recordingId) }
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
        .id(model.generation)
    }
}
