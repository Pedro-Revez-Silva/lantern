import AVFoundation
import LanternCore
import SwiftUI
import UIKit

/// Opens one attempt. Leaving this screen (Back, profile switch, hiding) abandons
/// it: any session, lease or viewer granted afterwards is closed, never attached.
struct PreparingView: View {
    @Environment(AppModel.self) private var model
    let request: PlayRequest
    @State private var failure: String?

    var body: some View {
        Page(title: "Preparing playback…") {
            Text(request.label).font(.footnote).foregroundStyle(.secondary)
            if let failure {
                Text(failure).accessibilityIdentifier("failure")
                if case let .vod(target) = request, target.options.burnIn != nil {
                    // Explicit way back to the same place: all captions (from forced) or none.
                    if target.options.burnInMode == .forcedOnly {
                        Button("Show all captions") { retry(with: { $0.burnInMode = .all }) }
                    }
                    Button("Turn off captions") {
                        retry(with: { $0.burnIn = nil; $0.burnInMode = .all; $0.subtitle = "off" })
                    }
                } else {
                    Button("Retry") { model.replace(.preparing(request)) }
                }
            } else {
                ProgressView()
                Button("Cancel") { model.back() }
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
        Page(title: "Playback stopped") {
            Text(stopped.request.label).font(.footnote).foregroundStyle(.secondary)
            Text(stopped.message).accessibilityIdentifier("stopped-message")
            Button(retryLabel) { model.replace(.preparing(stopped.request)) }.accessibilityIdentifier("retry")
            Button("Back") { model.replace(stopped.back) }
        }
    }

    private var retryLabel: String {
        switch stopped.request {
        case let .vod(target) where target.start > 0: return "Retry at \(Clock.label(target.start))"
        case let .recording(_, start) where start > 0: return "Retry at \(Clock.label(start))"
        default: return "Retry"
        }
    }
}

/// AVPlayer's picture through an `AVPlayerLayer` (no system transport UI, so
/// Lantern's own controls, captions and lifetimes stay authoritative).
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

struct PlayerScreen: View {
    @Environment(AppModel.self) private var model
    let controller: PlayerController
    @State private var dialog: Dialog?
    @FocusState private var focus: Control?
    @State private var hideTask: Task<Void, Never>?

    enum Dialog: Identifiable {
        case audio, captions, quality, version
        var id: Self { self }
    }

    enum Control: Hashable { case playPause, back }

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black.ignoresSafeArea()
            VideoSurface(player: controller.player).ignoresSafeArea()
                .onTapGesture { reveal() }
            if !controller.captionText.isEmpty {
                Text(controller.captionText)
                    .font(Self.captionFont).foregroundStyle(.white).multilineTextAlignment(.center)
                    .padding(.horizontal, 10).padding(.vertical, 4)
                    .background(.black.opacity(0.55))
                    .padding(.bottom, controller.controlsVisible ? Self.captionLift : 40)
                    .accessibilityIdentifier("captions")
            }
            if controller.controlsVisible || controller.finishedNote != nil || !controller.message.isEmpty {
                controls
            }
        }
        .onAppear {
            focus = .playPause
            scheduleHide()
            UIApplication.shared.isIdleTimerDisabled = true
        }
        .onDisappear {
            hideTask?.cancel()
            UIApplication.shared.isIdleTimerDisabled = false
        }
        #if os(tvOS)
        .onPlayPauseCommand { controller.togglePlay(); reveal() }
        .onMoveCommand { direction in
            if !controller.controlsVisible {
                reveal()
                if direction == .left { controller.skip(-10) }
                if direction == .right { controller.skip(30) }
            }
        }
        .onExitCommand {
            if controller.controlsVisible { model.back() } else { reveal() }
        }
        #endif
        .confirmationDialog(dialogTitle, isPresented: Binding(get: { dialog != nil }, set: { if !$0 { dialog = nil } }),
                            titleVisibility: .visible)
        {
            dialogButtons
        }
    }

