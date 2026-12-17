import LanternCore
import SwiftUI
import UIKit

enum PlaybackSelectionOutcome: Equatable {
    case started
    case chooseEpisode
    case needsVersionChoice(titleId: String, episodeId: String?)
    case cancelled
    case failed(String)
}

@MainActor
enum PlaybackSelection {
    static func launch(titleId: String, episodeId: String?, model: AppModel, ticket: Ticket,
                       fromStart: Bool = false, versionKey: String? = nil) async -> PlaybackSelectionOutcome
    {
        guard model.isCurrent(ticket), model.profile != nil else { return .cancelled }
        do {
            let rawTitle = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket)
            guard model.isCurrent(ticket) else { return .cancelled }
            guard let object = rawTitle.objectValue else { throw LanternError.unreadable }
            let title = try Title.read(object)
            guard title.id == titleId else {
                return .failed("Lantern answered for a different title. Nothing was played.")
            }
            if !title.available { return .failed("This title is not available right now.") }
            let episode: Episode?
            if let episodeId {
                guard let found = title.episodes.first(where: { $0.id == episodeId }) else {
                    return .failed("This episode is no longer listed.")
                }
                guard found.isPlayable else {
                    return .failed("This episode has no playable file right now.")
                }
                episode = found
            } else if title.isSeries {
                if title.playbackAction == "choose" { return .chooseEpisode }
                guard let playId = title.playEpisodeId,
                      let found = title.episodes.first(where: { $0.id == playId }), found.isPlayable else {
                    return .chooseEpisode
                }
                episode = found
            } else {
                episode = nil
            }
            if !title.isSeries {
                if !title.isPlayable || title.playbackAction == "choose" {
                    return .failed("No playable file is available for this film right now.")
                }
            }
            var path = "media-versions/\(URIEncoding.component(title.id))"
            if let episode { path += "?episode=\(URIEncoding.component(episode.id))" }
            let rawList = try await model.call(path, ticket: ticket)
            guard model.isCurrent(ticket) else { return .cancelled }
            let list = try MediaVersionList.read(rawList)
            let expectedItem = episode?.id ?? title.id
            guard list.titleId == title.id, list.episodeId == episode?.id, list.itemId == expectedItem else {
                return .failed("Lantern sent version details for a different item. Nothing was played.")
            }
            guard !list.versions.isEmpty, let preferred = list.preferred else {
                return .failed(episode == nil ? "No playable version is available for this film right now."
                                              : "This episode has no playable file right now.")
            }
            if list.selectionUnavailable, versionKey == nil {
                return .needsVersionChoice(titleId: title.id, episodeId: episode?.id)
            }
            let chosen: MediaVersion
            if let versionKey {
                guard let match = list.versions.first(where: { $0.versionKey == versionKey }) else {
                    return .needsVersionChoice(titleId: title.id, episodeId: episode?.id)
                }
                chosen = match
            } else {
                chosen = preferred
            }
            let start = fromStart ? 0 : max(0, chosen.resumePoint)
            let target = VodTarget(title: title, episode: episode, version: chosen, list: list, start: start, options: VodOptions())
            guard model.isCurrent(ticket) else { return .cancelled }
            model.go(.preparing(.vod(target)))
            return .started
        } catch {
            guard model.isCurrent(ticket) else { return .cancelled }
            return .failed(LanternError.text(error))
        }
    }
}

struct TitleActions: View {
    @Environment(AppModel.self) private var model
    let title: Title
    let episode: Episode?
    var primaryLabel: String? = nil
    var primaryShowsPlay = true
    var primaryBusy = false
    var showsPrimary = true
    var onPrimary: (() -> Void)? = nil
    var onChanged: () -> Void = {}
    var onReload: (() async -> Bool)? = nil
    @State private var saved: Bool
    @State private var watched: Bool
    @State private var pendingSave = false
    @State private var pendingWatched = false
    @State private var conflictLocked = false
    @State private var errorMessage: String?
    @State private var seriesConfirmationTarget: Bool?

    init(title: Title, episode: Episode? = nil, primaryLabel: String? = nil, primaryShowsPlay: Bool = true,
         primaryBusy: Bool = false, showsPrimary: Bool = true, onPrimary: (() -> Void)? = nil,
         onChanged: @escaping () -> Void = {}, onReload: (() async -> Bool)? = nil)
    {
        self.title = title
        self.episode = episode
        self.primaryLabel = primaryLabel
        self.primaryShowsPlay = primaryShowsPlay
        self.primaryBusy = primaryBusy
        self.showsPrimary = showsPrimary
        self.onPrimary = onPrimary
        self.onChanged = onChanged
        self.onReload = onReload
        _saved = State(initialValue: title.inList)
        _watched = State(initialValue: Self.initialWatched(title, episode: episode))
    }

    private static func initialWatched(_ title: Title, episode: Episode?) -> Bool {
        if let episode { return episode.completed }
        if title.isSeries {
            return !title.episodes.isEmpty ? title.episodes.allSatisfy(\.completed) : title.completed
        }
        return title.completed
    }

    private var baseWatched: Bool {
        Self.initialWatched(title, episode: episode)
    }

    private var wholeSeriesIds: [String]? {
        guard episode == nil, title.isSeries else { return nil }
        guard !title.seasons.isEmpty else { return nil }
        let seasonNumbers = Set(title.seasons.map(\.number))
        guard title.episodes.allSatisfy({ seasonNumbers.contains($0.season) }) else { return nil }
        let allIds = title.episodes.map(\.id)
        guard Set(allIds).count == allIds.count else { return nil }
        guard Set(title.seasons.map(\.number)).count == title.seasons.count else { return nil }
        var ordered: [String] = []
        for season in title.seasons.sorted(by: { ($0.number == 0 ? Int.max : $0.number) < ($1.number == 0 ? Int.max : $1.number) }) {
            guard season.loaded else { return nil }
            let list = title.episodes.filter { $0.season == season.number }.sorted { $0.number < $1.number }
            guard list.count == season.episodeCount else { return nil }
            ordered.append(contentsOf: list.map(\.id))
        }
        guard (1 ... 1000).contains(ordered.count), Set(ordered).count == ordered.count,
              ordered.count == title.episodes.count else { return nil }
        return ordered
    }

