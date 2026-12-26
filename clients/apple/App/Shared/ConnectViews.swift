import Foundation
import LanternCore
import SwiftUI
import UIKit

private struct LanternTextContentType: ViewModifier {
    let type: UITextContentType?

    func body(content: Content) -> some View {
        #if os(iOS)
        content.textContentType(type)
        #else
        content
        #endif
    }
}

struct ConnectionScreen<Content: View>: View {
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    let title: String
    var notice: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        let idiom = LanternMetrics.currentIdiom
        let compactHeight = verticalSizeClass == .compact
        ScrollView {
            VStack(spacing: compactHeight ? 8 : 16) {
                LanternWordmark(height: idiom == .tv ? 44 : (compactHeight ? 20 : 28))
                Text(title)
                    .font(LanternType.page)
                    .tracking(LanternType.tracking(.page))
                    .foregroundStyle(LanternTheme.primary)
                    .multilineTextAlignment(.center)
                    .accessibilityAddTraits(.isHeader)
                if let notice, !notice.isEmpty {
                    Text(notice)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.danger)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("notice")
                }
                content()
            }
            .padding(.horizontal, idiom == .tv ? 96 : 16)
            .padding(.vertical, idiom == .tv ? 54 : (compactHeight ? 8 : 20))
            .frame(maxWidth: idiom == .tv ? 820 : 460)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .background(LanternTheme.canvas.ignoresSafeArea())
        .foregroundStyle(LanternTheme.primary)
    }
}

struct ConnectView: View {
    @Environment(AppModel.self) private var model
    let problem: String?
    @State private var address = ""
    @State private var cleartext = false
    @State private var pendingRemoval: ServerOrigin?

