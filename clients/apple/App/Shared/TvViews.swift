import LanternCore
import SwiftUI

private func programmeTimeText(_ text: String) -> String {
    guard let date = ISO8601.parse(text) else { return "" }
    return date.formatted(date: .omitted, time: .shortened)
}

private func programmeTimeRange(_ start: String, _ end: String?) -> String {
    let from = programmeTimeText(start)
    let to = end.map(programmeTimeText) ?? ""
    if from.isEmpty { return to }
    if to.isEmpty { return from }
    return "\(from)–\(to)"
}

private func earliestBoundaryDelay(channels: [TvChannel], receivedAt: Double) -> Double? {
    var delay: Double?
    for channel in channels {
        guard let clock = GuideClock(serverTime: channel.serverTime, receivedAt: receivedAt),
              let serverNow = clock.serverNow(at: receivedAt) else { continue }
        var candidates: [Double] = []
        for programme in ([channel.now, channel.next].compactMap { $0 } + channel.programmes) {
            if let interval = clock.interval(for: programme) {
                candidates.append(interval.start)
                candidates.append(interval.end)
            }
        }
        if let change = channel.accessChangeAt, let at = GuideClock.parseTimestamp(change) {
            candidates.append(at)
        }
        for candidate in candidates {
            let delta = candidate - serverNow
            if delta > 0.5 {
                delay = min(delay ?? delta, delta)
            }
        }
    }
    return delay
}