    private var wholeSeriesDisabledReason: String? {
        guard episode == nil, title.isSeries else { return nil }
        if title.seasons.isEmpty || title.episodes.isEmpty {
            return "Episode lists are not loaded yet, so mark episodes individually."
        }
        if Set(title.seasons.map(\.number)).count != title.seasons.count {
            return "This series lists duplicate seasons, so mark episodes individually."
        }
        let seasonNumbers = Set(title.seasons.map(\.number))
        if title.episodes.contains(where: { !seasonNumbers.contains($0.season) }) {
            return "This title lists episodes outside its loaded seasons, so mark episodes individually."
        }
        let ids = title.episodes.map(\.id)
        if Set(ids).count != ids.count {
            return "This series lists a duplicate episode identifier, so mark episodes individually."
        }
        for season in title.seasons {
            if !season.loaded { return "Load every season before marking the whole series." }
            let count = title.episodes.filter { $0.season == season.number }.count
            if count != season.episodeCount {
                return "Not every episode in season \(season.number) is listed yet."
            }
        }
        let distinct = Set(ids).count
        if distinct == 0 || distinct > 1000 {
            return "This series has too many episodes to review at once. Mark episodes individually."
        }
        return nil
    }

    private var watchedDisabled: Bool {
        pendingWatched || conflictLocked || (title.isSeries && episode == nil && wholeSeriesIds == nil)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                if showsPrimary, let primaryLabel {
                    Button {
                        onPrimary?()
                    } label: {
                        HStack(spacing: 8) {
                            if primaryBusy {
                                ProgressView().tint(LanternTheme.onAmber)
                            }
                            Text(primaryLabel)
                        }
                    }
                    .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: primaryShowsPlay && !primaryBusy))
                    .disabled(primaryBusy)
                    .accessibilityIdentifier(primaryLabel == "Resume" ? "resume" : (primaryShowsPlay ? "play" : "details"))
                }
                saveControl
                watchedControl
                IconAction(systemName: "square.stack", label: "Choose version") {
                    model.go(.versions(titleId: title.id, episodeId: episode?.id))
                }
            }
            if let reason = wholeSeriesDisabledReason, title.isSeries, episode == nil {
                Text(reason)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
            if let errorMessage {
                Text(errorMessage)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.danger)
                    .accessibilityIdentifier("mutation-message")
            }
        }
        .onChange(of: title.inList) { _, value in
            if !pendingSave { saved = value }
        }
        .onChange(of: baseWatched) { _, value in
            if !pendingWatched { watched = value }
        }
        .confirmationDialog(seriesConfirmationTarget == true ? "Mark whole series watched?" : "Mark whole series unwatched?",
                            isPresented: Binding(get: { seriesConfirmationTarget != nil },
                                                 set: { if !$0 { seriesConfirmationTarget = nil } }),
                            titleVisibility: .visible)
        {
            if let target = seriesConfirmationTarget {
                Button(target ? "Mark watched" : "Mark unwatched") {
                    seriesConfirmationTarget = nil
                    performWatched(target)
                }
                Button("Cancel", role: .cancel) { seriesConfirmationTarget = nil }
            }
        } message: {
            if let target = seriesConfirmationTarget {
                Text("\(wholeSeriesIds?.count ?? 0) episodes will be marked \(target ? "watched" : "unwatched").")
            }
        }
    }

    @ViewBuilder
    private var saveControl: some View {
        if pendingSave {
            ProgressView()
                .tint(LanternTheme.amber)
                .frame(width: 44, height: 44)
                .background(Circle().fill(LanternTheme.elevated))
                .overlay(Circle().strokeBorder(LanternTheme.hairline, lineWidth: 1))
                .accessibilityLabel("Saving Watch later")
        } else {
            IconAction(systemName: saved ? "bookmark.fill" : "bookmark",
                       label: saved ? "Remove from Watch later" : "Save to Watch later",
                       active: saved, identifier: "save-title", action: toggleSaved)
        }
    }

    @ViewBuilder
    private var watchedControl: some View {
        if pendingWatched {
            ProgressView()
                .tint(LanternTheme.amber)
                .frame(width: 44, height: 44)
                .background(Circle().fill(LanternTheme.elevated))
                .overlay(Circle().strokeBorder(LanternTheme.hairline, lineWidth: 1))
                .accessibilityLabel("Updating watched status")
        } else {
            IconAction(systemName: watched ? "checkmark.circle.fill" : "checkmark.circle",
                       label: watched ? "Mark unwatched" : "Mark watched",
                       active: watched, identifier: "mark-watched") {
                toggleWatched()
            }
            .disabled(watchedDisabled)
        }
    }

    private func toggleWatched() {
        guard !conflictLocked else { return }
        let target = !watched
        if title.isSeries, episode == nil {
            guard wholeSeriesIds != nil else { return }
            seriesConfirmationTarget = target
            return
        }
        performWatched(target)
    }

    private func performWatched(_ target: Bool) {
        let key = "watched-\(title.id)"
        guard !pendingWatched, !conflictLocked, model.beginTitleMutation(key) else { return }
        pendingWatched = true
        errorMessage = nil
        let ticket = model.ticket
        Task {
            defer {
                pendingWatched = false
                model.endTitleMutation(key)
            }
            do {
                var body = JSONObject()
                body["watched"] = .bool(target)
                if let episode { body["episodeId"] = .string(episode.id) }
                if title.isSeries, episode == nil {
                    guard let ids = wholeSeriesIds else {
                        throw LanternError.refused("Review every season before marking the whole series.")
                    }
                    body["reviewedEpisodeIds"] = .array(ids.map { .string($0) })
                }
                let reply = try await model.call("watched/\(URIEncoding.component(title.id))", method: "POST",
                                                 body: .object(body), ticket: ticket)
                guard model.isCurrent(ticket) else { return }
                guard reply.objectValue?.bool("ok") == true else {
                    throw LanternError.refused("Lantern did not confirm this watched change.")
                }
                watched = target
                model.contentChanged()
                onChanged()
            } catch let error as LanternError where error.status == 409 {
                guard model.isCurrent(ticket) else { return }
                conflictLocked = true
                errorMessage = "This title changed on the server. Review the episodes again before marking it."
                if let onReload {
                    let reloaded = await onReload()
                    if reloaded, model.isCurrent(ticket) { conflictLocked = false }
                } else {
                    onChanged()
                }
            } catch {
                guard model.isCurrent(ticket) else { return }
                errorMessage = LanternError.text(error)
                onChanged()
            }
        }
    }

    private func toggleSaved() {
        let target = !saved
        let key = "save-\(title.id)"
        guard !pendingSave, model.beginTitleMutation(key) else { return }
        pendingSave = true
        errorMessage = nil
        let ticket = model.ticket
        Task {
            defer {
                pendingSave = false
                model.endTitleMutation(key)
            }
            do {
                let reply = try await model.call("titles/\(URIEncoding.component(title.id))/watch-later", method: "POST",
                                                 body: .object(JSONObject([("saved", .bool(target))])), ticket: ticket)
                guard model.isCurrent(ticket) else { return }
                guard reply.objectValue?.bool("saved") == target else {
                    throw LanternError.refused("Lantern did not confirm this Watch later change.")
                }
                saved = target
                model.contentChanged()
                onChanged()
            } catch {
                guard model.isCurrent(ticket) else { return }
                errorMessage = LanternError.text(error)
                onChanged()
            }
        }
    }
}

