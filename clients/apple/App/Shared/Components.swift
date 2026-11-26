import LanternCore
import SwiftUI

/// Honest loading: text while waiting, then content or an explicit error with Retry.
enum Load<Value> {
    case loading
    case loaded(Value)
    case failed(String)
}

extension LanternError {
    static func text(_ error: Error) -> String {
        (error as? LanternError)?.message ?? "Something went wrong. Try again."
    }
}

/// Common page frame: title, optional Back, the profile menu and a scrollable body.
struct Page<Content: View>: View {
    @Environment(AppModel.self) private var model
    let title: String
    var showsMenu = false
    var notice: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Layout.spacing) {
                HStack(spacing: Layout.spacing) {
                    if !model.route.isRoot {
                        Button("Back") { model.back() }
                            .accessibilityIdentifier("back")
                    }
                    Text(title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                }
                if showsMenu { MainMenu() }
                if let notice, !notice.isEmpty {
                    Text(notice).foregroundStyle(.orange).accessibilityIdentifier("notice")
                }
                content()
            }
            .padding(Layout.margin)
            .frame(maxWidth: Layout.readableWidth, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .modifier(BackCommand(enabled: !model.route.isRoot) { model.back() })
    }
}

/// tvOS Menu/Back moves back inside the app except on root screens, where the system leaves the app.
struct BackCommand: ViewModifier {
    let enabled: Bool
    let action: () -> Void

    func body(content: Content) -> some View {
        #if os(tvOS)
        if enabled {
            content.onExitCommand(perform: action)
        } else {
            content
        }
        #else
        content
        #endif
    }
}

struct MainMenu: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let profile = model.profile {
                Text("Profile: \(profile.name)" + (profile.ageLimit.map { " · up to age \($0)" } ?? ""))
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Layout.spacing) {
                    Button("Library") { model.go(.library) }
                    Button("Live TV") { model.go(.channels) }
                    Button("Recordings") { model.go(.recordings) }
                    Button("Switch profile") { model.switchProfile() }
                    Button("Disconnect") { model.go(.disconnect) }
                }
            }
            if let unsaved = model.unsaved, unsaved.profileId == model.profile?.id {
                UnsavedNotice(unsaved: unsaved)
            }
        }
    }
}

/// A final save that failed is offered once as an exact retry for the same profile.
struct UnsavedNotice: View {
    @Environment(AppModel.self) private var model
    let unsaved: UnsavedProgress
    @State private var result = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Your last playback position could not be saved.").foregroundStyle(.orange)
            HStack {
                Button("Retry saving position") {
                    busy = true
                    let ticket = model.ticket
                    Task {
                        do {
                            _ = try await model.call(unsaved.save.path, method: "POST", body: unsaved.save.body, ticket: ticket)
                            if model.unsaved == unsaved { model.unsaved = nil }
                            result = "Position saved."
                        } catch {
                            result = LanternError.text(error)
                        }
                        busy = false
                    }
                }
                .disabled(busy)
                Button("Discard unsaved position") { model.unsaved = nil }
            }
            if !result.isEmpty { Text(result).font(.footnote) }
        }
    }
}

struct LoadingView: View {
    let what: String

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text("Loading \(what)…").foregroundStyle(.secondary)
        }
    }
}

struct FailureView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(message).accessibilityIdentifier("failure")
            Button("Retry", action: retry)
        }
    }
}

/// A full-width selectable row (focusable with the Siri Remote, tappable on touch).
struct RowButton: View {
    let title: String
    var caption: String?
    var poster: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 14) {
                if let poster { ArtworkView(poster: poster) }
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).multilineTextAlignment(.leading)
                    if let caption, !caption.isEmpty {
                        Text(caption).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityElement(children: .combine)
    }
}

enum Layout {
    #if os(tvOS)
    static let margin: CGFloat = 60
    static let spacing: CGFloat = 24
    static let readableWidth: CGFloat = 1400
    #else
    static let margin: CGFloat = 16
    static let spacing: CGFloat = 12
    static let readableWidth: CGFloat = 900
    #endif
}