    var body: some View {
        ConnectionScreen(title: "Connect to your Lantern", notice: problem) {
            VStack(alignment: .leading, spacing: 10) {
                Text("Enter the address of your Lantern server.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
                TextField("https://lantern.example.net", text: $address)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.primary)
                    .modifier(LanternTextContentType(type: .URL))
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    #endif
                    .textFieldStyle(.plain)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .frame(minHeight: 48)
                    .background(LanternTheme.panel)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.outline, lineWidth: 1))
                    .accessibilityLabel("Lantern server address")
                    .accessibilityIdentifier("server-address")
                if let home = model.suggestedHome {
                    HStack(spacing: 8) {
                        Text("Suggested home")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                        Button("Use \(home.value)") {
                            address = home.value
                            cleartext = false
                        }
                        .buttonStyle(.plain)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.amber)
                    }
                }
                Text("For example, https://lantern.example.net")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
                Toggle("Allow unencrypted local network connection (http:// on a home network only)", isOn: $cleartext)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.primary)
                    .tint(LanternTheme.amber)
                    .accessibilityIdentifier("allow-cleartext")
                Button("Continue") {
                    model.connect(address: address, allowCleartext: cleartext)
                }
                .buttonStyle(LanternButtonStyle(kind: .primary, fullWidth: true))
                .accessibilityIdentifier("connect")
                Text("Unencrypted connections can be read by other devices on the same network. Lantern allows them only for local addresses such as 192.168.x.x, 10.x.x.x or a .local name, and never follows a redirect to another server.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
                savedServers
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onAppear {
            if address.isEmpty {
                if let suggested = model.suggestedHome {
                    address = suggested.value
                    cleartext = suggested.isCleartext
                } else if let origin = model.origin {
                    address = origin.value
                    cleartext = origin.isCleartext
                }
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

    @ViewBuilder
    private var savedServers: some View {
        let origins = model.registry.origins
        if !origins.isEmpty {
            Divider().overlay(LanternTheme.hairline).padding(.vertical, 4)
            Text("Saved servers")
                .font(LanternType.rail)
                .tracking(LanternType.tracking(.rail))
                .foregroundStyle(LanternTheme.primary)
            ForEach(origins, id: \.value) { origin in
                let selected = origin.value == model.registry.selected?.value
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .center, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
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
                        Button("Connect") {
                            model.switchServer(origin)
                        }
                        .buttonStyle(LanternButtonStyle(kind: .primary))
                        Button("Remove", role: .destructive) {
                            pendingRemoval = origin
                        }
                        .buttonStyle(LanternButtonStyle(kind: .destructive))
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(LanternTheme.panel)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            }
            if model.registry.origins.count >= ServerRegistry.maxOrigins {
                Text("Remove a saved server before adding another.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
        }
    }
}

struct ConnectingView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ConnectionScreen(title: "Connecting to Lantern") {
            if let origin = model.origin {
                Text("Server: \(origin.value)")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
            }
            ProgressView().tint(LanternTheme.amber)
        }
    }
}

struct SavedOutageView: View {
    @Environment(AppModel.self) private var model
    let message: String

    var body: some View {
        ConnectionScreen(title: "Connecting to Lantern", notice: message) {
            VStack(spacing: 10) {
                if let origin = model.origin {
                    Text(origin.value)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                }
                Button("Retry connection") { model.start(forcePairing: false) }
                    .buttonStyle(LanternButtonStyle(kind: .primary, fullWidth: true))
                Button("Change server") { model.replace(.connect(problem: nil)) }
                    .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
                Button("Remove the saved sign-in from this device", role: .destructive) {
                    model.forgetSavedAfterOutage()
                }
                .buttonStyle(LanternButtonStyle(kind: .destructive, fullWidth: true))
            }
        }
    }
}

struct PairingView: View {
    @Environment(AppModel.self) private var model
    let notice: String?
    @State private var code: String?
    @State private var status = ""
    @State private var expiresAt: Double?
    @State private var remember = true
    @State private var attempt = 0

    var body: some View {
        ConnectionScreen(title: "Connect this device", notice: notice) {
            VStack(alignment: .leading, spacing: 12) {
                if let origin = model.origin {
                    Text("Connecting to \(origin.value)")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                }
                if let code {
                    Text("Open Lantern → Library and settings → Connect a device and enter this code.")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                    Text("\(code.prefix(4)) \(code.suffix(4))")
                        .font(LanternType.monospacedCode(Self.codeSize))
                        .foregroundStyle(LanternTheme.amber)
                        .minimumScaleFactor(0.5)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 8)
                        .accessibilityLabel("Connection code " + code.map(String.init).joined(separator: " "))
                        .accessibilityIdentifier("pair-code")
                    if let expiresAt {
                        TimelineView(.periodic(from: Date(), by: 1)) { context in
                            let remaining = max(0, Int(((expiresAt - context.date.timeIntervalSince1970 * 1000) / 1000).rounded(.up)))
                            Text("Expires in \(remaining / 60):\(String(format: "%02d", remaining % 60))")
                                .font(LanternType.metadata.monospacedDigit())
                                .foregroundStyle(LanternTheme.muted)
                        }
                    }
                    Text("Only approve a code you can see on this screen. It expires in five minutes.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                    Toggle("Remember this device securely", isOn: $remember)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.primary)
                        .tint(LanternTheme.amber)
                        .accessibilityIdentifier("remember")
                }
                Text(status.isEmpty ? "Waiting for approval on your server…" : status)
                    .font(LanternType.body)
                    .foregroundStyle(status.isEmpty ? LanternTheme.secondary : LanternTheme.danger)
                    .accessibilityIdentifier("pair-status")
                Button("Get a new code") {
                    attempt += 1
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
                Button("Change server") { model.replace(.connect(problem: nil)) }
                    .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: attempt) { await pair() }
    }

    static var codeSize: CGFloat {
        switch LanternMetrics.currentIdiom {
        case .tv: return 96
        case .pad: return 56
        default: return 44
        }
    }

    @MainActor
    private func pair() async {
        code = nil
        status = ""
        expiresAt = nil
        let ticket = model.ticket
        guard let http = try? model.api() else { return }
        let reply: JSONObject
        do {
            guard let object = try await http.send(path: "tv-pairing", method: "POST",
                                                   body: .object(JSONObject([("label", .string(model.device.pairingLabel))])),
                                                   profile: nil, authorization: .none).objectValue else {
                throw LanternError.unreadable
            }
            reply = object
        } catch {
            status = LanternError.text(error)
            return
        }
        guard let token = reply.string("token"), CredentialStore.validToken(token),
              let shown = reply.string("code"), shown.count == 8,
              shown.allSatisfy({ ("A" ... "Z").contains($0) || ("2" ... "9").contains($0) }),
              let deadline = reply.number("expiresAt"), deadline.isFinite, deadline > 0, deadline <= AppleRelease.maxSafeInteger else {
            status = "Lantern sent a pairing reply this app cannot read."
            return
        }
        guard model.isCurrent(ticket) else { return }
        code = shown
        expiresAt = deadline
        while !Task.isCancelled {
            if Date().timeIntervalSince1970 * 1000 >= deadline {
                status = "This code expired. Get a new code to connect."
                code = nil
                expiresAt = nil
                return
            }
            do {
                let state = try await http.send(path: "tv-pairing/status", method: "GET", body: nil, profile: nil,
                                                authorization: .pairing(token)).objectValue
                if Task.isCancelled { return }
                guard model.isCurrent(ticket) else { return }
                if state?.string("state") == "approved" {
                    do {
                        _ = try await model.completePairing(token: token, grantExpiry: state?.number("expiresAt") ?? 0,
                                                            remember: remember, ticket: ticket)
                    } catch {
                        status = LanternError.text(error)
                    }
                    return
                }
                status = ""
            } catch let error as LanternError where error.status == 401 {
                status = error.message
                code = nil
                expiresAt = nil
                return
            } catch is CancellationError {
                return
            } catch {
                if !model.isCurrent(ticket) { return }
                status = "Waiting for the server. Check your connection; the code is still shown above."
            }
            do {
                try await Task.sleep(for: .seconds(2.5))
            } catch {
                return
            }
        }
    }
}

struct ProfilesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    let notice: String?
    @State private var message = ""
    @State private var busyProfileId: String?

    var body: some View {
        GeometryReader { geometry in
            let idiom = LanternMetrics.currentIdiom
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: idiom, dynamicType: dynamicType)
            let profiles = model.bootstrap?.profiles ?? []
            let accounts = Set(profiles.map(\.accountName))
            let maxWidth: CGFloat = idiom == .tv ? 1400 : (idiom == .pad ? 900 : 560)
            let contentWidth = min(maxWidth, geometry.size.width - metrics.gutter * 2)
            let spacing: CGFloat = idiom == .tv ? 40 : (idiom == .pad ? 28 : 20)
            let baseColumns = idiom == .tv ? 6 : (idiom == .pad ? 5 : (geometry.size.width < 360 ? 2 : 3))
            let columns = max(1, min(baseColumns, max(1, profiles.count)))
            let gapTotal = CGFloat(max(0, columns - 1)) * spacing
            let tile = max(72, min(metrics.avatarTile, (contentWidth - gapTotal) / CGFloat(columns)))
            let gridColumns = Array(repeating: GridItem(.flexible(), spacing: spacing, alignment: .top), count: columns)
            ScrollView {
                VStack(spacing: 20) {
                    LanternWordmark(height: idiom == .tv ? 44 : 28)
                    Text("Who’s watching?")
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .multilineTextAlignment(.center)
                        .accessibilityAddTraits(.isHeader)
                    if let notice, !notice.isEmpty {
                        Text(notice)
                            .font(LanternType.body)
                            .foregroundStyle(LanternTheme.danger)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("notice")
                    }
                    if !message.isEmpty {
                        Text(message)
                            .font(LanternType.body)
                            .foregroundStyle(LanternTheme.danger)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("notice")
                    }
                    if profiles.isEmpty {
                        Text("No profiles are available for this device. Ask the household manager to check its access.")
                            .font(LanternType.body)
                            .foregroundStyle(LanternTheme.secondary)
                            .multilineTextAlignment(.center)
                        Button("Retry") { model.start(forcePairing: false) }
                            .buttonStyle(LanternButtonStyle(kind: .primary))
                    } else {
                        LazyVGrid(columns: gridColumns, spacing: spacing) {
                            ForEach(profiles) { profile in
                                profileButton(profile, tile: tile, accounts: accounts, profiles: profiles)
                            }
                        }
                        .frame(maxWidth: contentWidth)
                    }
                    if let origin = model.origin {
                        HStack(alignment: .center, spacing: 12) {
                            Text(origin.value)
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.muted)
                                .lineLimit(1)
                            Button("Change server") { model.replace(.connect(problem: nil)) }
                                .buttonStyle(LanternButtonStyle(kind: .secondary))
                        }
                    }
                    #if os(iOS)
                    if let coordinator = model.update, let release = coordinator.bannerRelease {
                        Text("Lantern \(release.versionName) is available · Choose a profile to install")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                            .multilineTextAlignment(.center)
                    }
                    #endif
                    Button("Disconnect this device") { model.go(.disconnect) }
                        .buttonStyle(LanternButtonStyle(kind: .destructive))
                }
                .padding(.horizontal, metrics.gutter)
                .padding(.vertical, idiom == .tv ? 54 : 24)
                .frame(maxWidth: maxWidth)
                .frame(maxWidth: .infinity, alignment: .center)
            }
            .background(LanternTheme.canvas.ignoresSafeArea())
            .foregroundStyle(LanternTheme.primary)
        }
        .modifier(ProfilesUpdateRefresh())
    }

    private func profileButton(_ profile: Profile, tile: CGFloat, accounts: Set<String>, profiles: [Profile]) -> some View {
        let accountSuffix = accounts.count > 1 && !profile.accountName.isEmpty ? profile.accountName : nil
        let caption = [profile.locked ? "PIN" : nil, profile.ageLimit.map { "Up to age \($0)" }, accountSuffix]
            .compactMap { $0 }.joined(separator: " · ")
        return Button {
            if profile.locked {
                model.go(.pin(profile))
            } else {
                let ticket = model.ticket
                busyProfileId = profile.id
                Task {
                    do {
                        try await model.selectProfile(profile, pin: nil, ticket: ticket)
                    } catch {
                        if model.isCurrent(ticket) { message = LanternError.text(error) }
                    }
                    busyProfileId = nil
                }
            }
        } label: {
            VStack(spacing: 10) {
                ProfileAvatarView(profile: profile, size: tile)
                Text(profile.name)
                    .font(LanternType.card)
                    .foregroundStyle(LanternTheme.primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                if !caption.isEmpty {
                    Text(caption)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                }
            }
            .frame(width: tile, alignment: .top)
            .contentShape(Rectangle())
            .opacity(busyProfileId == nil || busyProfileId == profile.id ? 1 : 0.55)
        }
        .buttonStyle(.plain)
        .disabled(busyProfileId != nil)
        .accessibilityIdentifier("profile-\(profile.name)")
        .accessibilityLabel(caption.isEmpty ? profile.name : "\(profile.name), \(caption)")
    }
}

struct ProfileClearingView: View {
    @Environment(AppModel.self) private var model
    let notice: String?

    var body: some View {
        ConnectionScreen(title: "Switching profile", notice: notice) {
            VStack(spacing: 12) {
                if notice == nil {
                    ProgressView().tint(LanternTheme.amber)
                    Text("Closing your profile on this server and on this device…")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                        .multilineTextAlignment(.center)
                } else {
                    Text("This device stays locked until the server confirms the profile switch. Your saved sign-in is kept.")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                        .multilineTextAlignment(.center)
                    Button("Retry profile switch") {
                        model.retryProfileClear()
                    }
                    .buttonStyle(LanternButtonStyle(kind: .primary, fullWidth: true))
                    .accessibilityIdentifier("retry-profile-clear")
                }
            }
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .accessibilityIdentifier("profile-clearing")
    }
}

private struct ProfilesUpdateRefresh: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        #if os(iOS)
        content.task { model.update?.refresh() }
        #else
        content
        #endif
    }
}

struct PinView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let profile: Profile
    @State private var pin = ""
    @State private var message = ""
    @State private var busy = false

    var body: some View {
        ConnectionScreen(title: "PIN for \(profile.name)", notice: message.isEmpty ? nil : message) {
            VStack(spacing: 16) {
                HStack {
                    Button {
                        pin = ""
                        model.back()
                    } label: {
                        Label("Back", systemImage: "chevron.left")
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                    .accessibilityIdentifier("back")
                    Spacer(minLength: 0)
                }
                ProfileAvatarView(profile: profile, size: 72)
                SecureField("4–8 digits", text: $pin)
                    .font(.system(size: 26, weight: .semibold, design: .monospaced))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(LanternTheme.primary)
                    .modifier(LanternTextContentType(type: .oneTimeCode))
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .keyboardType(.numberPad)
                    .textInputAutocapitalization(.never)
                    #endif
                    .textFieldStyle(.plain)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: 280, minHeight: 56)
                    .background(LanternTheme.panel)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.outline, lineWidth: 1))
                    .disabled(busy)
                    .accessibilityLabel("PIN for \(profile.name)")
                    .accessibilityIdentifier("pin")
                    .onChange(of: pin) { _, value in
                        let filtered = String(value.filter { $0.isASCII && $0.isNumber }.prefix(8))
                        if filtered != pin { pin = filtered }
                    }
                if busy { ProgressView().tint(LanternTheme.amber) }
                keypad
                if let profileAge = profile.ageLimit {
                    Text("This profile is limited to age \(profileAge).")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { pin = "" }
        }
        .onChange(of: model.generation) { _, _ in
            pin = ""
            message = ""
        }
        .onDisappear {
            pin = ""
        }
        .modifier(BackCommand(enabled: true) {
            pin = ""
            model.back()
        })
    }

    private var canSubmit: Bool {
        (4 ... 8).contains(pin.count) && pin.unicodeScalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
    }

    private var keypad: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 3), spacing: 10) {
            ForEach(["1", "2", "3", "4", "5", "6", "7", "8", "9"], id: \.self) { digit in
                keyButton(label: digit, accessibilityLabel: digit, action: { append(digit) })
            }
            keyButton(label: "delete.left", isSymbol: true, accessibilityLabel: "Delete digit", action: {
                if !pin.isEmpty { pin.removeLast() }
            })
            keyButton(label: "0", accessibilityLabel: "0", action: { append("0") })
            Button("Confirm") {
                submit()
            }
            .buttonStyle(LanternButtonStyle(kind: .primary, fullWidth: true))
            .frame(minHeight: 52)
            .disabled(busy || !canSubmit)
            .accessibilityLabel("Confirm PIN")
        }
        .frame(maxWidth: 360)
    }

    private func keyButton(label: String, isSymbol: Bool = false, accessibilityLabel: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            if isSymbol {
                Image(systemName: label)
                    .font(.system(size: 20, weight: .semibold))
            } else {
                Text(label)
                    .font(.system(size: 22, weight: .semibold))
            }
        }
        .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
        .frame(minHeight: 52)
        .disabled(busy)
        .accessibilityLabel(accessibilityLabel)
    }

    private func append(_ digit: String) {
        guard !busy, pin.count < 8 else { return }
        pin += digit
    }

    private func submit() {
        guard !busy, canSubmit else { return }
        let value = pin
        pin = ""
        message = ""
        busy = true
        let ticket = model.ticket
        Task {
            do {
                try await model.selectProfile(profile, pin: value, ticket: ticket)
            } catch {
                if model.isCurrent(ticket) {
                    if let error = error as? LanternError, error.status == 429 {
                        message = error.message
                    } else {
                        message = LanternError.text(error)
                    }
                }
            }
            pin = ""
            busy = false
        }
    }
}