struct TitleView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.displayScale) private var displayScale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let titleId: String
    @State private var title: Title?
    @State private var loadFailure: String?
    @State private var presentation: TitlePresentation?
    @State private var synopsisExpanded = false
    @State private var selectedEpisode: Episode?
    @State private var quickPlayBusy = false
    @State private var actionMessage: String?
    @State private var scrollToEpisodesToken = 0
    @State private var scrollToDetailsToken = 0
    @FocusState private var focusedEpisodeId: String?

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            let heroHeight = min(max(geometry.size.height * 0.50, 280), 560)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        if let title {
                            hero(title: title, heroHeight: heroHeight, metrics: metrics)
                            content(title: title, metrics: metrics)
                        } else if let loadFailure {
                            FailureView(message: loadFailure) {
                                Task { await loadAll() }
                            }
                            .padding(metrics.gutter)
                        } else {
                            LoadingView(what: "title details")
                                .padding(metrics.gutter)
                        }
                    }
                    .padding(.bottom, metrics.sectionGap)
                }
                .background(LanternTheme.canvas)
                .overlay {
                    #if os(tvOS)
                    if let episode = selectedEpisode {
                        ZStack(alignment: .trailing) {
                            LanternTheme.scrim.ignoresSafeArea()
                                .onTapGesture { closeEpisodePanel() }
                            EpisodeView(titleId: titleId, episodeId: episode.id, onClose: { closeEpisodePanel() })
                                .frame(width: 480)
                                .frame(maxHeight: .infinity)
                                .background(LanternTheme.navigation)
                                .focusSection()
                                .onExitCommand { closeEpisodePanel() }
                        }
                    }
                    #endif
                }
                .onChange(of: scrollToEpisodesToken) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.25)) {
                        proxy.scrollTo("episodes-section", anchor: .top)
                    }
                }
                .onChange(of: scrollToDetailsToken) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.25)) {
                        proxy.scrollTo("title-details", anchor: .top)
                    }
                }
            }
        }
        .task(id: "\(model.generation)-\(model.visitID)-\(model.contentRevision)") {
            await loadAll()
        }
        #if os(iOS)
        .sheet(item: $selectedEpisode) { episode in
            EpisodeView(titleId: titleId, episodeId: episode.id, onClose: { closeEpisodePanel() })
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(LanternTheme.panel)
                .presentationCornerRadius(20)
        }
        #endif
    }

    private func closeEpisodePanel() {
        let trigger = selectedEpisode?.id ?? focusedEpisodeId
        selectedEpisode = nil
        #if os(tvOS)
        focusedEpisodeId = nil
        Task { @MainActor in
            await Task.yield()
            focusedEpisodeId = trigger
        }
        #endif
    }

    private var backdropRaw: String {
        if let title, !title.backdrop.isEmpty { return title.backdrop }
        if let backdrop = presentation?.facts?.backdrop, !backdrop.isEmpty { return backdrop }
        return ""
    }

    private func hero(title: Title, heroHeight: CGFloat, metrics: LanternMetrics) -> some View {
        GeometryReader { geometry in
            ZStack(alignment: .bottomLeading) {
                PosterFallbackView(titleId: title.id, title: title.name, kind: title.kind, year: title.year, cornerRadius: 0)
                    .frame(width: geometry.size.width, height: geometry.size.height)
                if !backdropRaw.isEmpty {
                    PosterArtView(raw: backdropRaw, role: .backdrop,
                                  widthPixels: max(1, Int((geometry.size.width * displayScale).rounded(.up))),
                                  titleId: title.id, title: title.name, kind: title.kind, year: title.year,
                                  cornerRadius: 0, aspectRatio: max(0.2, geometry.size.width / max(1, geometry.size.height)))
                        .frame(width: geometry.size.width, height: geometry.size.height)
                        .clipped()
                }
                VStack(spacing: 0) {
                    LinearGradient(colors: [.black.opacity(0.45), .clear], startPoint: .top, endPoint: .bottom)
                        .frame(height: geometry.size.height * 0.22)
                    Spacer()
                }
                LinearGradient(stops: [
                    .init(color: LanternTheme.canvas.opacity(0), location: 0),
                    .init(color: LanternTheme.canvas.opacity(0.30), location: 0.45),
                    .init(color: LanternTheme.canvas.opacity(0.82), location: 0.78),
                    .init(color: LanternTheme.canvas, location: 1),
                ], startPoint: .top, endPoint: .bottom)
                VStack(alignment: .leading, spacing: 0) {
                    HStack {
                        backButton
                        Spacer(minLength: 0)
                    }
                    Spacer(minLength: 0)
                    VStack(alignment: .leading, spacing: 8) {
                        if let tagline = presentation?.facts?.tagline, !tagline.isEmpty {
                            Text(tagline)
                                .font(LanternType.eyebrow)
                                .tracking(LanternType.tracking(.eyebrow))
                                .foregroundStyle(LanternTheme.amber)
                                .lineLimit(2)
                        }
                        Text(title.name)
                            .font(LanternType.spotlight)
                            .tracking(LanternType.tracking(.spotlight))
                            .foregroundStyle(LanternTheme.primary)
                            .lineLimit(3)
                            .minimumScaleFactor(0.75)
                            .accessibilityAddTraits(.isHeader)
                        if !metadata(title).isEmpty {
                            Text(metadata(title))
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.secondary)
                                .lineLimit(3)
                        }
                    }
                }
                .padding(.horizontal, metrics.gutter)
                .padding(.top, 8)
                .padding(.bottom, 16)
                .frame(width: geometry.size.width, height: geometry.size.height, alignment: .bottomLeading)
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
            .clipped()
        }
        .frame(height: heroHeight)
    }

    private var backButton: some View {
        Button {
            model.back()
        } label: {
            Image(systemName: "chevron.left")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(LanternTheme.primary)
                .frame(width: 44, height: 44)
                .background(Circle().fill(LanternTheme.canvas.opacity(0.65)))
                .overlay(Circle().strokeBorder(LanternTheme.hairline, lineWidth: 1))
                .lanternFocusRing(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back")
        .accessibilityIdentifier("back")
    }

    private func metadata(_ title: Title) -> String {
        let facts = presentation?.facts
        var parts: [String] = []
        if title.year > 0 { parts.append(String(title.year)) }
        if title.isSeries { parts.append("Series") } else { parts.append("Film") }
        if let rating = title.ageRating {
            parts.append("Age \(rating)+")
        } else if let cert = facts?.certification, !cert.isEmpty {
            parts.append(cert)
        } else if let country = facts?.certificationCountry, !country.isEmpty, facts?.certification != nil {
            parts.append(country)
        }
        if let runtime = runtimeText(title) { parts.append(runtime) }
        let genres = (facts?.genres.isEmpty == false ? facts?.genres : nil) ?? title.genres
        if !genres.isEmpty { parts.append(genres.prefix(3).joined(separator: ", ")) }
        if let resolution = title.resolution, !resolution.isEmpty { parts.append(resolution) }
        return parts.joined(separator: " · ")
    }

    private func runtimeText(_ title: Title) -> String? {
        if let minutes = presentation?.facts?.runtime, minutes > 0 {
            let hours = minutes / 60
            let mins = minutes % 60
            if hours > 0 { return mins > 0 ? "\(hours)h \(mins)m" : "\(hours)h" }
            return "\(mins)m"
        }
        if title.isSeries, let episode = nextEpisode(for: title), episode.duration > 0 {
            return Clock.label(episode.duration)
        }
        if !title.isSeries, title.duration > 0 {
            return Clock.label(title.duration)
        }
        return nil
    }

    private func nextEpisode(for title: Title) -> Episode? {
        guard let id = title.playEpisodeId else { return nil }
        return title.episodes.first { $0.id == id }
    }

    private func primaryLabel(for title: Title) -> String {
        if title.isSeries {
            if title.playbackAction == "choose" { return "Choose" }
            guard let episode = nextEpisode(for: title), episode.isPlayable else { return "Choose" }
            if title.playbackAction == "resume", episode.position > 0, !episode.completed { return "Resume" }
            if title.playbackAction == "next" { return "Next" }
            return "Play"
        }
        if !title.available || !title.isPlayable || title.playbackAction == "choose" { return "Details" }
        if title.playbackAction == "resume", title.position > 0, !title.completed { return "Resume" }
        if title.playbackAction == "replay" { return "Replay" }
        return "Play"
    }

    private func primaryShowsPlay(for title: Title) -> Bool {
        ["Play", "Resume", "Replay", "Next"].contains(primaryLabel(for: title))
    }

    private func isResumed(_ title: Title) -> Bool {
        if title.isSeries {
            if title.playbackAction == "resume", title.position > 0, !title.completed { return true }
            if let episode = nextEpisode(for: title) {
                return episode.position > 0 && !episode.completed
            }
            return false
        }
        return (title.playbackAction == "resume" && title.position > 0 && !title.completed) || title.progress > 0
    }

    private func primaryAction(_ title: Title) {
        let label = primaryLabel(for: title)
        if label == "Details" {
            synopsisExpanded = true
            scrollToDetailsToken += 1
            return
        }
        if label == "Choose" {
            scrollToEpisodesToken += 1
            return
        }
        if title.isSeries, nextEpisode(for: title) == nil {
            scrollToEpisodesToken += 1
            return
        }
        launch(titleId: title.id, episodeId: nil, fromStart: false)
    }

    private func launch(titleId: String, episodeId: String?, fromStart: Bool) {
        guard !quickPlayBusy else { return }
        quickPlayBusy = true
        actionMessage = nil
        let ticket = model.ticket
        Task {
            defer { quickPlayBusy = false }
            let outcome = await PlaybackSelection.launch(titleId: titleId, episodeId: episodeId, model: model,
                                                        ticket: ticket, fromStart: fromStart)
            guard model.isCurrent(ticket) else { return }
            switch outcome {
            case .started, .cancelled:
                break
            case .chooseEpisode:
                scrollToEpisodesToken += 1
            case let .needsVersionChoice(id, ep):
                model.go(.versions(titleId: id, episodeId: ep))
            case let .failed(message):
                actionMessage = message
            }
        }
    }

    private func progressValue(_ title: Title) -> Double? {
        if title.progress > 0, title.progress.isFinite { return min(1, max(0, title.progress)) }
        if title.isSeries, let episode = nextEpisode(for: title), episode.duration > 0, episode.position > 0 {
            let value = episode.position / episode.duration
            return value.isFinite ? min(1, max(0, value)) : nil
        }
        if !title.isSeries, title.duration > 0, title.position > 0 {
            let value = title.position / title.duration
            return value.isFinite ? min(1, max(0, value)) : nil
        }
        return nil
    }

    @ViewBuilder
    private func content(title: Title, metrics: LanternMetrics) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            TitleActions(title: title, episode: nil,
                         primaryLabel: primaryLabel(for: title),
                         primaryShowsPlay: primaryShowsPlay(for: title),
                         primaryBusy: quickPlayBusy,
                         onPrimary: { primaryAction(title) },
                         onChanged: { Task { _ = await reloadTitle() } },
                         onReload: { await reloadTitle() })
            if isResumed(title) {
                let episodeId = title.isSeries ? nextEpisode(for: title)?.id : nil
                if !title.isSeries || episodeId != nil {
                    Button("Play from the beginning") {
                        launch(titleId: title.id, episodeId: nil, fromStart: true)
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                    .disabled(quickPlayBusy)
                }
            }
            if let actionMessage {
                Text(actionMessage)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.danger)
                    .accessibilityIdentifier("failure")
            }
            if let progress = progressValue(title) {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressLine(progress: progress, label: "\(title.name) progress")
                    Text("\(Int((progress * 100).rounded()))% watched")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
            let overview = synopsis(title)
            if !overview.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(overview)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                        .lineLimit(synopsisExpanded ? nil : 3)
                    if overview.count > 160 {
                        Button(synopsisExpanded ? "Show less" : "More") {
                            synopsisExpanded.toggle()
                        }
                        .buttonStyle(.plain)
                        .font(LanternType.action)
                        .foregroundStyle(LanternTheme.amber)
                    }
                }
            }
            if title.isSeries {
                SeriesBody(title: title, episodeFocus: $focusedEpisodeId,
                           onSelectEpisode: { episode in
                               focusedEpisodeId = episode.id
                               selectedEpisode = episode
                           },
                           onRetry: { Task { _ = await reloadTitle() } })
                    .id("episodes-section")
            } else if !title.isPlayable || !title.available {
                Text(title.available ? "No playable file is available for this film right now. It may be missing, unreadable or not acquired yet."
                                     : (title.requested ? "This title has been requested and is not available yet." : "This title is not available right now."))
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            }
            castAndCrew(title: title, metrics: metrics)
            detailsSection(title: title)
                .id("title-details")
            relatedSection(metrics: metrics)
        }
        .padding(.horizontal, metrics.gutter)
        .padding(.top, 18)
    }

    private func synopsis(_ title: Title) -> String {
        if let factsOverview = presentation?.facts?.overview, !factsOverview.isEmpty { return factsOverview }
        return title.overview
    }

    @ViewBuilder
    private func castAndCrew(title: Title, metrics: LanternMetrics) -> some View {
        if let loaded = presentation, loaded.state == .ready, !(loaded.cast.isEmpty && loaded.crew.isEmpty) {
            VStack(alignment: .leading, spacing: 10) {
                if !loaded.cast.isEmpty {
                    Text("Cast")
                        .font(LanternType.rail)
                        .tracking(LanternType.tracking(.rail))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 16) {
                            ForEach(Array(loaded.cast.enumerated()), id: \.offset) { _, person in
                                PersonBadge(person: person)
                            }
                        }
                    }
                }
                if !loaded.crew.isEmpty {
                    Text("Crew")
                        .font(LanternType.rail)
                        .tracking(LanternType.tracking(.rail))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 16) {
                            ForEach(Array(loaded.crew.enumerated()), id: \.offset) { _, person in
                                PersonBadge(person: person)
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func detailsSection(title: Title) -> some View {
        let facts = presentation?.facts
        let rows: [(String, String)] = detailRows(title, facts)
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text("Details")
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .top, spacing: 12) {
                        Text(row.0)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                            .frame(width: 110, alignment: .leading)
                        Text(row.1)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.secondary)
                            .multilineTextAlignment(.leading)
                    }
                }
            }
        }
    }

    private func detailRows(_ title: Title, _ facts: PresentationFacts?) -> [(String, String)] {
        var rows: [(String, String)] = []
        if let released = facts?.released, !released.isEmpty { rows.append(("Released", released)) }
        if let last = facts?.lastAired, !last.isEmpty { rows.append(("Last aired", last)) }
        if let runtime = runtimeText(title) { rows.append(("Runtime", runtime)) }
        if let status = facts?.status, !status.isEmpty { rows.append(("Status", status)) }
        if let original = facts?.originalName, !original.isEmpty, original != title.name { rows.append(("Original title", original)) }
        if let studios = facts?.studios, !studios.isEmpty { rows.append(("Studios", studios.joined(separator: ", "))) }
        if let networks = facts?.networks, !networks.isEmpty { rows.append(("Networks", networks.joined(separator: ", "))) }
        if let languages = facts?.languages, !languages.isEmpty { rows.append(("Languages", languages.joined(separator: ", "))) }
        if let countries = facts?.countries, !countries.isEmpty { rows.append(("Countries", countries.joined(separator: ", "))) }
        let genres = (facts?.genres.isEmpty == false ? facts?.genres : nil) ?? title.genres
        if !genres.isEmpty { rows.append(("Genres", genres.joined(separator: ", "))) }
        if let cert = facts?.certification, !cert.isEmpty {
            let country = facts?.certificationCountry ?? ""
            rows.append(("Certification", country.isEmpty ? cert : "\(cert) (\(country))"))
        }
        if let resolution = title.resolution, !resolution.isEmpty { rows.append(("Quality", resolution)) }
        return rows
    }

    @ViewBuilder
    private func relatedSection(metrics: LanternMetrics) -> some View {
        if let loaded = presentation, loaded.state == .ready, !loaded.localRelated.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text("More like this")
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: metrics.cardGap) {
                        ForEach(loaded.localRelated) { item in
                            if let targetId = item.titleId {
                                PosterCard(titleId: targetId, title: item.name,
                                           caption: [item.year > 0 ? String(item.year) : nil,
                                                     item.titleId != nil ? nil : "Not in library"].compactMap { $0 }.joined(separator: " · "),
                                           poster: item.poster, kind: item.kind, year: item.year,
                                           width: metrics.posterWidth)
                                {
                                    model.go(.title(titleId: targetId))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func loadAll() async {
        let ticket = model.ticket
        async let detail: Bool = loadTitle(ticket: ticket)
        async let extra: Void = loadPresentation(ticket: ticket)
        _ = await (detail, extra)
    }

    private func reloadTitle() async -> Bool {
        let ticket = model.ticket
        return await loadTitle(ticket: ticket)
    }

    private func loadTitle(ticket: Ticket) async -> Bool {
        do {
            let value = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket)
            guard model.isCurrent(ticket) else { return false }
            guard let object = value.objectValue else { throw LanternError.unreadable }
            let loaded = try Title.read(object)
            guard loaded.id == titleId else { throw LanternError.refused("Lantern answered for a different title.") }
            title = loaded
            loadFailure = nil
            return true
        } catch {
            guard model.isCurrent(ticket) else { return false }
            if title == nil { loadFailure = LanternError.text(error) }
            return false
        }
    }

    private func loadPresentation(ticket: Ticket) async {
        do {
            let value = try await model.call("titles/\(URIEncoding.component(titleId))/presentation", ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            presentation = try TitlePresentation.read(value)
        } catch {
            return
        }
    }
}

struct PersonBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(\.displayScale) private var displayScale
    let person: PresentationPerson
    @State private var image: UIImage?
    @State private var imageIdentity: String?

    private var digest: String {
        "\(person.image)|\(model.visitID)|\(model.profile?.id ?? "")|\(model.artworkRevision)"
    }

    private var initials: String {
        let parts = person.name.split(separator: " ").prefix(2)
        let letters = parts.compactMap { $0.first.map(String.init) }.joined().uppercased()
        return letters.isEmpty ? "?" : letters
    }

    var body: some View {
        VStack(spacing: 8) {
            ZStack {
                Circle().fill(LanternTheme.elevated)
                if let image, imageIdentity == digest {
                    Image(uiImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: 56, height: 56)
                        .clipShape(Circle())
                } else {
                    Text(initials)
                        .font(LanternType.card)
                        .foregroundStyle(LanternTheme.secondary)
                }
            }
            .frame(width: 56, height: 56)
            .overlay(Circle().strokeBorder(LanternTheme.hairline, lineWidth: 1))
            .accessibilityHidden(true)
            VStack(spacing: 2) {
                Text(person.name)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                if !person.role.isEmpty {
                    Text(person.role)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                }
            }
        }
        .frame(width: 92)
        .accessibilityElement(children: .combine)
        .task(id: digest) {
            image = nil
            imageIdentity = nil
            guard !person.image.isEmpty, let loader = model.artwork else { return }
            let pixels = max(1, Int((56 * displayScale).rounded(.up)))
            let loaded = await loader.load(raw: person.image, role: .cast, widthPixels: pixels)
            guard !Task.isCancelled, digest == self.digest, model.artwork === loader else { return }
            if let loaded {
                image = loaded
                imageIdentity = digest
            }
        }
    }
}

struct SeriesBody: View {
    @Environment(AppModel.self) private var model
    let title: Title
    var episodeFocus: FocusState<String?>.Binding? = nil
    let onSelectEpisode: (Episode) -> Void
    var onRetry: (() -> Void)? = nil
    @State private var selectedSeason: Int?
    @State private var seasonPresentation: SeasonPresentation?
    @State private var seasonPresentationSeason: Int?
    @State private var seasonLoading = false
    @State private var retryToken = 0

    private var seasonNumbers: [Int] {
        Array(Set(title.seasons.map(\.number) + title.episodes.map(\.season))).sorted { a, b in
            if a == b { return false }
            if a == 0 { return false }
            if b == 0 { return true }
            return a < b
        }
    }

    private var activeSeason: Int {
        if let selectedSeason, seasonNumbers.contains(selectedSeason) { return selectedSeason }
        if let saved = model.season(for: title.id), seasonNumbers.contains(saved) { return saved }
        if let play = title.playSeason, seasonNumbers.contains(play) { return play }
        if let ordinary = seasonNumbers.first(where: { $0 != 0 }) { return ordinary }
        return seasonNumbers.first ?? 0
    }

    private var seasonTitle: String {
        let active = activeSeason
        if let season = title.seasons.first(where: { $0.number == active }), !season.name.isEmpty { return season.name }
        return active == 0 ? "Specials" : "Season \(active)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Episodes")
                .font(LanternType.rail)
                .tracking(LanternType.tracking(.rail))
                .foregroundStyle(LanternTheme.primary)
                .accessibilityAddTraits(.isHeader)
            if seasonNumbers.isEmpty {
                Text("No seasons are known for this series yet.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(seasonNumbers, id: \.self) { number in
                            let season = title.seasons.first { $0.number == number }
                            let label = (season?.name.isEmpty == false ? season?.name : nil) ?? (number == 0 ? "Specials" : "Season \(number)")
                            FilterPill(title: label, selected: activeSeason == number) {
                                selectedSeason = number
                                model.setSeason(number, for: title.id)
                            }
                        }
                    }
                }
                Text(seasonTitle)
                    .font(LanternType.card)
                    .foregroundStyle(LanternTheme.secondary)
                if seasonLoading {
                    HStack(spacing: 8) {
                        ProgressView().tint(LanternTheme.amber)
                        Text("Loading episode details…")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                }
                episodeList
            }
        }
        .task(id: "\(title.id)-\(activeSeason)-\(retryToken)-\(model.visitID)") {
            await loadSeason(activeSeason)
        }
    }

    @ViewBuilder
    private var episodeList: some View {
        let active = activeSeason
        let local = title.episodes.filter { $0.season == active }.sorted { $0.number < $1.number }
        let season = title.seasons.first { $0.number == active }
        if let season, !season.loaded, local.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("The episode list for this season is not loaded on the server yet.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
                Button("Retry") {
                    retryToken += 1
                    onRetry?()
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
            }
        } else if local.isEmpty {
            Text("No episodes are listed for this season yet.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(local) { episode in
                    let meta = seasonPresentationSeason == active ? seasonPresentation?.metadata(for: episode.id) : nil
                    EpisodeRow(episode: episode,
                               displayName: (meta?.name.isEmpty == false ? meta?.name : nil) ?? episode.name,
                               overview: meta?.overview ?? "",
                               still: meta?.still,
                               runtime: meta?.runtime,
                               focus: episodeFocus) {
                        onSelectEpisode(episode)
                    }
                }
            }
        }
    }

    private func loadSeason(_ season: Int) async {
        if seasonPresentationSeason != season {
            seasonPresentation = nil
            seasonPresentationSeason = nil
        }
        seasonLoading = true
        let ticket = model.ticket
        do {
            let value = try await model.call("titles/\(URIEncoding.component(title.id))/presentation/seasons/\(season)", ticket: ticket)
            guard !Task.isCancelled, model.isCurrent(ticket), activeSeason == season else { return }
            let parsed = try SeasonPresentation.read(value)
            seasonPresentation = parsed
            seasonPresentationSeason = season
            seasonLoading = false
        } catch {
            guard !Task.isCancelled, model.isCurrent(ticket), activeSeason == season else { return }
            seasonPresentation = nil
            seasonPresentationSeason = nil
            seasonLoading = false
        }
    }
}

