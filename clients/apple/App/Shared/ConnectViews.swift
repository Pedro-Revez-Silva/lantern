import LanternCore
import SwiftUI

struct ConnectView: View {
    @Environment(AppModel.self) private var model
    let problem: String?
    @State private var address = ""
    @State private var cleartext = false

    var body: some View {
        Page(title: "Connect to Lantern", notice: problem) {
            Text("Enter the address of your Lantern server. Use https:// for normal connections.")
            TextField("https://lantern.example.net", text: $address)
                .textContentType(.URL)
                .autocorrectionDisabled()
                #if os(iOS)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .textFieldStyle(.roundedBorder)
                #endif
                .accessibilityLabel("Lantern server address")
                .accessibilityIdentifier("server-address")
            Toggle("Allow unencrypted local network connection (http:// on a home network only)", isOn: $cleartext)
                .accessibilityIdentifier("allow-cleartext")
            Text("Unencrypted connections can be read by other devices on the same network. Lantern allows them only for local addresses such as 192.168.x.x, 10.x.x.x or a .local name, and never follows a redirect to another server.")
                .font(.footnote).foregroundStyle(.secondary)
            Button("Continue") { model.connect(address: address, allowCleartext: cleartext) }
                .accessibilityIdentifier("connect")
        }
        .onAppear {
            if address.isEmpty, let origin = model.origin {
                address = origin.value
                cleartext = origin.isCleartext
            }
        }
    }
}

struct ConnectingView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Page(title: "Connecting to Lantern") {
            if let origin = model.origin { Text("Server: \(origin.value)").font(.footnote).foregroundStyle(.secondary) }
            ProgressView()
        }
    }
}

/// A remembered sign-in could not be checked: keep it, retry, or remove it explicitly.
struct SavedOutageView: View {
    @Environment(AppModel.self) private var model
    let message: String

    var body: some View {
        Page(title: "Connecting to Lantern", notice: message) {
            Button("Retry connection") { model.start(forcePairing: false) }
            Button("Change server") { model.replace(.connect(problem: nil)) }
            Button("Remove the saved sign-in from this device", role: .destructive) { model.forgetSavedAfterOutage() }
        }
    }
}

struct PairingView: View {
    @Environment(AppModel.self) private var model
    let notice: String?
    @State private var code: String?
    @State private var status = ""
    @State private var expired = false
    @State private var remember = true
    @State private var attempt = 0

    var body: some View {
        Page(title: "Connect this device", notice: notice) {
            if let origin = model.origin { Text("Connecting to \(origin.value)").font(.footnote).foregroundStyle(.secondary) }
            if let code {
                Text("On your phone or computer, open Lantern → Library and settings → Connect a device, and enter this code.")
                Text("\(code.prefix(4)) \(code.suffix(4))")
                    .font(.system(size: Self.codeSize, weight: .bold, design: .monospaced))
                    .foregroundStyle(.tint)
                    .accessibilityLabel("Connection code " + code.map(String.init).joined(separator: " "))
                    .accessibilityIdentifier("pair-code")
                Text("Only approve a code you can see on this screen. It expires in five minutes.")
                    .font(.footnote).foregroundStyle(.secondary)
                Toggle("Remember this device securely", isOn: $remember).accessibilityIdentifier("remember")
            }
            if !status.isEmpty { Text(status).accessibilityIdentifier("pair-status") }
            Button("Get a new code") { attempt += 1 }
            Button("Change server") { model.replace(.connect(problem: nil)) }
        }
        .task(id: attempt) { await pair() }
    }

    #if os(tvOS)
    static let codeSize: CGFloat = 96
    #else
    static let codeSize: CGFloat = 44
    #endif