struct ChannelsView: View {
    typealias Segment = LiveSegment

    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.scenePhase) private var scenePhase
    @State private var queryText = ""
    @State private var guideState: Load<TvGuide> = .loading
    @State private var guide: TvGuide?
    @State private var refreshError: String?
    @State private var requestLimit = 100
    @State private var receivedAt = ProcessInfo.processInfo.systemUptime
    @State private var elapsed = ProcessInfo.processInfo.systemUptime
    @State private var searchTask: Task<Void, Never>?
    @State private var boundaryTask: Task<Void, Never>?
    @State private var activeLoadID = UUID()
    @State private var restoreChannel: String?
    @State private var channelRestoreToken = 0
    @FocusState private var focusedChannel: String?

    private var segment: LiveSegment {
        model.liveSegment
    }

    private var filters: GuideFilters {
        model.guideFilters
    }

    private var filterKey: String {
        "\(model.generation)-\(model.visitID)-\(model.contentRevision)-\(filters.query)-\(filters.group)-\(filters.favoritesOnly)"
    }

    private func channelAnchor(_ id: String) -> String {
        "channel-\(id)"
    }

    private func applyFilters(_ next: GuideFilters, ticket: Ticket? = nil) {
        guard model.isCurrent(ticket ?? model.ticket) else { return }
        model.setGuideFilters(next)
    }

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            VStack(spacing: 0) {
                segmentBar(metrics: metrics)
                if segment == .recordings {
                    RecordingsView(embedded: true)
                } else {
                    guideBody(metrics: metrics)
                }
            }
            .background(LanternTheme.canvas)
        }
        .task(id: filterKey) {
            guide = nil
            restoreChannel = channelRestoreToken == 0 ? model.position(.channels)?.anchor : nil
            await loadGuide(initial: true)
            guard !Task.isCancelled else { return }
            channelRestoreToken += 1
        }
        .onAppear {
            queryText = model.guideFilters.query
        }
        .task(id: "guide-ticker-\(model.visitID)") {
            while !Task.isCancelled {
                elapsed = ProcessInfo.processInfo.systemUptime
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .task(id: "guide-refresh-\(model.visitID)") {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                guard !Task.isCancelled else { return }
                await loadGuide(initial: false)
            }
        }
        .onChange(of: queryText) { _, value in
            scheduleSearch(value)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await loadGuide(initial: false) } }
        }
        .onDisappear {
            searchTask?.cancel()
            boundaryTask?.cancel()
        }
    }

    private func segmentBar(metrics: LanternMetrics) -> some View {
        HStack(spacing: 8) {
            ForEach(Segment.allCases) { item in
                FilterPill(title: item.rawValue, selected: segment == item,
                           identifier: item == .channels ? "live-channels" : "live-recordings") {
                    model.setLiveSegment(item)
                }
            }
            Spacer(minLength: 0)
            if segment == .channels {
                Button("Refresh") {
                    Task { await loadGuide(initial: false) }
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .accessibilityIdentifier("refresh-guide")
            }
        }
        .padding(.horizontal, metrics.gutter)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .overlay(alignment: .bottom) {
            Rectangle().fill(LanternTheme.hairline).frame(height: 1)
        }
    }

    private func guideBody(metrics: LanternMetrics) -> some View {
        ScrollViewReader { proxy in
            guideScroll(metrics: metrics)
                .onChange(of: channelRestoreToken) { _, _ in
                    guard let anchor = restoreChannel else { return }
                    restoreChannel = nil
                    guard let channels = guide?.channels else { return }
                    guard channels.contains(where: { channelAnchor($0.id) == anchor }) else {
                        model.forgetPosition(.channels)
                        return
                    }
                    let focus = model.position(.channels)?.focus
                    Task { @MainActor in
                        await Task.yield()
                        guard !Task.isCancelled else { return }
                        proxy.scrollTo(anchor, anchor: .center)
                        guard let focus, focus == anchor else { return }
                        await FocusRestore.settle(focus, in: $focusedChannel) {
                            proxy.scrollTo(anchor, anchor: .center)
                        }
                    }
                }
        }
    }

    private func guideScroll(metrics: LanternMetrics) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Live TV")
                            .font(LanternType.page)
                            .tracking(LanternType.tracking(.page))
                            .foregroundStyle(LanternTheme.primary)
                            .accessibilityAddTraits(.isHeader)
                        if let guide {
                            Text("\(guide.total) \(guide.total == 1 ? "channel" : "channels")")
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.muted)
                        }
                    }
                    Spacer(minLength: 0)
                }
                searchField
                chips
                if let refreshError {
                    Text(refreshError)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.danger)
                }
                guideContent(metrics: metrics)
            }
            .padding(.horizontal, metrics.gutter)
            .padding(.top, 12)
            .padding(.bottom, metrics.sectionGap)
        }
        #if os(iOS)
        .refreshable { await loadGuide(initial: false) }
        #endif
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(LanternTheme.muted)
            TextField("Search channels or programmes", text: $queryText)
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.primary)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .textFieldStyle(.plain)
                .onSubmit {
                    searchTask?.cancel()
                    applyFilters(filters.with(query: queryText))
                }
                .accessibilityLabel("Search channels")
                .accessibilityIdentifier("guide-search")
            if !queryText.isEmpty {
                Button {
                    searchTask?.cancel()
                    queryText = ""
                    applyFilters(filters.with(query: ""))
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(LanternTheme.muted)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear channel search")
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 48)
        .background(LanternTheme.elevated)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.outline, lineWidth: 1))
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                FilterPill(title: "All", selected: filters.group.isEmpty && !filters.favoritesOnly) {
                    applyFilters(GuideFilters(query: filters.query))
                }
                FilterPill(title: "Favorites", selected: filters.favoritesOnly) {
                    applyFilters(filters.with(favoritesOnly: !filters.favoritesOnly))
                }
                ForEach(guide?.groups ?? [], id: \.self) { item in
                    FilterPill(title: item, selected: filters.group == item) {
                        applyFilters(filters.with(group: filters.group == item ? "" : item))
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func guideContent(metrics: LanternMetrics) -> some View {
        if let guide {
            if guide.source == "demo" {
                sourceNote("Demo channels repeat official trailers. The schedule is a demonstration, not a live broadcast.")
            }
            if let warning = guide.warning, !warning.isEmpty {
                sourceNote(warning)
            }
            if guide.source == "not-configured" {
                EmptyState(systemImage: "tv",
                           title: "Connect your television",
                           message: "An administrator can connect an M3U playlist and XMLTV programme guide in the server configuration.")
            } else if guide.channels.isEmpty {
                EmptyState(systemImage: "magnifyingglass",
                           title: "No channels match",
                           message: "Try another search, group or favourites filter. Unclassified channels stay hidden from restricted profiles.")
            } else {
                let wide = metrics.isTV || metrics.isRegular
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(guide.channels) { channel in
                        let anchor = channelAnchor(channel.id)
                        ChannelTile(channel: channel, receivedAt: receivedAt, elapsed: elapsed, wide: wide) {
                            model.rememberPosition(.channels, anchor: anchor, focus: anchor)
                            model.go(.channel(channelId: channel.id, notice: nil))
                        }
                        .restorableFocus($focusedChannel, equals: anchor)
                        .accessibilityIdentifier(anchor)
                        .id(anchor)
                    }
                }
                if guide.more {
                    Text(requestLimit >= 500
                         ? "Showing the first 500 channels. Search or choose a group to narrow the list."
                         : "More channels are available. Search or choose a group to see them all.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.secondary)
                }
            }
        } else if case let .failed(message) = guideState {
            FailureView(message: message) {
                Task { await loadGuide(initial: true) }
            }
        } else {
            LoadingView(what: "channels")
        }
    }

    private func sourceNote(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "info.circle")
                .foregroundStyle(LanternTheme.amber)
            Text(text)
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.secondary)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(LanternTheme.panel)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
    }

    private func scheduleSearch(_ value: String) {
        searchTask?.cancel()
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == filters.query { return }
        let ticket = model.ticket
        searchTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, model.isCurrent(ticket) else { return }
            applyFilters(model.guideFilters.with(query: trimmed), ticket: ticket)
        }
    }

    private func loadGuide(initial: Bool) async {
        let token = UUID()
        activeLoadID = token
        let ticket = model.ticket
        if initial, guide == nil {
            guideState = .loading
        }
        var limit = 100
        do {
            while true {
                let path = guidePath(limit: limit)
                let raw = try await model.call(path, ticket: ticket)
                guard activeLoadID == token, !Task.isCancelled, model.isCurrent(ticket) else { return }
                let page = try TvGuide.read(raw)
                if page.more, limit < 500 {
                    limit = min(500, limit + 100)
                    continue
                }
                receivedAt = ProcessInfo.processInfo.systemUptime
                elapsed = receivedAt
                guide = page
                requestLimit = limit
                guideState = .loaded(page)
                refreshError = nil
                scheduleBoundaryRefresh()
                return
            }
        } catch {
            guard activeLoadID == token, !Task.isCancelled, model.isCurrent(ticket) else { return }
            let message = LanternError.text(error)
            if guide == nil {
                guideState = .failed(message)
            } else {
                refreshError = message
            }
        }
    }

    private func guidePath(limit: Int) -> String {
        var parts = ["limit=\(limit)"]
        if !filters.query.isEmpty { parts.append("q=\(URIEncoding.component(filters.query))") }
        if !filters.group.isEmpty { parts.append("group=\(URIEncoding.component(filters.group))") }
        if filters.favoritesOnly { parts.append("favorite=true") }
        return "tv?" + parts.joined(separator: "&")
    }

    private func scheduleBoundaryRefresh() {
        boundaryTask?.cancel()
        guard let guide, let delay = earliestBoundaryDelay(channels: guide.channels, receivedAt: receivedAt) else { return }
        let token = activeLoadID
        boundaryTask = Task {
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, activeLoadID == token else { return }
            await loadGuide(initial: false)
        }
    }
}

