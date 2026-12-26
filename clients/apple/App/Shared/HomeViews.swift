import LanternCore
import SwiftUI

extension View {
    @ViewBuilder
    func homeCardFocus(_ binding: FocusState<String?>.Binding, equals id: String) -> some View {
        #if os(tvOS)
        self.focused(binding, equals: id)
        #else
        self
        #endif
    }
}

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var feedState: Load<Feed> = .loading
    @State private var recordings: [Recording] = []
    @State private var recordingsLoaded = false
    @State private var recordingsError: String?
    @State private var watchLaterFallback: [Title]?
    @State private var watchLaterError: String?
    @State private var manualHeroTitle: Title?
    @State private var savedOverrides: [String: Bool] = [:]
    @State private var mutationMessage: String?
    @State private var pendingSaves: Set<String> = []
    @FocusState private var focusedCard: String?
    @State private var focusTask: Task<Void, Never>?
    @State private var scrollRestoreToken = 0

    private var loadKey: String {
        "\(model.generation)-\(model.visitID)-\(model.contentRevision)"
    }

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: metrics.railGap) {
                        Color.clear.frame(height: 0).id("home-top")
                        #if os(tvOS)
                        HStack {
                            Spacer(minLength: 0)
                            Button {
                                Task { await reload() }
                            } label: {
                                Label("Refresh", systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(LanternButtonStyle(kind: .secondary))
                            .accessibilityIdentifier("home-refresh")
                        }
                        .padding(.horizontal, metrics.gutter)
                        #endif
                        if let feed = loadedFeed {
                            if let hero = heroTitle(feed) {
                                SpotlightHero(title: hero,
                                              isSaved: isSaved(hero),
                                              primaryLabel: primaryLabel(hero),
                                              primaryShowsPlay: primaryShowsPlay(hero),
                                              metrics: metrics,
                                              onPrimary: { primaryAction(hero) },
                                              onDetails: { model.go(.title(titleId: hero.id)) },
                                              onToggleSaved: { toggleSaved(hero) })
                                    .padding(.bottom, 4)
                            }
                            if let mutationMessage {
                                Text(mutationMessage)
                                    .font(LanternType.metadata)
                                    .foregroundStyle(LanternTheme.danger)
                                    .padding(.horizontal, metrics.gutter)
                            }
                            rails(feed: feed, metrics: metrics)
                            if feedIsEmpty(feed) {
                                EmptyState(systemImage: "house",
                                           title: "Nothing to watch just yet",
                                           message: "Your household library may be empty. Browse the library or see what is on live TV.",
                                           actionTitle: "Browse Library",
                                           action: { model.selectTab(.library) })
                                Button("Live TV") { model.selectTab(.channels) }
                                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                                    .padding(.horizontal, metrics.gutter)
                            }
                        } else if case let .failed(message) = feedState {
                            failureHome(message: message, metrics: metrics)
                        } else {
                            loadingHome(metrics: metrics)
                        }
                    }
                    .padding(.bottom, metrics.sectionGap)
                }
                .background(LanternTheme.canvas)
                #if os(iOS)
                .refreshable { await reload() }
                #endif
                .onChange(of: model.rootResetToken) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo("home-top", anchor: .top)
                    }
                }
                .onChange(of: scrollRestoreToken) { _, _ in
                    guard let position = model.position(.home) else { return }
                    guard position.anchor == "home-top" || restorableAnchors.contains(position.anchor) else {
                        if loadedFeed != nil { model.forgetPosition(.home) }
                        return
                    }
                    Task { @MainActor in
                        await Task.yield()
                        guard !Task.isCancelled else { return }
                        proxy.scrollTo(position.anchor, anchor: .center)
                        guard let focus = position.focus, restorableAnchors.contains(focus) else { return }
                        await FocusRestore.settle(focus, in: $focusedCard) {
                            proxy.scrollTo(position.anchor, anchor: .center)
                        }
                    }
                }
            }
        }
        .task(id: loadKey) {
            await reload()
            guard !Task.isCancelled else { return }
            scrollRestoreToken += 1
        }
        .onChange(of: focusedCard) { _, newValue in
            handleCardFocus(newValue)
        }
        .onDisappear {
            focusTask?.cancel()
            focusTask = nil
        }
    }

    private var loadedFeed: Feed? {
        if case let .loaded(feed) = feedState { return feed }
        return nil
    }

    private func heroTitle(_ feed: Feed) -> Title? {
        if let manualHeroTitle { return manualHeroTitle }
        return spotlight(from: feed)
    }

    private func spotlight(from feed: Feed) -> Title? {
        if let featured = feed.featured { return featured }
        if let first = feed.continuing.first { return first }
        if let first = feed.nextUp.first { return first }
        return feed.recent.first { $0.available }
    }

    private func feedIsEmpty(_ feed: Feed) -> Bool {
        spotlight(from: feed) == nil
            && feed.continuing.isEmpty && feed.nextUp.isEmpty && feed.ready.isEmpty
            && feed.recommended.isEmpty && feed.family.isEmpty && feed.recent.isEmpty
            && resolvedWatchLater(feed).isEmpty && recordings.isEmpty
    }

    private func resolvedWatchLater(_ feed: Feed) -> [Title] {
        if let watchLater = feed.watchLater { return watchLater }
        return watchLaterFallback ?? []
    }

    private func failureHome(message: String, metrics: LanternMetrics) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            InlineFailure(message: message) {
                Task { await reload() }
            }
            HStack(spacing: 12) {
                Button("Browse Library") { model.selectTab(.library) }
                    .buttonStyle(LanternButtonStyle(kind: .primary))
                Button("Live TV") { model.selectTab(.channels) }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
            }
            recordingsFailureView
            if !recordings.isEmpty {
                HomeRail(title: "Recordings to finish", onSeeAll: { model.go(.recordings) }) {
                    ForEach(recordings) { recording in
                        let anchor = "home-recording-\(recording.id)"
                        RecordingContinueCard(recording: recording, width: metrics.continueWidth) {
                            model.rememberPosition(.home, anchor: anchor, focus: anchor)
                            model.go(.recording(recordingId: recording.id))
                        }
                        .homeCardFocus($focusedCard, equals: anchor)
                        .id(anchor)
                    }
                }
            }
        }
        .padding(.horizontal, metrics.gutter)
    }

    private func loadingHome(metrics: LanternMetrics) -> some View {
        VStack(alignment: .leading, spacing: metrics.railGap) {
            SkeletonTile(width: nil, aspectRatio: 16 / 9, cornerRadius: 0, fillsAvailable: true)
                .frame(height: metrics.heroHeight)
            VStack(alignment: .leading, spacing: 12) {
                SkeletonTile(width: 190, aspectRatio: 6, cornerRadius: 6)
                HStack(spacing: metrics.cardGap) {
                    ForEach(0 ..< 4, id: \.self) { _ in
                        SkeletonTile(width: metrics.posterWidth, aspectRatio: 2 / 3)
                    }
                }
            }
            .padding(.horizontal, metrics.gutter)
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func recordingsFailureView() -> some View {
        if let recordingsError, recordings.isEmpty {
            InlineFailure(message: recordingsError) {
                Task {
                    let ticket = model.ticket
                    await loadRecordings(ticket: ticket)
                }
            }
        }
    }

    @ViewBuilder
    private func rails(feed: Feed, metrics: LanternMetrics) -> some View {
        if !feed.continuing.isEmpty {
            HomeRail(title: "Continue watching") {
                ForEach(feed.continuing) { title in
                    let anchor = focusKey("continue", title.id)
                    ContinueCard(titleId: title.id, title: title.name, caption: continueCaption(title),
                                 poster: title.backdrop.isEmpty ? nil : title.backdrop,
                                 kind: title.kind, year: title.year, width: metrics.continueWidth,
                                 progress: title.progress > 0 ? title.progress : nil,
                                 onOpen: { openTitle(title, anchor: anchor) },
                                 onPlay: { playTitle(title, anchor: anchor) })
                        .homeCardFocus($focusedCard, equals: anchor)
                        .id(anchor)
                }
            }
        }
        if !feed.nextUp.isEmpty {
            HomeRail(title: "Next episodes") {
                ForEach(feed.nextUp) { title in
                    let episode = nextEpisode(for: title)
                    let anchor = focusKey("next", title.id)
                    PosterCard(titleId: title.id, title: title.name,
                               caption: episode?.label ?? "Next episode",
                               poster: title.poster, kind: title.kind, year: title.year,
                               width: metrics.posterWidth)
                    {
                        model.rememberPosition(.home, anchor: anchor, focus: anchor)
                        if let episode {
                            model.go(.episode(titleId: title.id, episodeId: episode.id))
                        } else {
                            model.go(.title(titleId: title.id))
                        }
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        }
        if recordingsLoaded && !recordings.isEmpty {
            HomeRail(title: "Recordings to finish", onSeeAll: { model.go(.recordings) }) {
                ForEach(recordings) { recording in
                    let anchor = "home-recording-\(recording.id)"
                    RecordingContinueCard(recording: recording, width: metrics.continueWidth) {
                        model.rememberPosition(.home, anchor: anchor, focus: anchor)
                        model.go(.recording(recordingId: recording.id))
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        } else {
            recordingsFailureView
        }
        let watchLater = resolvedWatchLater(feed)
        if feed.watchLater == nil, let watchLaterError {
            InlineFailure(message: watchLaterError) {
                Task { await reload() }
            }
            .padding(.horizontal, metrics.gutter)
        } else if !watchLater.isEmpty {
            HomeRail(title: "Watch later", onSeeAll: { model.selectTab(.saved) }) {
                ForEach(watchLater) { title in
                    let anchor = focusKey("saved", title.id)
                    PosterCard(titleId: title.id, title: title.name, caption: cardCaption(title),
                               poster: title.poster, kind: title.kind, year: title.year,
                               width: metrics.posterWidth)
                    {
                        openTitle(title, anchor: anchor)
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        }
        if !feed.recommended.isEmpty {
            let name = model.profile?.name ?? "you"
            HomeRail(title: "Picked for \(name)") {
                ForEach(feed.recommended) { title in
                    let anchor = focusKey("picked", title.id)
                    PosterCard(titleId: title.id, title: title.name,
                               caption: title.reason ?? cardCaption(title),
                               poster: title.poster, kind: title.kind, year: title.year,
                               width: metrics.posterWidth)
                    {
                        openTitle(title, anchor: anchor)
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        }
        if !feed.family.isEmpty {
            HomeRail(title: "For the family") {
                ForEach(feed.family) { title in
                    let anchor = focusKey("family", title.id)
                    PosterCard(titleId: title.id, title: title.name, caption: cardCaption(title),
                               poster: title.poster, kind: title.kind, year: title.year,
                               width: metrics.posterWidth)
                    {
                        openTitle(title, anchor: anchor)
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        }
        if !feed.recent.isEmpty {
            HomeRail(title: "Newest available", onSeeAll: {
                var criteria = model.catalogueCriteria
                criteria.sort = .newest
                model.catalogueCriteria = criteria
                model.selectTab(.library)
            }) {
                ForEach(feed.recent) { title in
                    let anchor = focusKey("recent", title.id)
                    PosterCard(titleId: title.id, title: title.name, caption: cardCaption(title),
                               poster: title.poster, kind: title.kind, year: title.year,
                               width: metrics.posterWidth)
                    {
                        openTitle(title, anchor: anchor)
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        }
        let ready = readyTitles(feed)
        if !ready.isEmpty {
            HomeRail(title: "Ready to watch") {
                ForEach(ready) { title in
                    let anchor = focusKey("ready", title.id)
                    PosterCard(titleId: title.id, title: title.name, caption: cardCaption(title),
                               poster: title.poster, kind: title.kind, year: title.year,
                               width: metrics.posterWidth)
                    {
                        openTitle(title, anchor: anchor)
                    }
                    .homeCardFocus($focusedCard, equals: anchor)
                    .id(anchor)
                }
            }
        }
    }

    private func readyTitles(_ feed: Feed) -> [Title] {
        var seen = Set<String>()
        for title in feed.continuing + feed.nextUp + resolvedWatchLater(feed) + feed.recommended + feed.family + feed.recent {
            seen.insert(title.id)
        }
        return feed.ready.filter { !seen.contains($0.id) }
    }

    private func nextEpisode(for title: Title) -> Episode? {
        guard let id = title.playEpisodeId else { return nil }
        return title.episodes.first { $0.id == id }
    }

    private func continueCaption(_ title: Title) -> String? {
        if let episode = nextEpisode(for: title) {
            var parts = [episode.label]
            if episode.duration > 0, episode.position > 0 {
                parts.append("\(Clock.label(max(0, episode.duration - episode.position))) left")
            }
            return parts.joined(separator: " · ")
        }
        if title.duration > 0, title.position > 0 {
            return "\(Clock.label(max(0, title.duration - title.position))) left"
        }
        return nil
    }

    private func cardCaption(_ title: Title) -> String {
        var parts: [String] = []
        if title.year > 0 { parts.append(String(title.year)) }
        if !title.available {
            parts.append(title.requested ? "Requested" : "Unavailable")
        } else if !title.isSeries && !title.isPlayable {
            parts.append("Unavailable")
        }
        return parts.joined(separator: " · ")
    }

    private func primaryLabel(_ title: Title) -> String {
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

    private func primaryShowsPlay(_ title: Title) -> Bool {
        let label = primaryLabel(title)
        return label == "Play" || label == "Resume" || label == "Replay" || label == "Next"
    }

    private func primaryAction(_ title: Title) {
        let label = primaryLabel(title)
        if label == "Details" || label == "Choose" || label == "Resume" || label == "Play" || label == "Replay" || label == "Next" {
            if label == "Details" || label == "Choose" {
                model.go(.title(titleId: title.id))
            } else {
                playTitle(title)
            }
        }
    }

    private func openTitle(_ title: Title, anchor: String) {
        model.rememberPosition(.home, anchor: anchor, focus: anchor)
        model.go(.title(titleId: title.id))
    }

    private func playTitle(_ title: Title, anchor: String? = nil) {
        model.rememberPosition(.home, anchor: anchor ?? "home-top", focus: anchor)
        let ticket = model.ticket
        let titleId = title.id
        mutationMessage = nil
        Task {
            let outcome = await PlaybackSelection.launch(titleId: titleId, episodeId: nil, model: model, ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            switch outcome {
            case .started, .cancelled:
                break
            case .chooseEpisode:
                model.go(.title(titleId: titleId))
            case let .needsVersionChoice(id, episodeId):
                model.go(.versions(titleId: id, episodeId: episodeId))
            case let .failed(message):
                mutationMessage = message
            }
        }
    }

    private func isSaved(_ title: Title) -> Bool {
        savedOverrides[title.id] ?? title.inList
    }

    private func toggleSaved(_ title: Title) {
        let intended = !isSaved(title)
        let key = "save-\(title.id)"
        guard !pendingSaves.contains(title.id), model.beginTitleMutation(key) else { return }
        pendingSaves.insert(title.id)
        mutationMessage = nil
        let ticket = model.ticket
        Task {
            defer {
                pendingSaves.remove(title.id)
                model.endTitleMutation(key)
            }
            do {
                let reply = try await model.call("titles/\(URIEncoding.component(title.id))/watch-later", method: "POST",
                                                 body: .object(JSONObject([("saved", .bool(intended))])), ticket: ticket)
                guard model.isCurrent(ticket) else { return }
                guard reply.objectValue?.bool("saved") == intended else {
                    throw LanternError.refused("Lantern did not confirm this Watch later change.")
                }
                savedOverrides[title.id] = intended
                model.contentChanged()
            } catch {
                guard model.isCurrent(ticket) else { return }
                savedOverrides.removeValue(forKey: title.id)
                mutationMessage = LanternError.text(error)
                await reload()
            }
        }
    }

    private func focusKey(_ rail: String, _ id: String) -> String {
        "\(rail)-\(id)"
    }

    private var focusTitles: [String: Title] {
        guard let feed = loadedFeed else { return [:] }
        var map: [String: Title] = [:]
        for title in feed.continuing { map[focusKey("continue", title.id)] = title }
        for title in feed.nextUp { map[focusKey("next", title.id)] = title }
        for title in resolvedWatchLater(feed) { map[focusKey("saved", title.id)] = title }
        for title in feed.recommended { map[focusKey("picked", title.id)] = title }
        for title in feed.family { map[focusKey("family", title.id)] = title }
        for title in feed.recent { map[focusKey("recent", title.id)] = title }
        for title in readyTitles(feed) { map[focusKey("ready", title.id)] = title }
        return map
    }

    private var restorableAnchors: Set<String> {
        var anchors = Set(focusTitles.keys)
        for recording in recordings { anchors.insert("home-recording-\(recording.id)") }
        return anchors
    }

    private func handleCardFocus(_ newValue: String?) {
        focusTask?.cancel()
        #if os(tvOS)
        guard let newValue, let title = focusTitles[newValue] else { return }
        focusTask = Task {
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, focusedCard == newValue else { return }
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.25)) {
                manualHeroTitle = title
            }
        }
        #else
        _ = newValue
        #endif
    }

    private func reload() async {
        manualHeroTitle = nil
        let ticket = model.ticket
        async let feedLoad: Void = loadFeed(ticket: ticket)
        async let recordingsLoad: Void = loadRecordings(ticket: ticket)
        _ = await (feedLoad, recordingsLoad)
    }

    private func loadFeed(ticket: Ticket) async {
        if loadedFeed == nil, case .failed = feedState {
            feedState = .loading
        }
        do {
            let feed = try Feed.read(try await model.call("feed", ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            var fallback: [Title]?
            var fallbackError: String?
            if feed.watchLater == nil {
                do {
                    fallback = try Title.readList(try await model.call("list", ticket: ticket))
                } catch {
                    guard model.isCurrent(ticket) else { return }
                    fallbackError = LanternError.text(error)
                }
            }
            guard model.isCurrent(ticket) else { return }
            watchLaterFallback = fallback
            watchLaterError = fallbackError
            feedState = .loaded(feed)
        } catch {
            guard model.isCurrent(ticket) else { return }
            feedState = .failed(LanternError.text(error))
        }
    }

    private func loadRecordings(ticket: Ticket) async {
        guard model.bootstrap?.recordingsConfigured == true else {
            guard model.isCurrent(ticket) else { return }
            recordings = []
            recordingsLoaded = true
            recordingsError = nil
            return
        }
        var collected: [Recording] = []
        var seenTitles = Set<String>()
        var seenCursors = Set<String>()
        var cursor: String?
        var requests = 0
        do {
            while requests < 3 {
                requests += 1
                var path = "recordings?continue=true&limit=12"
                if let cursor { path += "&cursor=\(URIEncoding.component(cursor))" }
                let page = try Recordings.read(try await model.call(path, ticket: ticket))
                guard model.isCurrent(ticket) else { return }
                for item in page.items where item.available && !item.restricted && !item.completed {
                    if seenTitles.insert(item.id).inserted { collected.append(item) }
                }
                guard page.more, let next = page.nextCursor, !next.isEmpty,
                      !seenCursors.contains(next), requests < 3, collected.count < 12 else { break }
                seenCursors.insert(next)
                cursor = next
            }
            guard model.isCurrent(ticket) else { return }
            recordings = collected
            recordingsLoaded = true
            recordingsError = nil
        } catch {
            guard model.isCurrent(ticket) else { return }
            recordingsLoaded = true
            if recordings.isEmpty { recordingsError = LanternError.text(error) }
        }
    }
}

struct SpotlightHero: View {
    @Environment(\.displayScale) private var displayScale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let title: Title
    let isSaved: Bool
    let primaryLabel: String
    let primaryShowsPlay: Bool
    let metrics: LanternMetrics
    let onPrimary: () -> Void
    let onDetails: () -> Void
    let onToggleSaved: () -> Void

    private var wide: Bool {
        metrics.isTV || metrics.isRegular
    }

    private var artRaw: String? {
        if !title.backdrop.isEmpty { return title.backdrop }
        if !title.poster.isEmpty { return title.poster }
        return nil
    }

    private var artRole: ArtworkRole {
        if !title.backdrop.isEmpty { return .backdrop }
        return .poster
    }

    private var metadata: String {
        var parts: [String] = []
        if title.year > 0 { parts.append(String(title.year)) }
        if let rating = title.ageRating { parts.append("Age \(rating)+") }
        if title.isSeries {
            if let episode = nextEpisode {
                parts.append(episode.label)
                if let runtime = formattedRuntime(episode.duration) { parts.append(runtime) }
            }
        } else if let runtime = formattedRuntime(title.duration) {
            parts.append(runtime)
        }
        if let resolution = title.resolution, !resolution.isEmpty { parts.append(resolution) }
        return parts.joined(separator: " · ")
    }

    private var nextEpisode: Episode? {
        guard let id = title.playEpisodeId else { return nil }
        return title.episodes.first { $0.id == id }
    }

    private func formattedRuntime(_ seconds: Double) -> String? {
        guard seconds.isFinite, seconds > 0 else { return nil }
        return Clock.label(seconds)
    }

    private var availabilityLabel: String {
        if title.available { return "Available" }
        if title.requested { return "Requested" }
        return "Unavailable"
    }

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let g = metrics.gutter
            ZStack(alignment: wide ? .leading : .bottomLeading) {
                if wide {
                    wideBackdrop(size: size)
                } else {
                    compactBackdrop(size: size)
                }
                copy
                    .padding(.horizontal, g)
                    .padding(.bottom, wide ? 32 : 20)
                    .padding(.top, wide ? 24 : 72)
                    .frame(maxWidth: wide ? size.width * 0.46 : .infinity, alignment: .leading)
            }
            .frame(width: size.width, height: max(metrics.heroHeight, 320))
            .clipped()
        }
        .frame(height: max(metrics.heroHeight, 320))
    }

    @ViewBuilder
    private func wideBackdrop(size: CGSize) -> some View {
        ZStack {
            PosterFallbackView(titleId: title.id, title: title.name, kind: title.kind, year: title.year, cornerRadius: 0)
                .frame(width: size.width, height: size.height)
            if let artRaw {
                HStack(spacing: 0) {
                    Spacer(minLength: 0)
                    let artWidth = size.width * 0.68
                    let ratio = artRole == .backdrop ? max(0.2, artWidth / size.height) : 2 / 3
                    PosterArtView(raw: artRaw, role: artRole,
                                  widthPixels: max(1, Int((artWidth * displayScale).rounded(.up))),
                                  titleId: title.id, title: title.name, kind: title.kind, year: title.year,
                                  cornerRadius: 0, aspectRatio: ratio)
                        .frame(width: artWidth, height: size.height)
                        .clipped()
                }
            }
            HeroScrim()
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func compactBackdrop(size: CGSize) -> some View {
        ZStack {
            PosterFallbackView(titleId: title.id, title: title.name, kind: title.kind, year: title.year, cornerRadius: 0)
                .frame(width: size.width, height: size.height)
            if let artRaw {
                let ratio = artRole == .backdrop ? max(0.2, size.width / max(1, size.height)) : 2 / 3
                PosterArtView(raw: artRaw, role: artRole,
                              widthPixels: max(1, Int((size.width * displayScale).rounded(.up))),
                              titleId: title.id, title: title.name, kind: title.kind, year: title.year,
                              cornerRadius: 0, aspectRatio: ratio)
                    .frame(width: size.width, height: size.height)
                    .clipped()
            }
            LinearGradient(colors: [LanternTheme.canvas.opacity(0.92), LanternTheme.canvas.opacity(0.15), LanternTheme.canvas.opacity(0)],
                           startPoint: .top, endPoint: .bottom)
                .frame(height: size.height * 0.32)
                .frame(maxHeight: .infinity, alignment: .top)
            LinearGradient(stops: [
                .init(color: LanternTheme.canvas.opacity(0), location: 0),
                .init(color: LanternTheme.canvas.opacity(0.42), location: 0.38),
                .init(color: LanternTheme.canvas.opacity(0.86), location: 0.66),
                .init(color: LanternTheme.canvas, location: 1),
            ], startPoint: .top, endPoint: .bottom)
        }
        .accessibilityHidden(true)
    }

    private var copy: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle()
                    .fill(title.available ? LanternTheme.success : LanternTheme.muted)
                    .frame(width: 7, height: 7)
                Text(availabilityLabel)
                    .font(LanternType.metadata)
                    .foregroundStyle(title.available ? LanternTheme.success : LanternTheme.muted)
            }
            Text(title.name)
                .font(LanternType.spotlight)
                .tracking(LanternType.tracking(.spotlight))
                .foregroundStyle(LanternTheme.primary)
                .lineLimit(3)
                .minimumScaleFactor(0.75)
                .accessibilityAddTraits(.isHeader)
            if !metadata.isEmpty {
                Text(metadata)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.secondary)
                    .lineLimit(2)
            }
            if !title.overview.isEmpty {
                Text(title.overview)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
                    .lineLimit(2)
            }
            HStack(spacing: 10) {
                Button(primaryLabel, action: onPrimary)
                    .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: primaryShowsPlay))
                    .accessibilityIdentifier(primaryShowsPlay ? "play" : "details")
                if primaryLabel != "Details" && primaryLabel != "Choose" {
                    Button("Details", action: onDetails)
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                }
                IconAction(systemName: isSaved ? "bookmark.fill" : "bookmark",
                           label: isSaved ? "Remove from Watch later" : "Save to Watch later",
                           active: isSaved, identifier: "save-title", action: onToggleSaved)
            }
            .padding(.top, 4)
        }
    }
}

struct HomeRail<Content: View>: View {
    let title: String
    var onSeeAll: (() -> Void)? = nil
    var seeAllLabel = "See all"
    @ViewBuilder var content: () -> Content

    var body: some View {
        let idiom = LanternMetrics.currentIdiom
        let gutter: CGFloat = idiom == .tv ? 96 : (idiom == .pad ? 24 : 16)
        let gap: CGFloat = idiom == .tv ? 28 : (idiom == .pad ? 16 : 12)
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if let onSeeAll {
                    Button(seeAllLabel, action: onSeeAll)
                        .buttonStyle(.plain)
                        .font(LanternType.action)
                        .foregroundStyle(LanternTheme.amber)
                }
            }
            .padding(.horizontal, gutter)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: gap) {
                    content()
                }
                .padding(.horizontal, gutter)
                .padding(.vertical, 2)
            }
            .scrollClipDisabled()
        }
    }
}

struct RecordingContinueCard: View {
    let recording: Recording
    let width: CGFloat
    let onOpen: () -> Void

    private var height: CGFloat { width * 9 / 16 }

    private var progress: Double? {
        guard recording.duration > 0, recording.position > 0 else { return nil }
        let value = recording.position / recording.duration
        return value.isFinite ? min(1, max(0, value)) : nil
    }

    private var caption: String {
        if recording.restricted { return "Restricted recording" }
        var parts: [String] = []
        if !recording.channelName.isEmpty { parts.append(recording.channelName) }
        parts.append(Date(timeIntervalSince1970: recording.startsAt / 1000).formatted(date: .abbreviated, time: .shortened))
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .bottomLeading) {
                    PosterFallbackView(titleId: recording.id,
                                       title: recording.restricted ? "Recording" : recording.title,
                                       kind: nil, year: nil, cornerRadius: 10)
                        .frame(width: width, height: height)
                    if let progress {
                        VStack {
                            Spacer()
                            ProgressLine(progress: progress, label: "Recording progress")
                        }
                    }
                }
                .frame(width: width, height: height)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                VStack(alignment: .leading, spacing: 3) {
                    Text(recording.restricted ? "Restricted recording" : recording.title)
                        .font(LanternType.card)
                        .foregroundStyle(LanternTheme.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(caption)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                        .lineLimit(2)
                }
                .frame(width: width, alignment: .leading)
            }
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([recording.restricted ? "Restricted recording" : recording.title, caption,
                             progress.map { "\(Int(($0 * 100).rounded()))% watched" }].compactMap { $0 }.joined(separator: ". "))
    }
}
