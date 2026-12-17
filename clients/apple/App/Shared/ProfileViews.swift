import Foundation
import LanternCore
import SwiftUI
import UIKit

struct ProfileSheet: View {
    @Environment(AppModel.self) private var model
    let onClose: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .center) {
                    Text("Profile")
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    Button {
                        onClose()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(LanternTheme.secondary)
                            .frame(width: 44, height: 44)
                            .background(Circle().fill(LanternTheme.elevated))
                            .overlay(Circle().strokeBorder(LanternTheme.hairline, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close")
                }
                if let profile = model.profile {
                    HStack(alignment: .center, spacing: 14) {
                        ProfileAvatarView(profile: profile, size: 72)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(profile.name)
                                .font(LanternType.rail)
                                .tracking(LanternType.tracking(.rail))
                                .foregroundStyle(LanternTheme.primary)
                            if !profile.accountName.isEmpty {
                                Text(profile.accountName)
                                    .font(LanternType.metadata)
                                    .foregroundStyle(LanternTheme.secondary)
                            }
                            if let age = profile.ageLimit {
                                Text("Up to age \(age)")
                                    .font(LanternType.metadata)
                                    .foregroundStyle(LanternTheme.muted)
                            }
                        }
                    }
                    if let origin = model.origin {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Server")
                                .font(LanternType.eyebrow)
                                .tracking(LanternType.tracking(.eyebrow))
                                .foregroundStyle(LanternTheme.muted)
                            Text(origin.value)
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.secondary)
                        }
                    }
                }
                if let warning = model.storageWarning {
                    Text(warning)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.danger)
                }
                VStack(alignment: .leading, spacing: 10) {
                    Button("Switch profile") {
                        model.switchProfile()
                        onClose()
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
                    Button("Servers") {
                        onClose()
                        model.go(.servers)
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
                }
                UpdateCard()
                Button("Disconnect") {
                    onClose()
                    model.go(.disconnect)
                }
                .buttonStyle(LanternButtonStyle(kind: .destructive, fullWidth: true))
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(LanternTheme.panel)
        .foregroundStyle(LanternTheme.primary)
        .onDisappear {
            #if os(iOS)
            model.update?.cancelPendingActions()
            #endif
        }
    }
}

struct ServersView: View {
    @Environment(AppModel.self) private var model
    @State private var pendingRemoval: ServerOrigin?

    var body: some View {
        Page(title: "Servers") {
            if let warning = model.storageWarning {
                Text(warning)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.danger)
            }
            Text("This device remembers up to \(ServerRegistry.maxOrigins) servers. Each server keeps its own sign-in.")
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.muted)
            let origins = model.registry.origins
            if origins.isEmpty {
                EmptyState(systemImage: "server.rack",
                           title: "No saved servers",
                           message: "Connect to your Lantern server to remember it here.",
                           actionTitle: "Add a server",
                           action: { model.replace(.connect(problem: nil)) })
            }
            ForEach(origins, id: \.value) { origin in
                let current = origin.value == model.origin?.value
                let selected = origin.value == model.registry.selected?.value
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 12) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(origin.host)
                                .font(LanternType.card)
                                .foregroundStyle(LanternTheme.primary)
                            Text(origin.isCleartext ? "Local network · http" : "Secure · https")
                                .font(LanternType.metadata)
                                .foregroundStyle(origin.isCleartext ? LanternTheme.amber : LanternTheme.muted)
                        }
                        Spacer(minLength: 0)
                        if selected {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(LanternTheme.amber)
                                .accessibilityLabel("Selected server")
                        }
                    }
                    HStack(spacing: 10) {
                        if current {
                            Text("Current server")
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.secondary)
                        } else {
                            Button("Connect") {
                                model.switchServer(origin)
                            }
                            .buttonStyle(LanternButtonStyle(kind: .primary))
                        }
                        Spacer(minLength: 0)
                        Button("Remove", role: .destructive) {
                            pendingRemoval = origin
                        }
                        .buttonStyle(LanternButtonStyle(kind: .destructive))
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(LanternTheme.panel)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            }
            Button("Add a server") {
                model.replace(.connect(problem: nil))
            }
            .buttonStyle(LanternButtonStyle(kind: .secondary))
            .disabled(origins.count >= ServerRegistry.maxOrigins)
            if origins.count >= ServerRegistry.maxOrigins {
                Text("Remove a saved server before adding another.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
        }
        .confirmationDialog("Remove from this device?",
                            isPresented: Binding(get: { pendingRemoval != nil }, set: { if !$0 { pendingRemoval = nil } }),
                            titleVisibility: .visible)
        {
            if let origin = pendingRemoval {
                Button("Remove \(origin.host)", role: .destructive) {
                    let target = origin
                    pendingRemoval = nil
                    model.removeServer(target)
                }
                Button("Cancel", role: .cancel) { pendingRemoval = nil }
            }
        } message: {
            Text("This forgets the saved sign-in for this server on this device. It does not revoke the device grant on the server.")
        }
    }
}