    #if os(tvOS)
    static let captionFont = Font.system(size: 42, weight: .semibold)
    static let captionLift: CGFloat = 260
    #else
    static let captionFont = Font.system(size: 20, weight: .semibold)
    static let captionLift: CGFloat = 170
    #endif

    private var controls: some View {
        VStack(alignment: .leading, spacing: Layout.spacing) {
            Text(controller.heading).font(.headline).foregroundStyle(.white)
            if let note = controller.finishedNote {
                Text(note).foregroundStyle(.white)
                HStack(spacing: Layout.spacing) {
                    if let next = controller.nextEpisode, case let .vod(target, _, _, _) = controller.target {
                        Button("Next episode") { model.go(.episode(titleId: target.title.id, episodeId: next.id)) }
                            .focused($focus, equals: .playPause)
                    }
                    if case let .catchup(channel, programme, _, _) = controller.target {
                        Button("Play again") { model.go(.preparing(.catchup(channel: channel, programme: programme)), remember: false) }
                            .focused($focus, equals: .playPause)
                    }
                    Button("Back") { model.back() }.focused($focus, equals: .back)
                }
            } else {
                if !controller.message.isEmpty {
                    Text(controller.message).foregroundStyle(.white).accessibilityIdentifier("player-message")
                }
                Text(timeLine).font(.footnote.monospacedDigit()).foregroundStyle(.white.opacity(0.85))
                    .accessibilityIdentifier("position")
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Layout.spacing) {
                        Button("Back") { model.back() }.focused($focus, equals: .back).accessibilityIdentifier("player-back")
                        Button(controller.paused ? "Play" : "Pause") { controller.togglePlay(); scheduleHide() }
                            .focused($focus, equals: .playPause).accessibilityIdentifier("play-pause")
                        if !controller.isLive {
                            Button("−10 s") { controller.skip(-10); scheduleHide() }
                            Button("+30 s") { controller.skip(30); scheduleHide() }
                        }
                        if let vod = controller.vod {
                            if vod.session.mode == "adaptive" { Button("Audio") { dialog = .audio } }
                            Button("Captions") { dialog = .captions }
                            if !vod.request.direct { Button("Quality") { dialog = .quality } }
                            if !vod.target.version.isRange, !vod.target.version.isParts, vod.target.options.burnIn == nil,
                               vod.target.version.allowedModes.contains("direct")
                            {
                                Button(vod.request.direct ? "Use Auto" : "Use Original") {
                                    var options = vod.target.options
                                    options.direct.toggle()
                                    options.audio = nil
                                    controller.reopen(options)
                                }
                            }
                            if vod.target.list.versions.count > 1 { Button("Version") { dialog = .version } }
                        }
                    }
                }
                if let vod = controller.vod {
                    Text(Capabilities.notice(vod.session.capabilities)).font(.caption).foregroundStyle(.white.opacity(0.75))
                    if vod.target.options.burnIn != nil {
                        Text(vod.target.options.burnInMode == .forcedOnly ? BurnIn.forcedNotice : BurnIn.notice)
                            .font(.caption).foregroundStyle(.white.opacity(0.75))
                    }
                    if vod.target.version.isParts { Text(Parts.evidenceNotice).font(.caption).foregroundStyle(.white.opacity(0.75)) }
                }
                if controller.isLive { Text(LiveLease.pauseUnavailable).font(.caption).foregroundStyle(.white.opacity(0.75)) }
                if case let .catchup(_, _, _, lease) = controller.target, lease.alignment == "provider" {
                    Text(Catchup.unverified).font(.caption).foregroundStyle(.white.opacity(0.75))
                }
            }
        }
        .padding(Layout.margin)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(LinearGradient(colors: [.black.opacity(0.9), .black.opacity(0)], startPoint: .bottom, endPoint: .top))
        .modifier(RemoteFocusSection())
    }

    private var timeLine: String {
        if controller.isLive { return "Live" }
        let total = controller.duration > 0 ? " / \(Clock.label(controller.duration))" : ""
        return controller.verified ? Clock.label(controller.position) + total : "Opening…"
    }

    private func reveal() {
        controller.controlsVisible = true
        if focus == nil { focus = .playPause }
        scheduleHide()
    }

    /// Controls hide after a while of playback; the first remote press or tap reveals them.
    private func scheduleHide() {
        hideTask?.cancel()
        hideTask = Task {
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled, !controller.paused, dialog == nil, controller.message.isEmpty,
                  controller.finishedNote == nil else { return }
            controller.controlsVisible = false
        }
    }

    private var dialogTitle: String {
        switch dialog {
        case .audio?: return "Audio"
        case .captions?: return "Captions"
        case .quality?: return "Film and series quality"
        case .version?: return "Version"
        case nil: return ""
        }
    }

    @ViewBuilder
    private var dialogButtons: some View {
        if let vod = controller.vod {
            switch dialog {
            case .audio?:
                ForEach(vod.session.audio, id: \.index) { track in
                    Button((track.index == vod.session.selectedAudio ? "✓ " : "") + [track.name, track.role == "main" ? nil : track.role]
                        .compactMap { $0 }.joined(separator: " · "))
                    {
                        chooseAudio(track, vod: vod)
                    }
                }
            case .captions?:
                let burning = vod.target.options.burnIn != nil
                Button((!burning && controller.captionId == nil ? "✓ " : "") + "Off") {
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
                    Button((!burning && controller.captionId == track.id ? "✓ " : "") + track.label) {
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
                // Exactly the server's current capability for this file or reviewed range.
                ForEach(Array(BurnIn.choices(vod.session, burnIn: vod.target.options.burnIn, mode: vod.target.options.burnInMode).enumerated()),
                        id: \.offset) { _, choice in
                    Button((choice.selected ? "✓ " : "") + choice.label) {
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
            case .quality?:
                ForEach([0, 2160, 1080, 720, 480, 360, 240], id: \.self) { value in
                    let cap: Int? = value == 0 ? nil : value
                    Button((cap == vod.request.cap ? "✓ " : "") + (cap.map { "Up to \($0)p" } ?? "Best available (no cap)")) {
                        chooseCap(cap, vod: vod)
                    }
                }
            case .version?:
                ForEach(Array(vod.target.list.versions.enumerated()), id: \.offset) { _, version in
                    Button((version.versionKey == vod.target.version.versionKey ? "✓ " : "") + version.summary) {
                        controller.switchVersion(version)
                    }
                }
            case nil:
                EmptyView()
            }
            Button("Cancel", role: .cancel) { dialog = nil }
        }
    }

    private func chooseAudio(_ track: TrackInfo, vod: (target: VodTarget, request: VodRequest, session: PlaybackSession)) {
        guard track.index != vod.session.selectedAudio else { return }
        let ticket = model.ticket
        Task {
            // Saved for this profile across clients, as on web and Samsung; the choice still applies if saving fails.
            var body = JSONObject([("audioRole", .string(["main", "commentary", "description"].contains(track.role) ? track.role : "main"))])
            if Languages.normalize(track.language) != "und" { body["audioLanguage"] = .string(track.language) }
            _ = try? await model.call("preferences", method: "POST", body: .object(body), ticket: ticket)
            var options = vod.target.options
            options.audio = track.index
            controller.reopen(options)
        }
    }

    private func chooseCap(_ cap: Int?, vod: (target: VodTarget, request: VodRequest, session: PlaybackSession)) {
        guard cap != vod.request.cap else { return }
        let ticket = model.ticket
        Task {
            var stored = false
            if let reply = try? await model.call("preferences", method: "POST",
                                                 body: .object(JSONObject([("qualityCap", .optional(cap))])), ticket: ticket).objectValue
            {
                stored = reply.has("qualityCap")
            }
            if var preferences = model.preferences, model.profile?.id == ticket.profileId {
                preferences.qualityCap = cap
                preferences.qualityCapStored = stored
                model.preferences = preferences
            }
            controller.reopen(vod.target.options)
        }
    }
}

/// Groups the player controls for Siri Remote focus movement (tvOS only).
struct RemoteFocusSection: ViewModifier {
    func body(content: Content) -> some View {
        #if os(tvOS)
        content.focusSection()
        #else
        content
        #endif
    }
}