struct ChannelTile: View {
    let channel: TvChannel
    let receivedAt: Double
    let elapsed: Double
    let wide: Bool
    let action: () -> Void

    private var availabilityNote: String? {
        if !channel.available { return "Source unavailable" }
        if !channel.playbackAllowed { return "Unavailable for this profile" }
        return nil
    }

    private var accessibilityText: String {
        var parts: [String] = []
        if channel.number > 0 { parts.append("Channel \(channel.number)") }
        parts.append(channel.name)
        if !channel.group.isEmpty { parts.append(channel.group) }
        if let now = channel.now {
            parts.append("Now: \(now.restricted ? "Restricted for this profile" : now.title)")
        } else {
            parts.append("Programme information unavailable")
        }
        if let next = channel.next {
            parts.append("Next: \(next.restricted ? "Restricted for this profile" : next.title)")
        }
        if let availabilityNote { parts.append(availabilityNote) }
        return parts.joined(separator: ". ")
    }

    var body: some View {
        Button(action: action) {
            Group {
                if wide {
                    HStack(alignment: .center, spacing: 24) {
                        channelBlock
                            .frame(width: 260, alignment: .leading)
                        GuideTimeline(channel: channel, receivedAt: receivedAt, elapsed: elapsed, wide: true)
                        Spacer(minLength: 0)
                        availabilityBadge
                    }
                } else {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 12) {
                            channelBlock
                            Spacer(minLength: 0)
                            availabilityBadge
                        }
                        GuideTimeline(channel: channel, receivedAt: receivedAt, elapsed: elapsed, wide: false)
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.panel)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(.isButton)
    }

    private var channelBlock: some View {
        HStack(alignment: .top, spacing: 10) {
            if channel.number > 0 {
                Text(String(channel.number))
                    .font(LanternType.monospacedDigits(14, weight: .semibold))
                    .foregroundStyle(LanternTheme.amber)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(LanternTheme.amberTint))
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(channel.name)
                    .font(LanternType.card)
                    .foregroundStyle(LanternTheme.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text(channel.group.isEmpty ? (channel.sample ? "Demo" : "Channel") : "\(channel.group)\(channel.sample ? " · Demo" : "")")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
                    .lineLimit(1)
            }
        }
    }

    @ViewBuilder
    private var availabilityBadge: some View {
        if let availabilityNote {
            Text(availabilityNote)
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.muted)
                .multilineTextAlignment(.trailing)
        }
    }
}

struct GuideTimeline: View {
    let channel: TvChannel
    let receivedAt: Double
    let elapsed: Double
    var wide = false

    private var clock: GuideClock? {
        GuideClock(serverTime: channel.serverTime, receivedAt: receivedAt)
    }

