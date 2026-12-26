import AVFoundation
import LanternCore
import SwiftUI
import UIKit

struct PreparingView: View {
    @Environment(AppModel.self) private var model
    let request: PlayRequest
    @State private var failure: String?

    var body: some View {
        Page(title: "Preparing playback…") {
            Text(request.label)
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.secondary)
            if let failure {
                Text(failure)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.danger)
                    .accessibilityIdentifier("failure")
                if case let .vod(target) = request, target.options.burnIn != nil {
                    if target.options.burnInMode == .forcedOnly {
                        Button("Show all captions") { retry(with: { $0.burnInMode = .all }) }
                            .buttonStyle(LanternButtonStyle(kind: .secondary))
                    }
                    Button("Turn off captions") {
                        retry(with: { $0.burnIn = nil; $0.burnInMode = .all; $0.subtitle = "off" })
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                } else {
                    Button("Retry") { model.replace(.preparing(request)) }
                        .buttonStyle(LanternButtonStyle(kind: .primary))
                }
            } else {
                HStack(spacing: 10) {
                    ProgressView().tint(LanternTheme.amber)
                    Text("Opening playback…")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                }
                Button("Cancel") { model.back() }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                    .accessibilityIdentifier("back")
            }
        }
        .task(id: model.generation) {
            failure = await PlaybackLauncher.open(request, model: model, ticket: model.ticket)
        }
    }

    private func retry(with change: (inout VodOptions) -> Void) {
        guard case var .vod(target) = request else { return }
        change(&target.options)
        model.replace(.preparing(.vod(target)))
    }
}

struct StoppedView: View {
    @Environment(AppModel.self) private var model
    let stopped: Stopped

