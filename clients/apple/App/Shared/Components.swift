import LanternCore
import SwiftUI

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

struct OptionalAccessibilityIdentifier: ViewModifier {
    let identifier: String?

    func body(content: Content) -> some View {
        if let identifier {
            content.accessibilityIdentifier(identifier)
        } else {
            content
        }
    }
}

extension View {
    func lanternIdentifier(_ identifier: String?) -> some View {
        modifier(OptionalAccessibilityIdentifier(identifier: identifier))
    }
}

struct LanternFocusRing<Shape: InsettableShape>: ViewModifier {
    let shape: Shape
    #if os(tvOS)
    @Environment(\.isFocused) private var isFocused
    #endif

    func body(content: Content) -> some View {
        #if os(tvOS)
        content.overlay {
            if isFocused {
                shape.strokeBorder(LanternTheme.amber, lineWidth: 3)
            }
        }
        #else
        content
        #endif
    }
}

extension View {
    func lanternFocusRing<S: InsettableShape>(_ shape: S) -> some View {
        modifier(LanternFocusRing(shape: shape))
    }
}

extension View {
    @ViewBuilder
    func restorableFocus(_ binding: FocusState<String?>.Binding?, equals id: String) -> some View {
        #if os(tvOS)
        if let binding {
            focused(binding, equals: id)
        } else {
            self
        }
        #else
        self
        #endif
    }
}

@MainActor
enum FocusRestore {
    static func settle<Value: Hashable>(_ value: Value, in binding: FocusState<Value>.Binding, attempts: Int = 8,
                                        reveal: (() -> Void)? = nil) async
    {
        #if os(tvOS)
        for _ in 0 ..< attempts {
            await Task.yield()
            if Task.isCancelled || binding.wrappedValue == value { return }
            reveal?()
            binding.wrappedValue = value
            try? await Task.sleep(for: .milliseconds(60))
        }
        #endif
    }
}

#if os(tvOS)
struct SidePanelPresenter<Panel: View>: ViewModifier {
    let isPresented: Bool
    let width: CGFloat
    let onDismiss: () -> Void
    let onExit: (() -> Void)?
    @ViewBuilder let panel: () -> Panel
    @Namespace private var scope
    @Environment(\.resetFocus) private var resetFocus
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content
            .disabled(isPresented)
            .overlay {
                if isPresented {
                    ZStack(alignment: .trailing) {
                        LanternTheme.scrim.ignoresSafeArea()
                            .onTapGesture { onDismiss() }
                        panel()
                            .frame(width: width)
                            .frame(maxHeight: .infinity)
                            .background(LanternTheme.navigation)
                            .focusSection()
                            .focusScope(scope)
                            .onExitCommand(perform: onDismiss)
                            .task {
                                await Task.yield()
                                guard !Task.isCancelled else { return }
                                resetFocus(in: scope)
                            }
                    }
                }
            }
            .onExitCommand(perform: isPresented ? onDismiss : onExit)
            .onChange(of: isPresented) { _, presented in
                model.setSidePanelPresented(presented)
            }
            .onDisappear {
                if isPresented { model.setSidePanelPresented(false) }
            }
    }
}