struct UpdateCard: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.down.circle")
                    .foregroundStyle(LanternTheme.amber)
                Text("About & updates")
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text("Lantern \(versionText)")
                    .font(LanternType.card)
                    .foregroundStyle(LanternTheme.primary)
                Text("Build \(buildText)")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
                if let origin = model.origin {
                    Text(origin.value)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
            #if os(iOS)
            if let coordinator = model.update {
                UpdateCardIOSContent(coordinator: coordinator)
            }
            #else
            Text("Updates for Apple TV are installed with your development or distribution tool.")
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.muted)
            #endif
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(LanternTheme.elevated)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
        .accessibilityIdentifier("update-card")
    }

    private var versionText: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.1.0"
    }

    private var buildText: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? "1"
    }
}

#if os(iOS)
private struct UpdateCardIOSContent: View {
    @Environment(AppModel.self) private var model
    let coordinator: UpdateCoordinator

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let home = coordinator.trustedHomeText {
                Text("Updates come from \(home)")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
            stateContent
            if let message = coordinator.actionMessage, !message.isEmpty {
                Text(message)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
            }
            HStack(spacing: 10) {
                Button(coordinator.state == .checking ? "Checking…" : "Check for updates") {
                    coordinator.checkForUpdates()
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .disabled(coordinator.state == .checking || coordinator.isWorking || !coordinator.isConfigured)
                .accessibilityIdentifier("check-updates")
            }
            if coordinator.hasStoreCapability {
                storeGrants
            }
        }
        .task(id: "\(model.visitID)-\(model.profile?.id ?? "")-\(coordinator.hasStoreCapability)") {
            if coordinator.hasStoreCapability {
                await coordinator.refreshGrants()
            }
        }
    }

    @ViewBuilder
    private var stateContent: some View {
        switch coordinator.state {
        case .idle:
            Text(coordinator.isConfigured ? "Check for a newer Lantern build from your trusted server." : "This build has no trusted update source. Open web settings to manage Lantern.")
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.secondary)
        case .checking:
            HStack(spacing: 8) {
                ProgressView().tint(LanternTheme.amber)
                Text("Checking for updates…")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
            }
        case .current:
            stateLine(systemImage: "checkmark.circle.fill", text: "Lantern is up to date.")
        case let .compatible(release):
            compatibleContent(release)
        case let .requiresNewerOS(release):
            VStack(alignment: .leading, spacing: 8) {
                Text("Requires iOS \(release.minOSVersionText).")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
                webSettingsLink
            }
        case .wrongChannel:
            VStack(alignment: .leading, spacing: 8) {
                Text("This update is for a different installation channel. Use Library and settings on the web to install it.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
                webSettingsLink
            }
        case .unavailable:
            VStack(alignment: .leading, spacing: 8) {
                Text(coordinator.isConfigured ? "No update is available from this server." : "This build has no trusted update source.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
                webSettingsLink
            }
        case let .handingOff(release):
            VStack(alignment: .leading, spacing: 8) {
                Text(coordinator.handoffMessage ?? (release.allowsOTA ? "Finish installing in iOS." : "Continue in your store."))
                    .font(LanternType.card)
                    .foregroundStyle(LanternTheme.primary)
                webSettingsLink
            }
        case let .retryable(message):
            VStack(alignment: .leading, spacing: 8) {
                Text(message)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.danger)
                webSettingsLink
            }
        }
    }