    var body: some View {
        if wide {
            HStack(alignment: .top, spacing: 24) {
                nowColumn
                    .frame(maxWidth: .infinity, alignment: .leading)
                nextColumn
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                nowColumn
                nextColumn
            }
        }
    }

    private var nowColumn: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text("Now")
                    .font(LanternType.eyebrow)
                    .tracking(LanternType.tracking(.eyebrow))
                    .foregroundStyle(LanternTheme.amber)
                if let now = channel.now {
                    let range = programmeTimeRange(now.start, now.end)
                    if !range.isEmpty, !now.restricted {
                        Text(range)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                }
            }
            if let now = channel.now {
                Text(now.restricted ? "Restricted for this profile" : now.title)
                    .font(LanternType.card)
                    .foregroundStyle(now.restricted ? LanternTheme.muted : LanternTheme.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .accessibilityIdentifier("programme-now")
                if let progress = clock?.progress(for: now, at: elapsed) {
                    ProgressLine(progress: progress, label: "\(channel.name) programme progress")
                }
            } else {
                Text("Programme information unavailable")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
        }
    }

    private var nextColumn: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("Next")
                .font(LanternType.eyebrow)
                .tracking(LanternType.tracking(.eyebrow))
                .foregroundStyle(LanternTheme.muted)
            if let next = channel.next {
                let time = programmeTimeText(next.start)
                Text(next.restricted ? "Restricted for this profile" : ([time, next.title].filter { !$0.isEmpty }.joined(separator: " · ")))
                    .font(LanternType.metadata)
                    .foregroundStyle(next.restricted ? LanternTheme.muted : LanternTheme.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            } else {
                Text("No later programme listed")
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
        }
    }
}