    /// The pairing token is held only in this task until approval; it is never shown or stored unapproved.
    private func pair() async {
        code = nil
        status = ""
        expired = false
        let ticket = model.ticket
        guard let http = try? model.api() else { return }
        let reply: JSONObject
        do {
            guard let object = try await http.send(path: "tv-pairing", method: "POST",
                                                   body: .object(JSONObject([("label", .string(model.device.pairingLabel))])),
                                                   profile: nil, authorization: .none).objectValue else { throw LanternError.unreadable }
            reply = object
        } catch {
            status = LanternError.text(error)
            return
        }
        guard let token = reply.string("token"), CredentialStore.validToken(token),
              let shown = reply.string("code"), shown.count == 8,
              shown.allSatisfy({ ("A" ... "Z").contains($0) || ("2" ... "9").contains($0) }),
              let expiresAt = reply.number("expiresAt") else {
            status = "Lantern sent a pairing reply this app cannot read."
            return
        }
        code = shown
        while !Task.isCancelled {
            // The pairing expiry is the server's; the device clock only paces this local wait.
            if Date().timeIntervalSince1970 * 1000 >= expiresAt {
                status = "This code expired. Get a new code to connect."
                code = nil
                return
            }
            do {
                let state = try await http.send(path: "tv-pairing/status", method: "GET", body: nil, profile: nil,
                                                authorization: .pairing(token)).objectValue
                if Task.isCancelled { return }
                if state?.string("state") == "approved" {
                    _ = try await model.completePairing(token: token, grantExpiry: state?.number("expiresAt") ?? 0,
                                                        remember: remember, ticket: ticket)
                    return
                }
                status = ""
            } catch let error as LanternError where error.status == 401 {
                status = error.message
                code = nil
                return
            } catch is CancellationError {
                return
            } catch {
                status = "Waiting for the server. Check your connection; the code is still shown above."
            }
            try? await Task.sleep(for: .seconds(2.5))
        }
    }
}

struct ProfilesView: View {
    @Environment(AppModel.self) private var model
    let notice: String?
    @State private var message = ""

    var body: some View {
        Page(title: "Who’s watching?", notice: notice) {
            let profiles = model.bootstrap?.profiles ?? []
            if profiles.isEmpty {
                Text("No profiles are available for this device. Ask the household manager to check its access.")
                Button("Retry") { model.start(forcePairing: false) }
            }
            let accounts = Set(profiles.map(\.accountName))
            ForEach(profiles) { profile in
                let suffix = [profile.locked ? "PIN" : nil, profile.ageLimit.map { "up to age \($0)" },
                              accounts.count > 1 && !profile.accountName.isEmpty ? profile.accountName : nil].compactMap { $0 }
                RowButton(title: profile.name, caption: suffix.joined(separator: " · ")) {
                    if profile.locked {
                        model.go(.pin(profile))
                    } else {
                        let ticket = model.ticket
                        Task {
                            do { try await model.selectProfile(profile, pin: nil, ticket: ticket) } catch { message = LanternError.text(error) }
                        }
                    }
                }
                .accessibilityIdentifier("profile-\(profile.name)")
            }
            if !message.isEmpty { Text(message).foregroundStyle(.orange) }
            Button("Disconnect this device") { model.go(.disconnect) }
        }
    }
}

struct PinView: View {
    @Environment(AppModel.self) private var model
    let profile: Profile
    @State private var pin = ""
    @State private var message = ""
    @State private var busy = false

    var body: some View {
        Page(title: "PIN for \(profile.name)", notice: message) {
            SecureField("Profile PIN", text: $pin)
                #if os(iOS)
                .keyboardType(.numberPad)
                .textFieldStyle(.roundedBorder)
                #endif
                .textContentType(.oneTimeCode)
                .accessibilityLabel("PIN for \(profile.name)")
                .accessibilityIdentifier("pin")
                .onChange(of: pin) { _, value in if value.count > 8 { pin = String(value.prefix(8)) } }
            Button("Unlock profile") {
                let value = pin
                pin = "" // Cleared after each attempt; never stored.
                busy = true
                let ticket = model.ticket
                Task {
                    do { try await model.selectProfile(profile, pin: value, ticket: ticket) } catch { message = LanternError.text(error) }
                    busy = false
                }
            }
            .disabled(busy)
        }
    }
}

/// Revoking is explicit: a stray press on Disconnect only opens this confirmation.
struct DisconnectView: View {
    @Environment(AppModel.self) private var model
    @State private var busy = false

    var body: some View {
        Page(title: "Disconnect this device?") {
            Text("This revokes this device’s sign-in on the server and removes it from this device. Connecting again needs a new code approved by a household manager.")
            Button("Disconnect", role: .destructive) {
                busy = true
                Task { await model.confirmDisconnect() }
            }
            .disabled(busy)
            .accessibilityIdentifier("confirm-disconnect")
            Button("Cancel") { model.back() }
        }
    }
}

struct DisconnectFailedView: View {
    @Environment(AppModel.self) private var model
    let message: String

    var body: some View {
        Page(title: "Disconnect this device", notice: message) {
            Text("You can retry, or remove the saved sign-in from this device only. A household manager can still revoke it from Manage household → devices.")
            Button("Retry disconnect") { Task { await model.confirmDisconnect() } }
            Button("Remove from this device only", role: .destructive) { model.removeLocalOnly() }
        }
    }
}