    @ViewBuilder
    private func compatibleContent(_ release: AppleRelease) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Lantern \(release.versionName) is available")
                .font(LanternType.rail)
                .tracking(LanternType.tracking(.rail))
                .foregroundStyle(LanternTheme.primary)
            Text("Version \(release.versionName) · iOS \(release.minOSVersionText) or later · \(sizeText(release.sizeBytes))")
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.secondary)
            if let home = coordinator.trustedHomeText {
                Text("From \(home)")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
            if release.allowsOTA {
                HStack(spacing: 10) {
                    Button("Install update") {
                        coordinator.installUpdate()
                    }
                    .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                    .disabled(coordinator.isWorking)
                    .accessibilityIdentifier("install-update")
                    Button("Later") {
                        coordinator.later()
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                }
            } else {
                let canEnroll = release.altstoreSourcePath == AppleRelease.altstoreTemplate
                if canEnroll {
                    Text("Anyone with this private link can download future Lantern builds until it expires or you revoke it.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                    HStack(spacing: 10) {
                        Button("Add to AltStore") {
                            coordinator.enrollStore(.altStoreClassic)
                        }
                        .buttonStyle(LanternButtonStyle(kind: .primary))
                        .disabled(coordinator.isWorking)
                        Button("Add to SideStore") {
                            coordinator.enrollStore(.sideStore)
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        .disabled(coordinator.isWorking)
                    }
                } else {
                    Text("This release cannot add a private store source directly. Open web settings to download the IPA and install it in your store.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                }
                if !coordinator.grants.isEmpty {
                    HStack(spacing: 10) {
                        Button("Open AltStore") {
                            coordinator.openStore(.altStoreClassic)
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        Button("Open SideStore") {
                            coordinator.openStore(.sideStore)
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    }
                }
                Text("Already using a store? Open its Updates screen, or download the IPA from web settings.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
                webSettingsLink
            }
        }
    }

    private var storeGrants: some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider().overlay(LanternTheme.hairline)
            Text("Private store sources")
                .font(LanternType.card)
                .foregroundStyle(LanternTheme.primary)
            if let message = coordinator.grantsMessage, !message.isEmpty {
                Text(message)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
            }
            if coordinator.grants.isEmpty {
                Text("No private store source is enrolled for this profile.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
            ForEach(coordinator.grants) { grant in
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(String(grant.id.prefix(8)) + "…")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.primary)
                        Text("Expires \(Date(timeIntervalSince1970: Double(grant.expiresAt) / 1000).formatted(date: .abbreviated, time: .shortened))")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                    Spacer(minLength: 0)
                    Button("Revoke", role: .destructive) {
                        coordinator.revokeGrant(grant)
                    }
                    .buttonStyle(LanternButtonStyle(kind: .destructive))
                    .disabled(coordinator.isWorking)
                }
            }
        }
    }

    private func stateLine(systemImage: String, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: systemImage)
                .foregroundStyle(LanternTheme.success)
            Text(text)
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.secondary)
        }
    }

    @ViewBuilder
    private var webSettingsLink: some View {
        if let url = webSettingsURL {
            Button("Open web settings") {
                if coordinator.trustedHome != nil {
                    coordinator.openWebSettings()
                } else {
                    UIApplication.shared.open(url)
                }
            }
            .buttonStyle(LanternButtonStyle(kind: .secondary))
        }
    }

    private var webSettingsURL: URL? {
        if let home = coordinator.trustedHome, let url = URL(string: home.value + "/library"), home.owns(url) {
            return url
        }
        if let origin = model.origin, let url = URL(string: origin.value + "/library"), origin.owns(url) {
            return url
        }
        return nil
    }

    private func sizeText(_ bytes: Int) -> String {
        let mib = Double(bytes) / 1_048_576
        if mib >= 10 { return String(format: "%.0f MiB", mib) }
        return String(format: "%.1f MiB", mib)
    }
}
#endif