    var body: some View {
        ZStack {
            LanternTheme.canvas.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Playback stopped")
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    Text(stopped.request.label)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                    Text(stopped.message)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                        .accessibilityIdentifier("stopped-message")
                    HStack(spacing: 10) {
                        Button(retryLabel) {
                            model.replace(.preparing(stopped.request))
                        }
                        .buttonStyle(LanternButtonStyle(kind: .primary))
                        .accessibilityIdentifier("retry")
                        Button("Back") {
                            model.replace(stopped.back)
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        .accessibilityIdentifier("back")
                    }
                }
                .padding(Layout.margin)
                .frame(maxWidth: Layout.readableWidth, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .foregroundStyle(LanternTheme.primary)
    }

    private var retryLabel: String {
        switch stopped.request {
        case let .vod(target) where target.start > 0: return "Retry at \(Clock.label(target.start))"
        case let .recording(_, start) where start > 0: return "Retry at \(Clock.label(start))"
        default: return "Retry"
        }
    }
}

struct VideoSurface: UIViewRepresentable {
    let player: AVPlayer

    final class LayerView: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    func makeUIView(context: Context) -> LayerView {
        let view = LayerView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        view.isAccessibilityElement = true
        view.accessibilityLabel = "Video"
        return view
    }

    func updateUIView(_ view: LayerView, context: Context) {
        if view.playerLayer.player !== player { view.playerLayer.player = player }
    }

    static func dismantleUIView(_ view: LayerView, coordinator: ()) {
        view.playerLayer.player = nil
    }
}

enum PlayerFocus: Hashable {
    case back
    case playPause
    case minus
    case plus
    case scrub
    case audio
    case captions
    case quality
    case version
    case direct
    case more
}

struct LiveProgrammeInfo: Equatable {
    let title: String
    let progress: Double?
    let next: String?
}

struct PlayerScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    let controller: PlayerController
    @State private var panel: Panel?
    @State private var scrubPreview: Double?
    @State private var isScrubbing = false
    @State private var receivedAt = ProcessInfo.processInfo.systemUptime
    @State private var elapsed = ProcessInfo.processInfo.systemUptime
    @FocusState private var focus: PlayerFocus?
    @State private var previousFocus: PlayerFocus?
    @State private var hideTask: Task<Void, Never>?

    enum Panel: String, Identifiable, Equatable {
        case audio
        case captions
        case quality
        case version
        case more

        var id: String { rawValue }
    }

    var body: some View {
        GeometryReader { geometry in
            ZStack {
                Color.black.ignoresSafeArea()
                VideoSurface(player: controller.player)
                    .ignoresSafeArea()
                    .onTapGesture { reveal() }
                VStack {
                    Spacer(minLength: 0)
                    if !controller.captionText.isEmpty {
                        Text(controller.captionText)
                            .font(Self.captionFont)
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(.black.opacity(0.55))
                            .accessibilityIdentifier("captions")
                            .padding(.bottom, captionBottomPadding(viewportHeight: geometry.size.height))
                    }
                }
                .allowsHitTesting(false)
                if showHUD {
                    PlayerHUD(controller: controller, panel: panel, scrubPreview: scrubPreview, isScrubbing: isScrubbing,
                              liveProgramme: liveProgramme, focus: $focus,
                              onReveal: { reveal() },
                              onScrubPreview: { value in
                                  guard model.player === controller, !controller.isLive, controller.verified, controller.duration > 0 else { return }
                                  scrubPreview = value
                                  isScrubbing = true
                              },
                              onScrubCommit: { value in
                                  let target = scrubPreview ?? value
                                  scrubPreview = nil
                                  isScrubbing = false
                                  if model.player === controller, !controller.isLive, controller.verified,
                                     controller.duration > 0, target.isFinite
                                  {
                                      controller.seek(toContent: target)
                                  }
                                  reveal()
                              },
                              onScrubCancel: {
                                  scrubPreview = nil
                                  isScrubbing = false
                              },
                              onOpenPanel: { openPanel($0) },
                              onNextEpisode: playNextEpisode,
                              onPlayAgain: playAgain,
                              onReturnToLive: returnToLive,
                              onBack: { model.back() })
                        .transition(.opacity)
                }
                if let panel {
                    PlayerOptionsPanel(panel: panel, controller: controller, onClose: { closePanel() })
                }
            }
        }
        .onAppear {
            focus = controller.isLive ? .back : .playPause
            receivedAt = ProcessInfo.processInfo.systemUptime
            elapsed = receivedAt
            scheduleHide()
            UIApplication.shared.isIdleTimerDisabled = true
        }
        .onDisappear {
            hideTask?.cancel()
            UIApplication.shared.isIdleTimerDisabled = false
        }
        .task {
            while !Task.isCancelled {
                elapsed = ProcessInfo.processInfo.systemUptime
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .onChange(of: panel) { _, newValue in
            if newValue != nil {
                hideTask?.cancel()
                #if os(tvOS)
                previousFocus = focus ?? .playPause
                focus = nil
                #endif
            } else {
                #if os(tvOS)
                focus = previousFocus ?? (controller.isLive ? .back : .playPause)
                #endif
                scheduleHide()
            }
        }
        .onChange(of: focus) { _, _ in
            if panel == nil { scheduleHide() }
        }
        .onChange(of: controller.paused) { _, paused in
            if !paused { scheduleHide() }
        }
        .onChange(of: controller.controlsVisible) { _, visible in
            if !visible {
                hideTask?.cancel()
            } else {
                scheduleHide()
            }
        }
        #if os(tvOS)
        .onPlayPauseCommand {
            if controller.isLive {
                controller.say(LiveLease.pauseUnavailable)
            } else {
                controller.togglePlay()
            }
            reveal()
        }
        .onMoveCommand { direction in
            guard panel == nil else { return }
            if !controller.controlsVisible {
                reveal()
                if direction == .left { controller.skip(-10) }
                if direction == .right { controller.skip(30) }
            }
        }
        .onExitCommand {
            if panel != nil {
                closePanel()
            } else if controller.controlsVisible, controller.finishedNote == nil, controller.message.isEmpty {
                hideTask?.cancel()
                controller.controlsVisible = false
            } else {
                model.back()
            }
        }
        #endif
    }

    #if os(tvOS)
    static let captionFont = Font.system(size: 42, weight: .semibold)
    static let captionLift: CGFloat = 300
    static let panelCaptionLift: CGFloat = 460
    #else
    static let captionFont = Font.system(size: 20, weight: .semibold)
    static let captionLift: CGFloat = 210
    static let panelCaptionLift: CGFloat = 400
    #endif

    private var showHUD: Bool {
        controller.controlsVisible || panel != nil || controller.finishedNote != nil || !controller.message.isEmpty
    }

    private func captionBottomPadding(viewportHeight: CGFloat) -> CGFloat {
        let height = max(0, viewportHeight)
        if panel != nil { return min(Self.panelCaptionLift, height * 0.55) }
        if showHUD { return min(Self.captionLift, height * 0.35) }
        return min(48, height * 0.12)
    }

    private var liveProgramme: LiveProgrammeInfo? {
        guard case let .live(channel, _) = controller.target else { return nil }
        let clock = GuideClock(serverTime: channel.serverTime, receivedAt: receivedAt)
        let now = channel.now
        let title = now.map { $0.restricted ? "Restricted for this profile" : $0.title } ?? "Programme information unavailable"
        let progress = now.flatMap { clock?.progress(for: $0, at: elapsed) }
        let next = channel.next.map { item -> String in
            if item.restricted { return "Restricted for this profile" }
            let time = ISO8601.parse(item.start)?.formatted(date: .omitted, time: .shortened) ?? ""
            return [time, item.title].filter { !$0.isEmpty }.joined(separator: " · ")
        }
        return LiveProgrammeInfo(title: title, progress: progress, next: next)
    }

    private func reveal() {
        controller.controlsVisible = true
        if focus == nil { focus = controller.isLive ? .back : .playPause }
        scheduleHide()
    }

    private func scheduleHide() {
        hideTask?.cancel()
        guard controller.controlsVisible else { return }
        hideTask = Task {
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled, controller.verified, !controller.paused, panel == nil, !isScrubbing, scrubPreview == nil,
                  controller.message.isEmpty, controller.finishedNote == nil, !voiceOver else { return }
            controller.controlsVisible = false
        }
    }

    private func openPanel(_ next: Panel) {
        panel = next
        hideTask?.cancel()
    }

    private func closePanel() {
        panel = nil
        scheduleHide()
    }

    private func playNextEpisode() {
        guard let next = controller.nextEpisode, case let .vod(target, _, _, _) = controller.target else { return }
        model.go(.episode(titleId: target.title.id, episodeId: next.id))
    }

    private func playAgain() {
        guard case let .catchup(channel, programme, _, _) = controller.target else { return }
        model.go(.preparing(.catchup(channel: channel, programme: programme)), remember: false)
    }

    private func returnToLive() {
        guard case let .catchup(channel, _, _, _) = controller.target else { return }
        model.go(.preparing(.live(channel: channel)), remember: false)
    }
}

struct TransportControls: View {
    let controller: PlayerController
    let focus: FocusState<PlayerFocus?>.Binding
    let onAction: () -> Void

    var body: some View {
        if controller.isLive {
            EmptyView()
        } else {
            HStack(spacing: 28) {
                Button {
                    controller.skip(-10)
                    onAction()
                } label: {
                    VStack(spacing: 4) {
                        Image(systemName: "gobackward.10")
                            .font(.system(size: 24, weight: .semibold))
                        Text("−10 s")
                            .font(LanternType.metadata)
                    }
                    .foregroundStyle(.white)
                    .frame(minWidth: 56, minHeight: 56)
                }
                .buttonStyle(.plain)
                .focused(focus, equals: .minus)
                .accessibilityLabel("Back 10 seconds")
                .accessibilityIdentifier("skip-back")
                Button {
                    controller.togglePlay()
                    onAction()
                } label: {
                    Image(systemName: controller.paused ? "play.fill" : "pause.fill")
                        .font(.system(size: 30, weight: .semibold))
                        .foregroundStyle(LanternTheme.onAmber)
                        .frame(width: 76, height: 76)
                        .background(Circle().fill(LanternTheme.amber))
                }
                .buttonStyle(.plain)
                .focused(focus, equals: .playPause)
                .accessibilityLabel(controller.paused ? "Play" : "Pause")
                .accessibilityIdentifier("play-pause")
                Button {
                    controller.skip(30)
                    onAction()
                } label: {
                    VStack(spacing: 4) {
                        Image(systemName: "goforward.30")
                            .font(.system(size: 24, weight: .semibold))
                        Text("+30 s")
                            .font(LanternType.metadata)
                    }
                    .foregroundStyle(.white)
                    .frame(minWidth: 56, minHeight: 56)
                }
                .buttonStyle(.plain)
                .focused(focus, equals: .plus)
                .accessibilityLabel("Forward 30 seconds")
                .accessibilityIdentifier("skip-forward")
            }
            .padding(.vertical, 8)
        }
    }
}

struct PlayerHUD: View {
    @Environment(AppModel.self) private var model
    let controller: PlayerController
    let panel: PlayerScreen.Panel?
    let scrubPreview: Double?
    let isScrubbing: Bool
    let liveProgramme: LiveProgrammeInfo?
    let focus: FocusState<PlayerFocus?>.Binding
    let onReveal: () -> Void
    let onScrubPreview: (Double) -> Void
    let onScrubCommit: (Double) -> Void
    let onScrubCancel: () -> Void
    let onOpenPanel: (PlayerScreen.Panel) -> Void
    let onNextEpisode: () -> Void
    let onPlayAgain: () -> Void
    let onReturnToLive: () -> Void
    let onBack: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            topBar
            Spacer(minLength: 0)
            if controller.finishedNote == nil {
                TransportControls(controller: controller, focus: focus, onAction: onReveal)
            }
            Spacer(minLength: 0)
            bottomBar
        }
        .foregroundStyle(.white)
    }

    private var badgeText: String? {
        if controller.isLive { return "LIVE" }
        if case .recording(_, _) = controller.target { return "RECORDING" }
        if case .catchup(_, _, _, _) = controller.target { return "CATCH-UP" }
        return nil
    }

    private var topBar: some View {
        HStack(alignment: .center, spacing: 12) {
            Button(action: onBack) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(Circle().fill(Color.black.opacity(0.55)))
                    .overlay(Circle().strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .focused(focus, equals: .back)
            .accessibilityLabel("Back")
            .accessibilityIdentifier("player-back")
            VStack(alignment: .leading, spacing: 4) {
                Text(controller.heading)
                    .font(LanternType.card)
                    .foregroundStyle(.white)
                    .lineLimit(2)
                if let badgeText {
                    Text(badgeText)
                        .font(LanternType.eyebrow)
                        .tracking(LanternType.tracking(.eyebrow))
                        .foregroundStyle(LanternTheme.amber)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(LanternTheme.amberTint))
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 32)
        .background(
            LinearGradient(colors: [Color.black.opacity(0.85), Color.black.opacity(0.35), Color.black.opacity(0)],
                           startPoint: .top, endPoint: .bottom)
                .allowsHitTesting(false)
        )
    }

    private var currentPosition: Double {
        min(max(0, scrubPreview ?? controller.position), max(0, controller.duration - 1))
    }

    private var elapsedLabel: String {
        if controller.isLive { return "LIVE" }
        if !controller.verified { return "Opening…" }
        return Clock.label(max(0, scrubPreview ?? controller.position))
    }

    private var remainingLabel: String? {
        guard controller.verified, !controller.isLive, controller.duration > 0 else { return nil }
        let current = max(0, scrubPreview ?? controller.position)
        return "-\(Clock.label(max(0, controller.duration - current)))"
    }

    private var bottomBar: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let note = controller.finishedNote {
                completionSection(note)
            } else {
                if !controller.message.isEmpty {
                    Text(controller.message)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.danger)
                        .accessibilityIdentifier("player-message")
                }
                if controller.isLive {
                    liveProgrammeBar
                } else {
                    timeAndScrub
                }
                notices
                optionsRow
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 28)
        .padding(.bottom, 12)
        .background(
            LinearGradient(colors: [Color.black.opacity(0), Color.black.opacity(0.55), Color.black.opacity(0.92)],
                           startPoint: .top, endPoint: .bottom)
                .allowsHitTesting(false)
        )
        .modifier(RemoteFocusSection())
    }

    @ViewBuilder
    private func completionSection(_ note: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(note)
                .font(LanternType.body)
                .foregroundStyle(.white)
            HStack(spacing: 10) {
                if controller.nextEpisode != nil, case .vod(_, _, _, _) = controller.target {
                    Button("Next episode", action: onNextEpisode)
                        .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                        .accessibilityIdentifier("next-episode")
                }
                if case .catchup(_, _, _, _) = controller.target {
                    Button("Play again", action: onPlayAgain)
                        .buttonStyle(LanternButtonStyle(kind: .primary))
                    Button("Return to live", action: onReturnToLive)
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        .accessibilityIdentifier("return-live")
                }
                Button("Back", action: onBack)
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                    .accessibilityIdentifier("back")
            }
        }
    }