extension View {
    func lanternSidePanel<Panel: View>(isPresented: Bool, width: CGFloat, onDismiss: @escaping () -> Void,
                                       onExit: (() -> Void)? = nil,
                                       @ViewBuilder panel: @escaping () -> Panel) -> some View
    {
        modifier(SidePanelPresenter(isPresented: isPresented, width: width, onDismiss: onDismiss, onExit: onExit,
                                    panel: panel))
    }
}
#endif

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
                        Button {
                            model.back()
                        } label: {
                            Label("Back", systemImage: "chevron.left")
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        .accessibilityIdentifier("back")
                    }
                    Text(title)
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                }
                if showsMenu { MainMenu() }
                if let notice, !notice.isEmpty {
                    Text(notice)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.danger)
                        .accessibilityIdentifier("notice")
                }
                content()
            }
            .padding(Layout.margin)
            .frame(maxWidth: Layout.readableWidth, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(LanternTheme.canvas)
        .foregroundStyle(LanternTheme.primary)
        .modifier(BackCommand(enabled: !model.route.isRoot) { model.back() })
    }
}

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
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button("Library") { model.go(.library) }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    Button("Live TV") { model.go(.channels) }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    Button("Saved") { model.go(.saved) }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    Button("Recordings") { model.go(.recordings) }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    Button("Switch profile") { model.switchProfile() }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    Button("Disconnect") { model.go(.disconnect) }
                        .buttonStyle(LanternButtonStyle(kind: .destructive))
                }
            }
            if let unsaved = model.unsaved, unsaved.matches(visitID: model.visitID, origin: model.origin, profileId: model.profile?.id) {
                UnsavedNotice(unsaved: unsaved)
            }
        }
    }
}

struct UnsavedNotice: View {
    @Environment(AppModel.self) private var model
    let unsaved: UnsavedProgress
    @State private var result = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Your last playback position could not be saved.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.danger)
            HStack(spacing: 10) {
                Button("Retry saving position") {
                    busy = true
                    let current = unsaved
                    Task {
                        result = await model.retryUnsaved(current)
                        busy = false
                    }
                }
                .disabled(busy)
                .buttonStyle(LanternButtonStyle(kind: .primary))
                Button("Discard unsaved position") { model.discardUnsaved(unsaved) }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
            }
            if !result.isEmpty {
                Text(result)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(LanternTheme.panel)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
    }
}

struct LoadingView: View {
    let what: String

    var body: some View {
        HStack(spacing: 10) {
            ProgressView().tint(LanternTheme.amber)
            Text("Loading \(what)…")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
        }
    }
}

struct FailureView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(message)
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.primary)
                .accessibilityIdentifier("failure")
            Button("Retry", action: retry)
                .buttonStyle(LanternButtonStyle(kind: .primary))
        }
    }
}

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
                    Text(title)
                        .font(LanternType.card)
                        .foregroundStyle(LanternTheme.primary)
                        .multilineTextAlignment(.leading)
                    if let caption, !caption.isEmpty {
                        Text(caption)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                            .multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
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

struct LanternButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        case secondary
        case destructive
    }

    var kind: Kind = .primary
    var showsPlayIcon = false
    var fullWidth = false

    func makeBody(configuration: Configuration) -> some View {
        LanternButtonChrome(kind: kind, showsPlayIcon: showsPlayIcon, fullWidth: fullWidth, isPressed: configuration.isPressed) {
            configuration.label
        }
    }

    private struct LanternButtonChrome<Content: View>: View {
        let kind: Kind
        let showsPlayIcon: Bool
        let fullWidth: Bool
        let isPressed: Bool
        let content: () -> Content
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        var body: some View {
            let height = LanternMetrics.defaultCTAHeight
            let radius = LanternMetrics.defaultControlRadius
            let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
            HStack(spacing: 8) {
                if showsPlayIcon {
                    Image(systemName: "play.fill").font(.system(size: height < 60 ? 13 : 22, weight: .semibold))
                }
                content()
            }
            .font(LanternType.action)
            .lineLimit(1)
            .foregroundStyle(foreground)
            .padding(.horizontal, 20)
            .padding(.vertical, 10)
            .frame(minHeight: height)
            .frame(maxWidth: fullWidth ? .infinity : nil)
            .background(background(shape: shape))
            .clipShape(shape)
            .overlay(overlay(shape: shape))
            .lanternFocusRing(shape)
            .contentShape(shape)
            .scaleEffect(isPressed && !reduceMotion ? 0.98 : 1)
            .animation(LanternMotion.pressAnimation(reduceMotion: reduceMotion), value: isPressed)
            .opacity(isPressed && isEnabled ? 0.96 : 1)
        }

        private var foreground: Color {
            guard isEnabled else { return LanternTheme.faint }
            switch kind {
            case .primary: return LanternTheme.onAmber
            case .secondary: return LanternTheme.primary
            case .destructive: return LanternTheme.danger
            }
        }

        @ViewBuilder
        private func background(shape: RoundedRectangle) -> some View {
            switch kind {
            case .primary:
                if isEnabled {
                    shape.fill(isPressed ? LanternTheme.amberPressed : LanternTheme.amber)
                } else {
                    shape.fill(LanternTheme.pressed)
                }
            case .secondary, .destructive:
                shape.fill(LanternTheme.elevated).overlay(shape.fill(isPressed ? LanternTheme.pressOverlay : Color.clear))
            }
        }

        @ViewBuilder
        private func overlay(shape: RoundedRectangle) -> some View {
            switch kind {
            case .primary:
                if !isEnabled {
                    shape.strokeBorder(LanternTheme.hairline, lineWidth: 1)
                }
            case .secondary, .destructive:
                shape.strokeBorder(Color.white.opacity(0.25), lineWidth: 1)
            }
        }
    }
}