extension View {
    @ViewBuilder
    func optionalEpisodeFocus(_ binding: FocusState<String?>.Binding?, equals id: String) -> some View {
        if let binding {
            focused(binding, equals: id)
        } else {
            self
        }
    }
}

struct EpisodeRow: View {
    @Environment(\.displayScale) private var displayScale
    let episode: Episode
    let displayName: String
    let overview: String
    let still: String?
    let runtime: Int?
    var focus: FocusState<String?>.Binding? = nil
    let action: () -> Void

    private var caption: String {
        var parts: [String] = ["S\(episode.season) E\(episode.number)"]
        if let runtime, runtime > 0 {
            parts.append("\(runtime) min")
        } else if episode.duration > 0 {
            parts.append(Clock.label(episode.duration))
        }
        if !episode.isPlayable {
            parts.append("Unavailable")
        } else if episode.completed {
            parts.append("Watched")
        } else if episode.position > 0 {
            parts.append("Resume at \(Clock.label(episode.position))")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 12) {
                PosterArtView(raw: still?.isEmpty == false ? still : nil, role: .still,
                              widthPixels: max(1, Int((128 * displayScale).rounded(.up))),
                              titleId: episode.id, title: displayName, kind: "series", year: nil,
                              cornerRadius: 8, aspectRatio: 16 / 9)
                    .frame(width: 128, height: 72)
                VStack(alignment: .leading, spacing: 4) {
                    Text(displayName)
                        .font(LanternType.card)
                        .foregroundStyle(episode.isPlayable ? LanternTheme.primary : LanternTheme.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(caption)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                    if !overview.isEmpty {
                        Text(overview)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.secondary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(LanternTheme.muted)
                    .padding(.top, 4)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.panel)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .optionalEpisodeFocus(focus, equals: episode.id)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([displayName, caption, overview].filter { !$0.isEmpty }.joined(separator: ". "))
        .accessibilityAddTraits(.isButton)
    }
}

struct EpisodeView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    let titleId: String
    let episodeId: String
    var onClose: (() -> Void)? = nil
    @State private var title: Title?
    @State private var episode: Episode?
    @State private var list: MediaVersionList?
    @State private var failure: String?
    @State private var versionFailure: String?

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    header(metrics: metrics)
                    if let title, let episode {
                        Text("S\(episode.season) E\(episode.number) · \(title.name)")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                        Text(episode.name)
                            .font(LanternType.rail)
                            .tracking(LanternType.tracking(.rail))
                            .foregroundStyle(LanternTheme.primary)
                            .accessibilityAddTraits(.isHeader)
                        TitleActions(title: title, episode: episode, showsPrimary: false,
                                     onChanged: { Task { _ = await load() } },
                                     onReload: { await load() })
                        if let list {
                            PlayButtons(title: title, episode: episode, list: list)
                        } else if episode.isPlayable, let versionFailure {
                            InlineFailure(message: versionFailure) {
                                Task { _ = await load() }
                            }
                        } else if episode.isPlayable {
                            LoadingView(what: "versions")
                        } else {
                            Text("This episode has no playable file right now. Lantern does not skip to another episode automatically.")
                                .font(LanternType.body)
                                .foregroundStyle(LanternTheme.secondary)
                        }
                    } else if let failure {
                        FailureView(message: failure) {
                            Task { _ = await load() }
                        }
                    } else {
                        LoadingView(what: "the episode")
                    }
                }
                .padding(metrics.gutter)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(LanternTheme.canvas)
        }
        .task(id: "\(model.generation)-\(model.visitID)-\(model.contentRevision)") {
            _ = await load()
        }
    }

    private func header(metrics: LanternMetrics) -> some View {
        HStack(spacing: 12) {
            if let onClose {
                Button {
                    onClose()
                } label: {
                    Label("Close", systemImage: "xmark")
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .accessibilityIdentifier("close-episode")
            } else if !model.route.isRoot {
                Button {
                    model.back()
                } label: {
                    Label("Back", systemImage: "chevron.left")
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .accessibilityIdentifier("back")
            }
            Text(title?.name ?? "Episode")
                .font(LanternType.page)
                .tracking(LanternType.tracking(.page))
                .foregroundStyle(LanternTheme.primary)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
    }

    private func load() async -> Bool {
        versionFailure = nil
        let ticket = model.ticket
        do {
            let value = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket)
            guard model.isCurrent(ticket) else { return false }
            guard let object = value.objectValue else { throw LanternError.unreadable }
            let loaded = try Title.read(object)
            guard loaded.id == titleId else { throw LanternError.refused("Lantern answered for a different title.") }
            guard let found = loaded.episodes.first(where: { $0.id == episodeId }) else {
                throw LanternError.refused("This episode is no longer listed for this series.")
            }
            var versions: MediaVersionList?
            if found.isPlayable {
                let path = "media-versions/\(URIEncoding.component(loaded.id))?episode=\(URIEncoding.component(found.id))"
                let rawList = try await model.call(path, ticket: ticket)
                guard model.isCurrent(ticket) else { return false }
                let parsed = try MediaVersionList.read(rawList)
                guard parsed.titleId == loaded.id, parsed.episodeId == found.id, parsed.itemId == found.id else {
                    throw LanternError.refused("Lantern sent version details for a different episode.")
                }
                versions = parsed
            }
            title = loaded
            episode = found
            list = versions
            failure = nil
            versionFailure = nil
            return true
        } catch {
            guard model.isCurrent(ticket) else { return false }
            if title == nil || episode == nil {
                failure = LanternError.text(error)
            } else {
                list = nil
                versionFailure = LanternError.text(error)
            }
            return false
        }
    }
}

struct PlayButtons: View {
    @Environment(AppModel.self) private var model
    let title: Title
    let episode: Episode?
    let list: MediaVersionList

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let chosen = list.preferred, !list.versions.isEmpty {
                if list.selectionUnavailable {
                    Text("The version you last watched is no longer available. Lantern will play the default version.")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.primary)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(LanternTheme.elevated)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                }
                let resume = chosen.resumePoint
                HStack(spacing: 10) {
                    if resume > 0 {
                        Button("Resume at \(Clock.label(resume))") { play(chosen, at: resume) }
                            .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                            .accessibilityIdentifier("resume")
                        Button("Play from the beginning") { play(chosen, at: 0) }
                            .buttonStyle(LanternButtonStyle(kind: .secondary))
                    } else {
                        Button("Play") { play(chosen, at: 0) }
                            .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                            .accessibilityIdentifier("play")
                    }
                }
                Text(chosen.summary)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
                if let note = chosen.note, !note.isEmpty {
                    Text(note)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
                if chosen.isRange { noticeBlock(SessionCheck.segmentModeReason) }
                if chosen.isParts {
                    noticeBlock(Parts.modeReason)
                    noticeBlock(Parts.evidenceNotice)
                }
                if list.selectionUnavailable || list.versions.count > 1 {
                    Button("Choose version (\(list.versions.count))") {
                        model.go(.versions(titleId: title.id, episodeId: episode?.id))
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                }
            } else {
                Text(episode == nil ? "No playable version is available for this film right now."
                                    : "This episode has no playable file right now.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            }
        }
    }

    private func noticeBlock(_ text: String) -> some View {
        Text(text)
            .font(LanternType.metadata)
            .foregroundStyle(LanternTheme.secondary)
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.elevated)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func play(_ version: MediaVersion, at start: Double) {
        model.go(.preparing(.vod(VodTarget(title: title, episode: episode, version: version, list: list,
                                           start: start, options: VodOptions()))))
    }
}

struct VersionsView: View {
    @Environment(AppModel.self) private var model
    let titleId: String
    let episodeId: String?
    @State private var state: Load<(Title, Episode?, MediaVersionList)> = .loading

    var body: some View {
        Page(title: "Choose version") {
            Text("Different editions can have different running times, scene order and timing. Each version keeps its own position.")
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.secondary)
            switch state {
            case .loading:
                LoadingView(what: "versions")
            case let .failed(message):
                FailureView(message: message) {
                    Task { await load() }
                }
            case let .loaded((title, episode, list)):
                if list.selectionUnavailable {
                    Text("The version you last watched is no longer available. Choose a version below.")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.primary)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(LanternTheme.elevated)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                }
                if list.versions.isEmpty {
                    Text(episode == nil ? "No playable version is available for this film right now."
                                        : "This episode has no playable file right now.")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                }
                ForEach(Array(list.versions.enumerated()), id: \.offset) { _, version in
                    versionRow(title: title, episode: episode, list: list, version: version)
                }
            }
        }
        .task(id: "\(model.generation)-\(model.visitID)") {
            await load()
        }
    }

    @ViewBuilder
    private func versionRow(title: Title, episode: Episode?, list: MediaVersionList, version: MediaVersion) -> some View {
        let start = version.resumePoint
        let selected = version.versionKey == list.selectedVersionKey || version.selected
        Button {
            model.go(.preparing(.vod(VodTarget(title: title, episode: episode, version: version, list: list,
                                               start: start, options: VodOptions()))))
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(version.displayName)
                            .font(LanternType.card)
                            .foregroundStyle(LanternTheme.primary)
                            .multilineTextAlignment(.leading)
                        Text(version.summary)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.secondary)
                            .multilineTextAlignment(.leading)
                    }
                    Spacer(minLength: 0)
                    if selected {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(LanternTheme.amber)
                            .accessibilityLabel("Selected version")
                    }
                }
                HStack(spacing: 8) {
                    Text(start > 0 ? "Resume at \(Clock.label(start))" : "Start from the beginning")
                        .font(LanternType.action)
                        .foregroundStyle(LanternTheme.amber)
                    if version.selected { Text("Last watched").font(LanternType.metadata).foregroundStyle(LanternTheme.muted) }
                }
                if let note = version.note, !note.isEmpty {
                    Text(note)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
                if version.isRange {
                    Text("Reviewed episode range of a combined file · Auto only.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                }
                if version.isParts {
                    Text(Parts.modeReason)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                    Text(Parts.evidenceNotice)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.panel)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(selected ? LanternTheme.amber.opacity(0.45) : LanternTheme.hairline, lineWidth: 1))
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        do {
            let value = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            guard let object = value.objectValue else { throw LanternError.unreadable }
            let title = try Title.read(object)
            guard title.id == titleId else { throw LanternError.refused("Lantern answered for a different title.") }
            let episode: Episode?
            if let episodeId {
                guard let found = title.episodes.first(where: { $0.id == episodeId }) else {
                    throw LanternError.refused("This episode is no longer listed for this series.")
                }
                episode = found
            } else {
                episode = nil
            }
            var path = "media-versions/\(URIEncoding.component(title.id))"
            if let episode { path += "?episode=\(URIEncoding.component(episode.id))" }
            let rawList = try await model.call(path, ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            let list = try MediaVersionList.read(rawList)
            let expectedItem = episode?.id ?? title.id
            guard list.titleId == title.id, list.episodeId == episode?.id, list.itemId == expectedItem else {
                throw LanternError.refused("Lantern sent version details for a different item.")
            }
            state = .loaded((title, episode, list))
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}