    private var timeAndScrub: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(elapsedLabel)
                    .font(LanternType.monospacedDigits(15, weight: .semibold))
                    .foregroundStyle(.white)
                Spacer(minLength: 0)
                if let remainingLabel {
                    Text(remainingLabel)
                        .font(LanternType.monospacedDigits(13, weight: .medium))
                        .foregroundStyle(LanternTheme.secondary)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Playback position")
            .accessibilityValue(accessibilityPosition)
            .accessibilityIdentifier("position")
            scrubBar
        }
    }

    private var accessibilityPosition: String {
        if controller.isLive { return "Live" }
        if !controller.verified { return "Opening" }
        if controller.duration > 0 {
            return "\(Clock.label(controller.position)) of \(Clock.label(controller.duration))"
        }
        return Clock.label(controller.position)
    }

    @ViewBuilder
    private var scrubBar: some View {
        if controller.verified, controller.duration > 0 {
            let maxTarget = max(0, controller.duration - 1)
            let current = min(max(0, scrubPreview ?? controller.position), maxTarget)
            #if os(tvOS)
            GeometryReader { geometry in
                let fraction = maxTarget > 0 ? min(1, max(0, current / maxTarget)) : 0
                ZStack(alignment: .leading) {
                    Capsule().fill(LanternTheme.progressTrack).frame(height: 5)
                    Capsule().fill(LanternTheme.amber).frame(width: geometry.size.width * fraction, height: 5)
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 44)
            .contentShape(Rectangle())
            .focusable()
            .focused(focus, equals: .scrub)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Playback position")
            .accessibilityValue("\(Clock.label(current)) of \(Clock.label(controller.duration))")
            .accessibilityAdjustableAction { direction in
                let base = scrubPreview ?? controller.position
                switch direction {
                case .increment:
                    controller.seek(toContent: base + 30)
                case .decrement:
                    controller.seek(toContent: base - 10)
                @unknown default:
                    break
                }
            }
            #else
            GeometryReader { geometry in
                let fraction = maxTarget > 0 ? min(1, max(0, current / maxTarget)) : 0
                ZStack(alignment: .leading) {
                    Capsule().fill(LanternTheme.progressTrack).frame(height: 4)
                    Capsule().fill(LanternTheme.amber).frame(width: geometry.size.width * fraction, height: 4)
                    Circle()
                        .fill(LanternTheme.amber)
                        .frame(width: isScrubbing ? 16 : 12, height: isScrubbing ? 16 : 12)
                        .offset(x: max(0, geometry.size.width * fraction - (isScrubbing ? 8 : 6)))
                }
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        let width = max(1, geometry.size.width)
                        let fraction = min(max(0, value.location.x / width), 1)
                        onScrubPreview(maxTarget > 0 ? fraction * maxTarget : 0)
                    }
                    .onEnded { value in
                        let width = max(1, geometry.size.width)
                        let fraction = min(max(0, value.location.x / width), 1)
                        onScrubCommit(maxTarget > 0 ? fraction * maxTarget : 0)
                    })
            }
            .frame(height: 44)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Playback position")
            .accessibilityValue("\(Clock.label(current)) of \(Clock.label(controller.duration))")
            #endif
        } else if controller.verified {
            Text("Seeking is not available for this item.")
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.muted)
        }
    }

    @ViewBuilder
    private var liveProgrammeBar: some View {
        if let liveProgramme {
            VStack(alignment: .leading, spacing: 6) {
                Text("LIVE")
                    .font(LanternType.eyebrow)
                    .tracking(LanternType.tracking(.eyebrow))
                    .foregroundStyle(LanternTheme.amber)
                Text("Now · \(liveProgramme.title)")
                    .font(LanternType.card)
                    .foregroundStyle(.white)
                    .lineLimit(2)
                if let progress = liveProgramme.progress {
                    ProgressLine(progress: progress, label: "Live programme progress")
                }
                if let next = liveProgramme.next {
                    Text("Next · \(next)")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                        .lineLimit(2)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Live programme: \(liveProgramme.title)")
        }
    }

    @ViewBuilder
    private var notices: some View {
        if let vod = controller.vod {
            Text(Capabilities.notice(vod.session.capabilities))
                .font(LanternType.metadata)
                .foregroundStyle(.white.opacity(0.78))
            if vod.target.options.burnIn != nil {
                Text(vod.target.options.burnInMode == .forcedOnly ? BurnIn.forcedNotice : BurnIn.notice)
                    .font(LanternType.metadata)
                    .foregroundStyle(.white.opacity(0.78))
            }
            if vod.target.version.isParts {
                Text(Parts.evidenceNotice)
                    .font(LanternType.metadata)
                    .foregroundStyle(.white.opacity(0.78))
            }
        }
        if controller.isLive {
            Text(LiveLease.pauseUnavailable)
                .font(LanternType.metadata)
                .foregroundStyle(.white.opacity(0.78))
        }
        if case let .catchup(_, _, _, lease) = controller.target, lease.alignment == "provider" {
            Text(Catchup.unverified)
                .font(LanternType.metadata)
                .foregroundStyle(.white.opacity(0.78))
        }
    }

    @ViewBuilder
    private var optionsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if let vod = controller.vod {
                    if vod.session.mode == "adaptive" {
                        hudButton("Audio", systemImage: "speaker.wave.2", focusValue: .audio) { onOpenPanel(.audio) }
                    }
                    hudButton("Captions", systemImage: "captions.bubble", focusValue: .captions) { onOpenPanel(.captions) }
                    if !vod.request.direct {
                        hudButton("Quality", systemImage: "slider.horizontal.3", focusValue: .quality) { onOpenPanel(.quality) }
                    }
                    if vod.target.list.versions.count > 1 {
                        hudButton("Version", systemImage: "square.stack", focusValue: .version) { onOpenPanel(.version) }
                    }
                    if allowsDirect(vod) {
                        hudButton(vod.request.direct ? "Use Auto" : "Use Original",
                                  systemImage: "arrow.triangle.2.circlepath",
                                  focusValue: .direct) {
                            guard model.player === controller else { return }
                            var options = vod.target.options
                            options.direct.toggle()
                            options.audio = nil
                            controller.reopen(options)
                        }
                    }
                }
                hudButton("More", systemImage: "ellipsis", focusValue: .more) { onOpenPanel(.more) }
            }
        }
    }

    private func allowsDirect(_ vod: (target: VodTarget, request: VodRequest, session: PlaybackSession)) -> Bool {
        let version = vod.target.version
        return !version.isRange && !version.isParts && vod.target.options.burnIn == nil && version.allowedModes.contains("direct")
    }

    private func hudButton(_ title: String, systemImage: String, focusValue: PlayerFocus,
                           action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: systemImage)
                Text(title)
            }
            .font(LanternType.action)
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background(Capsule().fill(Color.black.opacity(0.55)))
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .focused(focus, equals: focusValue)
    }
}