struct ChannelView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.scenePhase) private var scenePhase
    let channelId: String
    let notice: String?
    @State private var state: Load<TvChannel> = .loading
    @State private var channel: TvChannel?
    @State private var failure: String?
    @State private var catchupState: Load<CatchupPage>? = nil
    @State private var catchupUnavailable: String?
    @State private var programmes: [CatchupProgramme] = []
    @State private var nextCursor: String?
    @State private var catchupSeenCursors: Set<String> = []
    @State private var catchupLoading = false
    @State private var favoriteBusy = false
    @State private var actionMessage: String?
    @State private var receivedAt = ProcessInfo.processInfo.systemUptime
    @State private var elapsed = ProcessInfo.processInfo.systemUptime
    @State private var activeLoadID = UUID()
    @State private var boundaryTask: Task<Void, Never>?

    static func nowNext(_ channel: TvChannel) -> String {
        [
            channel.now.map { $0.restricted ? "Now: Restricted for this profile" : "Now: \($0.title)" },
            channel.next.map { $0.restricted ? "Next: Restricted for this profile" : "Next: \($0.title)" },
            channel.available ? nil : "Unavailable",
            channel.playbackAllowed ? nil : "Unavailable for this profile",
        ].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            Page(title: "Channel", notice: notice) {
                if let failure, channel == nil {
                    FailureView(message: failure) {
                        Task { await loadChannel(showLoading: true) }
                    }
                } else if let channel {
                    content(channel: channel, metrics: metrics)
                } else {
                    LoadingView(what: "the channel")
                }
            }
        }
        .task(id: "\(model.generation)-\(model.visitID)-\(model.contentRevision)") {
            await loadAll()
        }
        .task(id: "channel-ticker-\(model.visitID)") {
            while !Task.isCancelled {
                elapsed = ProcessInfo.processInfo.systemUptime
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await loadChannel(showLoading: false) } }
        }
        .onDisappear {
            boundaryTask?.cancel()
        }
    }

    @ViewBuilder
    private func content(channel: TvChannel, metrics: LanternMetrics) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(channel.number > 0 ? "\(channel.number) · \(channel.name)" : channel.name)
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    if !channel.group.isEmpty || channel.sample {
                        Text([channel.group.isEmpty ? nil : channel.group, channel.sample ? "Demo" : nil].compactMap { $0 }.joined(separator: " · "))
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                }
                Spacer(minLength: 0)
                Button {
                    Task { await toggleFavorite(channel) }
                } label: {
                    HStack(spacing: 6) {
                        if favoriteBusy {
                            ProgressView().tint(LanternTheme.amber)
                        } else {
                            Image(systemName: channel.favorite ? "star.fill" : "star")
                        }
                        Text(channel.favorite ? "Favorited" : "Favorite")
                    }
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .disabled(favoriteBusy)
                .accessibilityLabel(channel.favorite ? "Remove from favorites" : "Add to favorites")
                .accessibilityIdentifier("favorite-toggle")
            }
            if let actionMessage {
                Text(actionMessage)
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.danger)
            }
            VStack(alignment: .leading, spacing: 10) {
                GuideTimeline(channel: channel, receivedAt: receivedAt, elapsed: elapsed, wide: false)
                if channel.available, channel.playbackAllowed, channel.now?.restricted != true {
                    Button("Watch live") {
                        model.go(.preparing(.live(channel: channel)))
                    }
                    .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                    .accessibilityIdentifier("watch-live")
                    Text(LiveLease.pauseUnavailable)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                } else {
                    Text(!channel.available ? "This channel’s source is unavailable right now."
                                            : "This channel is not available for this profile right now.")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                        .accessibilityIdentifier("live-unavailable")
                }
                if !channel.available, !channel.playbackAllowed {
                    Text("This channel is not available for this profile right now.")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.panel)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            upcomingSection(channel: channel)
            catchupSection(channel: channel)
        }
    }

    @ViewBuilder
    private func upcomingSection(channel: TvChannel) -> some View {
        let upcoming = channel.programmes.sorted { ($0.start) < ($1.start) }
        if !upcoming.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text("Upcoming")
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                ForEach(Array(upcoming.enumerated()), id: \.offset) { _, programme in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(programmeTimeRange(programme.start, programme.end))
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.muted)
                            Text(programme.restricted ? "Restricted programme" : programme.title)
                                .font(LanternType.card)
                                .foregroundStyle(programme.restricted ? LanternTheme.muted : LanternTheme.primary)
                                .lineLimit(2)
                        }
                        if !programme.restricted, !programme.description.isEmpty {
                            Text(programme.description)
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.secondary)
                                .lineLimit(2)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(LanternTheme.panel)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                }
            }
        }
    }

    @ViewBuilder
    private func catchupSection(channel: TvChannel) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                Text("Past programmes")
                    .font(LanternType.rail)
                    .tracking(LanternType.tracking(.rail))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if catchupState != nil || catchupUnavailable != nil {
                    Button("Refresh") {
                        Task { await loadCatchup(channel: channel, cursor: nil) }
                    }
                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                }
            }
            if let catchupUnavailable {
                Text(catchupUnavailable)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            } else {
                switch catchupState {
                case nil:
                    LoadingView(what: "past programmes")
                case .loading?:
                    LoadingView(what: "past programmes")
                case let .failed(message)?:
                    FailureView(message: message) {
                        Task { await loadCatchup(channel: channel, cursor: nil) }
                    }
                case let .loaded(page)?:
                    if !page.status.available {
                        Text(page.status.message ?? "Catch-up is not available for this channel.")
                            .font(LanternType.body)
                            .foregroundStyle(LanternTheme.secondary)
                    }
                    ForEach(Array(programmes.enumerated()), id: \.offset) { _, programme in
                        catchupRow(channel: channel, programme: programme)
                    }
                    if nextCursor != nil {
                        HStack(spacing: 10) {
                            Button("Older programmes") {
                                Task { await loadCatchup(channel: channel, cursor: nextCursor) }
                            }
                            .buttonStyle(LanternButtonStyle(kind: .secondary))
                            .disabled(catchupLoading)
                            if catchupLoading { ProgressView().tint(LanternTheme.amber) }
                        }
                    }
                    Text(Catchup.unverified)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
        }
    }

    @ViewBuilder
    private func catchupRow(channel: TvChannel, programme: CatchupProgramme) -> some View {
        if programme.playable, !programme.restricted {
            Button {
                model.go(.preparing(.catchup(channel: channel, programme: programme)))
            } label: {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(programme.title)
                            .font(LanternType.card)
                            .foregroundStyle(LanternTheme.primary)
                            .multilineTextAlignment(.leading)
                        Text(programmeTimeRange(programme.start, programme.end))
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                        if !programme.description.isEmpty {
                            Text(programme.description)
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.secondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "play.circle.fill")
                        .font(.system(size: 26))
                        .foregroundStyle(LanternTheme.amber)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(LanternTheme.panel)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Text(programme.restricted ? "Restricted programme" : programme.title)
                    .font(LanternType.card)
                    .foregroundStyle(programme.restricted ? LanternTheme.muted : LanternTheme.primary)
                Text(programme.restricted ? "Not available for this profile." : (programme.message ?? "Not available"))
                    .font(LanternType.metadata)
                    .foregroundStyle(LanternTheme.muted)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.panel)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
        }
    }

    private func loadAll() async {
        await loadChannel(showLoading: true)
        if let channel {
            await loadCatchup(channel: channel, cursor: nil)
        }
    }

    private func loadChannel(showLoading: Bool) async {
        let token = UUID()
        activeLoadID = token
        let ticket = model.ticket
        if showLoading, channel == nil { state = .loading }
        do {
            let loaded = try TvChannel.read(try await model.call("tv/channel/\(URIEncoding.component(channelId))", ticket: ticket))
            guard activeLoadID == token, model.isCurrent(ticket) else { return }
            guard loaded.id == channelId else {
                throw LanternError.refused("Lantern answered for a different channel. Nothing was shown.")
            }
            channel = loaded
            state = .loaded(loaded)
            failure = nil
            receivedAt = ProcessInfo.processInfo.systemUptime
            elapsed = receivedAt
            scheduleBoundary(channel: loaded, token: token)
        } catch {
            guard activeLoadID == token, model.isCurrent(ticket) else { return }
            if channel == nil {
                failure = LanternError.text(error)
                state = .failed(LanternError.text(error))
            } else {
                actionMessage = LanternError.text(error)
            }
        }
    }

    private func scheduleBoundary(channel: TvChannel, token: UUID) {
        boundaryTask?.cancel()
        guard let delay = earliestBoundaryDelay(channels: [channel], receivedAt: receivedAt) else { return }
        boundaryTask = Task {
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, activeLoadID == token else { return }
            await loadChannel(showLoading: false)
        }
    }

    private func toggleFavorite(_ channel: TvChannel) async {
        guard !favoriteBusy else { return }
        favoriteBusy = true
        actionMessage = nil
        let target = !channel.favorite
        let ticket = model.ticket
        defer { favoriteBusy = false }
        do {
            let reply = try await model.call("tv/favorite/\(URIEncoding.component(channel.id))", method: "POST",
                                             body: .object(JSONObject([("favorite", .bool(target))])), ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            guard reply.objectValue?.bool("ok") == true else {
                throw LanternError.refused("Lantern did not confirm this favorites change.")
            }
            var updated = channel
            updated.favorite = target
            self.channel = updated
            await loadChannel(showLoading: false)
        } catch {
            guard model.isCurrent(ticket) else { return }
            actionMessage = LanternError.text(error)
        }
    }

    private func loadCatchup(channel: TvChannel, cursor: String?) async {
        let ticket = model.ticket
        if cursor == nil {
            catchupState = .loading
            catchupUnavailable = nil
            programmes = []
            nextCursor = nil
            catchupSeenCursors = []
        } else {
            guard !catchupLoading, let cursor, !catchupSeenCursors.contains(cursor) else { return }
            catchupLoading = true
        }
        var path = "tv/catchup/\(URIEncoding.component(channel.id))"
        if let cursor { path += "?cursor=\(URIEncoding.component(cursor))" }
        do {
            let raw = try await model.call(path, ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            let page = try CatchupPage.read(raw, channelId: channel.id)
            programmes = cursor == nil ? page.programmes : programmes + page.programmes
            if let cursor { catchupSeenCursors.insert(cursor) }
            if let next = page.next, !next.isEmpty, next != cursor, !catchupSeenCursors.contains(next) {
                nextCursor = next
            } else {
                nextCursor = nil
            }
            catchupState = .loaded(page)
            catchupLoading = false
        } catch let error as LanternError where error.status == 404 {
            guard model.isCurrent(ticket) else { return }
            catchupUnavailable = "Catch-up is not available on this server."
            catchupState = nil
            catchupLoading = false
        } catch {
            guard model.isCurrent(ticket) else { return }
            catchupState = .failed(LanternError.text(error))
            catchupLoading = false
        }
    }
}

struct RecordingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    var embedded = false
    @State private var state: Load<Recordings> = .loading
    @State private var items: [Recording] = []
    @State private var cursor: String?
    @State private var configured = true
    @State private var loaded = false
    @State private var failure: String?
    @State private var olderFailure: String?
    @State private var loadingOlder = false
    @State private var pagesLoaded = 0
    @State private var restoreAnchor: String?
    @FocusState private var focusedRecording: String?

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        header(metrics: metrics)
                        if let failure, !loaded {
                            FailureView(message: failure) {
                                Task { await load(nil) }
                            }
                        } else if !loaded {
                            LoadingView(what: "recordings")
                        } else {
                            if !configured {
                                EmptyState(systemImage: "record.circle",
                                           title: "Recordings are not set up",
                                           message: "An administrator can enable recordings on your Lantern server.")
                            } else if items.isEmpty {
                                EmptyState(systemImage: "record.circle",
                                           title: "No recordings yet",
                                           message: "Recordings made by your household will appear here.")
                            } else {
                                VStack(alignment: .leading, spacing: 10) {
                                    ForEach(items) { recording in
                                        let anchor = "recording-\(recording.id)"
                                        RecordingCard(recording: recording) {
                                            model.rememberPosition(.recordings, anchor: anchor, focus: anchor)
                                            model.go(.recording(recordingId: recording.id))
                                        }
                                        .restorableFocus($focusedRecording, equals: anchor)
                                        .accessibilityIdentifier(anchor)
                                        .id(anchor)
                                    }
                                }
                            }
                            if let olderFailure {
                                InlineFailure(message: olderFailure) {
                                    Task { await load(cursor) }
                                }
                            }
                            if cursor != nil {
                                HStack(spacing: 10) {
                                    Button("Older recordings") {
                                        Task { await load(cursor) }
                                    }
                                    .buttonStyle(LanternButtonStyle(kind: .secondary))
                                    .disabled(loadingOlder)
                                    if loadingOlder { ProgressView().tint(LanternTheme.amber) }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, metrics.gutter)
                    .padding(.top, embedded ? 12 : 14)
                    .padding(.bottom, metrics.sectionGap)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(LanternTheme.canvas)
                .onChange(of: items.count) { _, _ in
                    guard let anchor = restoreAnchor, items.contains(where: { "recording-\($0.id)" == anchor }) else { return }
                    restoreAnchor = nil
                    let focus = model.position(.recordings)?.focus
                    Task { @MainActor in
                        await Task.yield()
                        guard !Task.isCancelled else { return }
                        proxy.scrollTo(anchor, anchor: .center)
                        guard let focus, focus == anchor else { return }
                        await FocusRestore.settle(focus, in: $focusedRecording) {
                            proxy.scrollTo(anchor, anchor: .center)
                        }
                    }
                }
            }
        }
        .task(id: "\(model.generation)-\(model.visitID)-\(model.contentRevision)") {
            restoreAnchor = model.position(.recordings)?.anchor
            let ticket = model.ticket
            await load(nil)
            guard !Task.isCancelled, model.isCurrent(ticket), loaded else { return }
            if let anchor = restoreAnchor, !items.contains(where: { "recording-\($0.id)" == anchor }) {
                restoreAnchor = nil
                model.forgetPosition(.recordings)
            }
        }
        .modifier(BackCommand(enabled: !embedded && !model.route.isRoot) { model.back() })
    }

    private func header(metrics: LanternMetrics) -> some View {
        HStack(alignment: .center, spacing: 12) {
            if !embedded, !model.route.isRoot {
                Button {
                    model.back()
                } label: {
                    Label("Back", systemImage: "chevron.left")
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .accessibilityIdentifier("back")
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("Recordings")
                    .font(embedded ? LanternType.rail : LanternType.page)
                    .tracking(LanternType.tracking(embedded ? .rail : .page))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                if loaded, !items.isEmpty {
                    Text("\(items.count) \(items.count == 1 ? "recording" : "recordings")")
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
            }
            Spacer(minLength: 0)
        }
    }

    private func load(_ from: String?) async {
        let ticket = model.ticket
        if from == nil {
            let targetPages = max(1, model.recordingsPagesLoaded)
            if !loaded { state = .loading }
            failure = nil
            olderFailure = nil
            pagesLoaded = 0
            let first = await fetchPage(nil, ticket: ticket)
            guard first, model.isCurrent(ticket) else { return }
            while pagesLoaded < targetPages, let next = cursor, !Task.isCancelled, model.isCurrent(ticket) {
                let more = await fetchPage(next, ticket: ticket)
                guard more else { break }
            }
        } else {
            guard !loadingOlder else { return }
            loadingOlder = true
            olderFailure = nil
            _ = await fetchPage(from, ticket: ticket)
            loadingOlder = false
        }
    }

    private func fetchPage(_ from: String?, ticket: Ticket) async -> Bool {
        var path = "recordings?limit=50"
        if let from { path += "&cursor=\(URIEncoding.component(from))" }
        do {
            let page = try Recordings.read(try await model.call(path, ticket: ticket))
            guard model.isCurrent(ticket) else { return false }
            if from == nil {
                items = page.items
                pagesLoaded = 1
            } else {
                items = items + page.items
                pagesLoaded += 1
            }
            if page.more, let next = page.nextCursor, !next.isEmpty, next != from {
                cursor = next
            } else {
                cursor = nil
            }
            configured = page.configured
            loaded = true
            state = .loaded(page)
            loadingOlder = false
            model.setRecordingsProgress(pages: pagesLoaded, cursor: cursor)
            return true
        } catch {
            guard model.isCurrent(ticket) else { return false }
            loadingOlder = false
            if from == nil {
                failure = LanternError.text(error)
                state = .failed(LanternError.text(error))
            } else {
                olderFailure = LanternError.text(error)
            }
            return false
        }
    }
}

struct RecordingCard: View {
    @Environment(\.displayScale) private var displayScale
    let recording: Recording
    let action: () -> Void

    private var progress: Double? {
        guard !recording.restricted, recording.available, recording.duration > 0, recording.position > 0 else { return nil }
        let value = recording.position / recording.duration
        return value.isFinite ? min(1, max(0, value)) : nil
    }

    private var caption: String {
        if recording.restricted { return "Restricted recording" }
        return RecordingView.caption(recording)
    }

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 14) {
                ZStack(alignment: .bottomLeading) {
                    PosterFallbackView(titleId: recording.id,
                                       title: recording.restricted ? "Recording" : recording.title,
                                       kind: nil, year: nil, cornerRadius: 8)
                        .frame(width: 150, height: 84)
                }
                .frame(width: 150, height: 84)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                VStack(alignment: .leading, spacing: 4) {
                    Text(recording.restricted ? "Restricted recording" : recording.title)
                        .font(LanternType.card)
                        .foregroundStyle(recording.restricted ? LanternTheme.muted : LanternTheme.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(caption)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    if let progress {
                        ProgressLine(progress: progress, label: "\(recording.title) recording progress")
                            .frame(maxWidth: 220)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(LanternTheme.muted)
                    .padding(.top, 4)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LanternTheme.panel)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([recording.restricted ? "Restricted recording" : recording.title, caption,
                             progress.map { "\(Int(($0 * 100).rounded()))% watched" }].compactMap { $0 }.joined(separator: ". "))
        .accessibilityAddTraits(.isButton)
    }
}

struct RecordingView: View {
    @Environment(AppModel.self) private var model
    let recordingId: String
    @State private var state: Load<Recording> = .loading
    @State private var recording: Recording?
    @State private var failure: String?

    static func caption(_ r: Recording) -> String {
        if r.restricted { return "Restricted recording" }
        var parts: [String] = []
        if !r.channelName.isEmpty { parts.append(r.channelName) }
        parts.append(Date(timeIntervalSince1970: r.startsAt / 1000).formatted(date: .abbreviated, time: .shortened))
        if r.duration > 0 { parts.append(Clock.label(r.duration)) }
        if !r.ownerName.isEmpty { parts.append(r.ownerName) }
        if r.available {
            parts.append(r.completed ? "Watched" : r.position > 0 ? "Resume at \(Clock.label(r.position))" : r.state)
        } else {
            parts.append(r.message.isEmpty ? r.state : r.message)
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Page(title: "Recording") {
            if let recording {
                content(recording)
            } else if let failure {
                FailureView(message: failure) {
                    Task { await load() }
                }
            } else {
                LoadingView(what: "the recording")
            }
        }
        .task(id: "\(model.generation)-\(model.visitID)-\(model.contentRevision)") {
            await load()
        }
    }

    @ViewBuilder
    private func content(_ recording: Recording) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(recording.restricted ? "Restricted recording" : recording.title)
                .font(LanternType.rail)
                .tracking(LanternType.tracking(.rail))
                .foregroundStyle(recording.restricted ? LanternTheme.muted : LanternTheme.primary)
                .accessibilityAddTraits(.isHeader)
            if !recording.restricted, !recording.description.isEmpty {
                Text(recording.description)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            }
            Text(Self.caption(recording))
                .font(LanternType.metadata)
                .foregroundStyle(LanternTheme.muted)
            if recording.viewerMode == .unsupported {
                Text(RecordingViewers.unsupported)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            } else if recording.available, !recording.restricted {
                if recording.position > 0, !recording.completed {
                    VStack(alignment: .leading, spacing: 10) {
                        ProgressLine(progress: recording.duration > 0 ? recording.position / recording.duration : nil,
                                     label: "\(recording.title) recording progress")
                        Button("Resume at \(Clock.label(recording.position))") {
                            model.go(.preparing(.recording(recording: recording, start: recording.position)))
                        }
                        .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                        .accessibilityIdentifier("resume")
                        Button("Play from the beginning") {
                            model.go(.preparing(.recording(recording: recording, start: 0)))
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                    }
                } else {
                    Button("Play") {
                        model.go(.preparing(.recording(recording: recording, start: 0)))
                    }
                    .buttonStyle(LanternButtonStyle(kind: .primary, showsPlayIcon: true))
                    .accessibilityIdentifier("play-recording")
                }
            } else if recording.restricted {
                Text("This recording is restricted for this profile.")
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            } else {
                Text(recording.message.isEmpty ? "This recording cannot be played right now." : recording.message)
                    .font(LanternType.body)
                    .foregroundStyle(LanternTheme.secondary)
            }
        }
    }

    private func load() async {
        let ticket = model.ticket
        do {
            let loaded = try Recording.read(try await model.call("recordings/\(URIEncoding.component(recordingId))", ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            guard loaded.id == recordingId else {
                throw LanternError.refused("Lantern answered for a different recording. Nothing was shown.")
            }
            recording = loaded
            state = .loaded(loaded)
            failure = nil
        } catch {
            guard model.isCurrent(ticket) else { return }
            if recording == nil {
                failure = LanternError.text(error)
                state = .failed(LanternError.text(error))
            }
        }
    }
}