struct IconAction: View {
    let systemName: String
    let label: String
    var active = false
    var identifier: String? = nil
    let action: () -> Void

    var body: some View {
        let side: CGFloat = LanternMetrics.currentIdiom == .tv ? 56 : 44
        let symbolSize: CGFloat = LanternMetrics.currentIdiom == .tv ? 24 : 20
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: symbolSize, weight: .semibold))
                .foregroundStyle(active ? LanternTheme.amber : LanternTheme.primary)
                .frame(width: side, height: side)
                .background(Circle().fill(active ? LanternTheme.amberTint : LanternTheme.elevated))
                .overlay(Circle().strokeBorder(active ? LanternTheme.amber.opacity(0.35) : LanternTheme.hairline, lineWidth: 1))
                .frame(minWidth: 44, minHeight: 44)
                .lanternFocusRing(Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .lanternIdentifier(identifier)
    }
}

struct HeroScrim: View {
    var compact = false

    var body: some View {
        ZStack {
            if compact {
                LinearGradient(colors: [LanternTheme.canvas.opacity(0.85), LanternTheme.canvas.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(maxHeight: .infinity, alignment: .top)
            } else {
                LinearGradient(stops: [
                    .init(color: LanternTheme.canvas, location: 0),
                    .init(color: LanternTheme.canvas.opacity(0.90), location: 0.22),
                    .init(color: LanternTheme.canvas.opacity(0.40), location: 0.55),
                    .init(color: LanternTheme.canvas.opacity(0), location: 0.80),
                ], startPoint: .leading, endPoint: .trailing)
            }
            LinearGradient(stops: [
                .init(color: LanternTheme.canvas.opacity(0), location: 0),
                .init(color: LanternTheme.canvas.opacity(0.35), location: 0.42),
                .init(color: LanternTheme.canvas.opacity(0.82), location: 0.66),
                .init(color: LanternTheme.canvas, location: 1),
            ], startPoint: .top, endPoint: .bottom)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct ProgressLine: View {
    let progress: Double?
    var label: String? = nil

    var body: some View {
        let height = LanternMetrics.defaultProgressHeight
        if let progress, progress.isFinite, progress >= 0 {
            let clamped = min(max(progress, 0), 1)
            GeometryReader { geometry in
                ZStack(alignment: .leading) {
                    Rectangle().fill(LanternTheme.progressTrack)
                    Rectangle().fill(LanternTheme.amber).frame(width: geometry.size.width * clamped)
                }
            }
            .frame(height: height)
            .clipped()
            .accessibilityElement(children: .ignore)
            .accessibilityHidden(label == nil)
            .accessibilityLabel(label ?? "Progress")
            .accessibilityValue("\(Int((clamped * 100).rounded()))%")
        }
    }
}

struct Rail<Content: View>: View {
    var title: String? = nil
    var onSeeAll: (() -> Void)? = nil
    var seeAllLabel = "See all"
    @ViewBuilder var content: () -> Content

    var body: some View {
        let gap: CGFloat = LanternMetrics.currentIdiom == .tv ? 28 : (LanternMetrics.currentIdiom == .pad ? 16 : 12)
        VStack(alignment: .leading, spacing: 12) {
            if title != nil || onSeeAll != nil {
                HStack(alignment: .firstTextBaseline) {
                    if let title {
                        Text(title)
                            .font(LanternType.rail)
                            .tracking(LanternType.tracking(.rail))
                            .foregroundStyle(LanternTheme.primary)
                            .accessibilityAddTraits(.isHeader)
                    }
                    Spacer(minLength: 0)
                    if let onSeeAll {
                        Button(seeAllLabel, action: onSeeAll)
                            .buttonStyle(.plain)
                            .font(LanternType.action)
                            .foregroundStyle(LanternTheme.amber)
                    }
                }
                .padding(.horizontal, LanternMetrics.currentIdiom == .tv ? 96 : (LanternMetrics.currentIdiom == .pad ? 24 : 16))
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: gap) {
                    content()
                }
                .padding(.horizontal, LanternMetrics.currentIdiom == .tv ? 96 : (LanternMetrics.currentIdiom == .pad ? 24 : 16))
                .padding(.vertical, 2)
            }
            .scrollClipDisabled()
        }
        .padding(.vertical, 2)
    }
}

struct PosterCard: View {
    @Environment(\.displayScale) private var displayScale
    let titleId: String
    let title: String
    var caption: String? = nil
    var poster: String? = nil
    var kind: String? = nil
    var year: Int? = nil
    var width: CGFloat? = nil
    var progress: Double? = nil
    var badge: String? = nil
    var watched: Bool = false
    var identifier: String? = nil
    let action: () -> Void

    var body: some View {
        let cardWidth = width ?? LanternMetrics.defaultPosterWidth
        let height = cardWidth * 1.5
        let radius: CGFloat = 10
        let pixels = max(1, Int((cardWidth * displayScale).rounded(.up)))
        Button(action: action) {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .topLeading) {
                    PosterArtView(raw: poster, role: .poster, widthPixels: pixels, titleId: titleId, title: title,
                                  kind: kind, year: year, cornerRadius: radius, aspectRatio: 2 / 3)
                        .frame(width: cardWidth, height: height)
                    if let badge {
                        Text(badge)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.primary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(LanternTheme.canvas.opacity(0.9))
                            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .padding(6)
                    }
                    if watched {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(LanternTheme.success)
                            .padding(6)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                    }
                    if let progress, progress.isFinite {
                        VStack {
                            Spacer()
                            ProgressLine(progress: progress, label: "\(title) progress")
                        }
                    }
                }
                .frame(width: cardWidth, height: height)
                .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(LanternType.card)
                        .foregroundStyle(LanternTheme.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    if let caption, !caption.isEmpty {
                        Text(caption)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                            .lineLimit(1)
                    }
                }
                .frame(width: cardWidth, alignment: .leading)
            }
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .lanternIdentifier(identifier)
    }

    private var accessibilityText: String {
        [title, caption, badge, watched ? "Watched" : nil].compactMap { $0 }.joined(separator: ". ")
    }
}

struct ContinueCard: View {
    @Environment(\.displayScale) private var displayScale
    let titleId: String
    let title: String
    var caption: String? = nil
    var poster: String? = nil
    var kind: String? = nil
    var year: Int? = nil
    var width: CGFloat? = nil
    var progress: Double? = nil
    let onOpen: () -> Void
    var onPlay: (() -> Void)? = nil

    var body: some View {
        let cardWidth = width ?? LanternMetrics.defaultContinueWidth
        let height = cardWidth * 9 / 16
        let pixels = max(1, Int((cardWidth * displayScale).rounded(.up)))
        VStack(alignment: .leading, spacing: 8) {
            Button(action: onOpen) {
                ZStack(alignment: .bottomLeading) {
                    PosterArtView(raw: poster, role: .backdrop, widthPixels: pixels, titleId: titleId, title: title,
                                  kind: kind, year: year, aspectRatio: 16 / 9)
                        .frame(width: cardWidth, height: height)
                    LinearGradient(colors: [.clear, .black.opacity(0.45)], startPoint: .top, endPoint: .bottom)
                    VStack(alignment: .leading, spacing: 0) {
                        Spacer()
                        if let progress, progress.isFinite {
                            ProgressLine(progress: progress, label: "\(title) progress")
                        }
                    }
                }
                .frame(width: cardWidth, height: height)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel([title, caption, progress.map { "\(Int(($0 * 100).rounded()))% watched" }].compactMap { $0 }.joined(separator: ". "))
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(LanternType.card)
                        .foregroundStyle(LanternTheme.primary)
                        .lineLimit(2)
                    if let caption, !caption.isEmpty {
                        Text(caption)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 0)
                if let onPlay {
                    IconAction(systemName: "play.fill", label: "Play \(title)", action: onPlay)
                }
            }
            .frame(width: cardWidth)
        }
    }
}

struct FilterPill: View {
    let title: String
    let selected: Bool
    var identifier: String? = nil
    let action: () -> Void

    var body: some View {
        let height: CGFloat = LanternMetrics.currentIdiom == .tv ? 44 : 36
        Button(action: action) {
            Text(title)
                .font(LanternType.action)
                .foregroundStyle(selected ? LanternTheme.amber : LanternTheme.secondary)
                .lineLimit(1)
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .frame(minHeight: height)
                .background(Capsule().fill(selected ? LanternTheme.amberTint : LanternTheme.panel))
                .overlay(Capsule().strokeBorder(selected ? LanternTheme.amber.opacity(0.35) : LanternTheme.hairline, lineWidth: 1))
                .lanternFocusRing(Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .lanternIdentifier(identifier)
    }
}

struct EmptyState: View {
    var systemImage: String? = nil
    let title: String
    let message: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 12) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 34, weight: .medium))
                    .foregroundStyle(LanternTheme.muted)
            }
            Text(title)
                .font(LanternType.rail)
                .tracking(LanternType.tracking(.rail))
                .foregroundStyle(LanternTheme.primary)
                .multilineTextAlignment(.center)
            Text(message)
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
                .multilineTextAlignment(.center)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(LanternButtonStyle(kind: .primary))
            }
        }
        .frame(maxWidth: 460, alignment: .center)
        .frame(maxWidth: .infinity, alignment: .center)
        .padding(24)
    }
}

struct InlineFailure: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(LanternTheme.danger)
            Text(message)
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
                .accessibilityIdentifier("failure")
            Spacer(minLength: 0)
            Button("Retry", action: retry)
                .buttonStyle(LanternButtonStyle(kind: .secondary))
        }
        .padding(12)
        .background(LanternTheme.panel)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
    }
}

struct SkeletonTile: View {
    var width: CGFloat? = nil
    var aspectRatio: CGFloat = 2 / 3
    var cornerRadius: CGFloat = 10
    var fillsAvailable: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        Group {
            if fillsAvailable {
                shape.fill(LanternTheme.artPlaceholder).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let width {
                shape.fill(LanternTheme.artPlaceholder).frame(width: width, height: width / aspectRatio)
            } else {
                shape.fill(LanternTheme.artPlaceholder).aspectRatio(aspectRatio, contentMode: .fit)
            }
        }
        .overlay(shape.strokeBorder(LanternTheme.hairline, lineWidth: 1))
        .opacity(reduceMotion ? 1 : (pulse ? 0.82 : 1))
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.2).repeatForever(autoreverses: true)) { pulse = true }
        }
        .accessibilityHidden(true)
    }
}