struct PlayerOptionsPanel: View {
    @Environment(AppModel.self) private var model
    let panel: PlayerScreen.Panel
    let controller: PlayerController
    let onClose: () -> Void
    @FocusState private var panelFocus: Int?

    private var panelTitle: String {
        switch panel {
        case .audio: return "Audio"
        case .captions: return "Captions"
        case .quality: return "Quality"
        case .version: return "Version"
        case .more: return "Playback info"
        }
    }

    var body: some View {
        VStack {
            Spacer(minLength: 0)
            HStack {
                Spacer(minLength: 0)
                panelBody
                    .frame(maxWidth: 520)
                    .frame(maxHeight: 440)
                    .background(LanternTheme.panel)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            }
        }
        .padding(16)
        .background(Color.black.opacity(0.28).ignoresSafeArea().allowsHitTesting(false))
        .modifier(RemoteFocusSection())
        .onAppear { panelFocus = 0 }
    }

    private var panelBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 12) {
                Text(panelTitle)
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                Button("Close", action: onClose)
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                    .focused($panelFocus, equals: 0)
                    .accessibilityLabel("Close \(panelTitle)")
                    .accessibilityIdentifier("panel-close")
            }
            .padding(16)
            Divider().overlay(LanternTheme.hairline)
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    switch panel {
                    case .audio: audioPanel
                    case .captions: captionsPanel
                    case .quality: qualityPanel
                    case .version: versionPanel
                    case .more: morePanel
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .foregroundStyle(LanternTheme.primary)
    }

    @ViewBuilder
    private var audioPanel: some View {
        if let vod = controller.vod {
            if vod.session.audio.isEmpty {
                Text("No audio tracks are listed for this playback.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            } else {
                ForEach(vod.session.audio, id: \.index) { track in
                    let subtitle = [track.role == "main" ? nil : track.role, track.language, track.codec]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    optionButton(track.name, subtitle: subtitle, selected: track.index == vod.session.selectedAudio) {
                        chooseAudio(track, vod: vod)
                    }
                }
            }
        } else {
            Text("Audio choices are not available for this playback.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
        }
    }

    @ViewBuilder
    private var captionsPanel: some View {
        if let vod = controller.vod {
            let burning = vod.target.options.burnIn != nil
            optionButton("Off", selected: !burning && controller.captionId == nil) {
                if burning {
                    var options = vod.target.options
                    options.burnIn = nil
                    options.burnInMode = .all
                    options.subtitle = "off"
                    controller.reopen(options)
                } else {
                    Task { await controller.selectCaption(nil) }
                }
            }
            ForEach(controller.textTracks) { track in
                optionButton(track.label, selected: !burning && controller.captionId == track.id) {
                    if burning {
                        var options = vod.target.options
                        options.burnIn = nil
                        options.burnInMode = .all
                        options.subtitle = track.id
                        controller.reopen(options)
                    } else {
                        Task { await controller.selectCaption(track.id) }
                    }
                }
            }
            let choices = BurnIn.choices(vod.session, burnIn: vod.target.options.burnIn, mode: vod.target.options.burnInMode)
            if !choices.isEmpty {
                Text("Bitmap captions")
                    .font(LanternType.eyebrow)
                    .tracking(LanternType.tracking(.eyebrow))
                    .foregroundStyle(LanternTheme.muted)
                    .padding(.top, 6)
                ForEach(Array(choices.enumerated()), id: \.offset) { _, choice in
                    optionButton(choice.label, subtitle: choice.reason, selected: choice.selected) {
                        if let mode = choice.mode {
                            var options = vod.target.options
                            options.burnIn = choice.track
                            options.burnInMode = mode
                            options.direct = false
                            controller.reopen(options)
                        } else {
                            controller.say(choice.reason ?? "This caption track cannot be shown.")
                        }
                    }
                }
            }
            if burning {
                Text(vod.target.options.burnInMode == .forcedOnly ? BurnIn.forcedNotice : BurnIn.notice)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
                    .padding(.top, 4)
            }
        } else {
            Text("Captions are not available for this playback.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
        }
    }

    @ViewBuilder
    private var qualityPanel: some View {
        if let vod = controller.vod, !vod.request.direct {
            ForEach([0, 2160, 1080, 720, 480, 360, 240], id: \.self) { value in
                let cap: Int? = value == 0 ? nil : value
                optionButton(cap.map { "Up to \($0)p" } ?? "Best available (no cap)", selected: cap == vod.request.cap) {
                    chooseCap(cap, vod: vod)
                }
            }
        } else {
            Text("Quality caps are available in Auto and Remux modes.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
        }
    }

    @ViewBuilder
    private var versionPanel: some View {
        if let vod = controller.vod {
            if vod.target.list.versions.isEmpty {
                Text("No versions are listed for this item.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            } else {
                ForEach(Array(vod.target.list.versions.enumerated()), id: \.offset) { _, version in
                    optionButton(version.displayName, subtitle: version.summary,
                                 selected: version.versionKey == vod.target.version.versionKey) {
                        controller.switchVersion(version)
                    }
                }
            }
        } else {
            Text("Versions are available for films and episodes.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
        }
    }

    @ViewBuilder
    private var morePanel: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(playbackInfo.enumerated()), id: \.offset) { _, row in
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.0)
                        .font(LanternType.eyebrow)
                        .tracking(LanternType.tracking(.eyebrow))
                        .foregroundStyle(LanternTheme.muted)
                    Text(row.1)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                        .multilineTextAlignment(.leading)
                }
            }
        }
    }

    private var playbackInfo: [(String, String)] {
        var rows: [(String, String)] = []
        switch controller.target {
        case let .vod(target, request, session, _):
            let modeLabel: String
            if request.direct {
                modeLabel = "Original"
            } else if session.mode == "adaptive" {
                modeLabel = "Adaptive"
            } else if session.mode == "remux" {
                modeLabel = "Remux"
            } else {
                modeLabel = session.mode
            }
            rows.append(("Mode", modeLabel))
            rows.append(("Version", target.version.summary))
            if let audio = session.audio.first(where: { $0.index == session.selectedAudio }) {
                rows.append(("Audio", [audio.name, audio.language].filter { !$0.isEmpty }.joined(separator: " · ")))
            }
            if target.options.burnIn != nil {
                rows.append(("Captions", target.options.burnInMode == .forcedOnly ? "Burned-in forced captions only" : "Burned-in captions"))
            } else if let id = controller.captionId {
                let label = controller.textTracks.first { $0.id == id }?.label ?? "On"
                rows.append(("Captions", label))
            } else {
                rows.append(("Captions", "Off"))
            }
            if let resolution = target.version.resolution ?? session.raw.string("resolution"), !resolution.isEmpty {
                rows.append(("Resolution", resolution))
            }
            rows.append(("Device check", Capabilities.notice(session.capabilities)))
            if target.version.isRange {
                rows.append(("Range", "Reviewed episode range of a combined file; plays in Auto only."))
            }
            if target.version.isParts {
                let count = target.version.partsCount.map { "\($0) files" } ?? "multiple files"
                rows.append(("Joined episode", "One episode joined from \(count); plays in Auto only."))
            }
        case let .live(channel, _):
            rows.append(("Mode", "Live"))
            rows.append(("Channel", channel.name))
            if !channel.format.isEmpty { rows.append(("Format", channel.format)) }
            rows.append(("Pause and rewind", "Not available on this Apple build."))
        case let .catchup(channel, programme, _, lease):
            rows.append(("Mode", "Catch-up"))
            rows.append(("Channel", channel.name))
            rows.append(("Programme", programme.restricted ? "Restricted programme" : programme.title))
            if lease.alignment == "provider" {
                rows.append(("Timing", Catchup.unverified))
            }
        case let .recording(recording, _):
            rows.append(("Mode", "Recording"))
            rows.append(("Recording", recording.restricted ? "Restricted recording" : recording.title))
            switch recording.viewerMode {
            case .legacy:
                rows.append(("Viewer", "Legacy recording playback"))
            case .tracked:
                rows.append(("Viewer", "Tracked recording playback"))
            case .unsupported:
                rows.append(("Viewer", RecordingViewers.unsupported))
            }
        }
        return rows
    }

    private func optionButton(_ title: String, subtitle: String? = nil, selected: Bool,
                              action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selected ? LanternTheme.amber : LanternTheme.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.primary)
                        .multilineTextAlignment(.leading)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.secondary)
                            .multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? LanternTheme.amberTint : LanternTheme.elevated)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(selected ? LanternTheme.amber.opacity(0.35) : LanternTheme.hairline, lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func chooseAudio(_ track: TrackInfo, vod: (target: VodTarget, request: VodRequest, session: PlaybackSession)) {
        guard model.player === controller, track.index != vod.session.selectedAudio else { return }
        let ticket = model.ticket
        let visit = model.visitID
        Task {
            var body = JSONObject([("audioRole", .string(["main", "commentary", "description"].contains(track.role) ? track.role : "main"))])
            if Languages.normalize(track.language) != "und" {
                body["audioLanguage"] = .string(track.language)
            }
            _ = try? await model.call("preferences", method: "POST", body: .object(body), ticket: ticket)
            guard model.ticket == ticket, model.visitID == visit, model.player === controller else { return }
            var options = vod.target.options
            options.audio = track.index
            controller.reopen(options)
        }
    }

    private func chooseCap(_ cap: Int?, vod: (target: VodTarget, request: VodRequest, session: PlaybackSession)) {
        guard model.player === controller, cap != vod.request.cap else { return }
        let ticket = model.ticket
        let visit = model.visitID
        Task {
            var stored = false
            if let reply = try? await model.call("preferences", method: "POST",
                                                 body: .object(JSONObject([("qualityCap", .optional(cap))])),
                                                 ticket: ticket).objectValue
            {
                stored = reply.has("qualityCap")
            }
            guard model.ticket == ticket, model.visitID == visit, model.player === controller else { return }
            if var preferences = model.preferences, model.profile?.id == ticket.profileId {
                preferences.qualityCap = cap
                preferences.qualityCapStored = stored
                model.preferences = preferences
            }
            controller.reopen(vod.target.options)
        }
    }
}

struct RemoteFocusSection: ViewModifier {
    func body(content: Content) -> some View {
        #if os(tvOS)
        content.focusSection()
        #else
        content
        #endif
    }
}