struct ConnectLinkConfirmationView: View {
    @Environment(AppModel.self) private var model
    let origin: ServerOrigin

    var body: some View {
        ConnectionScreen(title: "Open this Lantern server?") {
            VStack(alignment: .leading, spacing: 14) {
                Text("This link asks Lantern to connect to:")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
                Text(origin.value)
                    .font(LanternType.monospacedCode(17))
                    .foregroundStyle(LanternTheme.primary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(LanternTheme.panel)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.outline, lineWidth: 1))
                if let current = model.origin, current.value != origin.value {
                    Text("You are currently connected to \(current.value). Switching closes playback and returns to this server’s profile picker.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
                Text("Lantern never pairs this device automatically. Pairing still needs a code approved by a household manager.")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
                Button("Switch to this server") {
                    model.confirmConnectLink(origin)
                }
                .buttonStyle(LanternButtonStyle(kind: .primary, fullWidth: true))
                .accessibilityIdentifier("connect-link-confirm")
                Button("Cancel") {
                    model.cancelConnectLink()
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
                .accessibilityIdentifier("connect-link-cancel")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .modifier(BackCommand(enabled: true) { model.cancelConnectLink() })
    }
}

struct DisconnectView: View {
    @Environment(AppModel.self) private var model
    @State private var busy = false

    var body: some View {
        ConnectionScreen(title: "Disconnect this device?") {
            VStack(alignment: .leading, spacing: 12) {
                Text("This revokes this device’s sign-in on the server and removes it from this device. Connecting again needs a new code approved by a household manager.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
                Button("Disconnect", role: .destructive) {
                    busy = true
                    Task { await model.confirmDisconnect() }
                }
                .buttonStyle(LanternButtonStyle(kind: .destructive, fullWidth: true))
                .disabled(busy)
                .accessibilityIdentifier("confirm-disconnect")
                Button("Cancel") { model.back() }
                    .buttonStyle(LanternButtonStyle(kind: .secondary, fullWidth: true))
                    .disabled(busy)
            }
        }
        .modifier(BackCommand(enabled: !busy) { if !busy { model.back() } })
    }
}

struct DisconnectFailedView: View {
    @Environment(AppModel.self) private var model
    let message: String

    var body: some View {
        ConnectionScreen(title: "Disconnect this device", notice: message) {
            VStack(alignment: .leading, spacing: 12) {
                Text("You can retry, or remove the saved sign-in from this device only. A household manager can still revoke it from Manage household → devices.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
                Button("Retry disconnect") { Task { await model.confirmDisconnect() } }
                    .buttonStyle(LanternButtonStyle(kind: .primary, fullWidth: true))
                Button("Remove from this device only", role: .destructive) { model.removeLocalOnly() }
                    .buttonStyle(LanternButtonStyle(kind: .destructive, fullWidth: true))
            }
        }
        .modifier(BackCommand(enabled: !model.erasure.isPending) { model.back() })
    }
}
