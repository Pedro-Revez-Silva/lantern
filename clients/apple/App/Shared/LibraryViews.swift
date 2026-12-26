import LanternCore
import SwiftUI

struct CatalogueGridItem: Identifiable, Equatable {
    let id: String
    let name: String
    let kind: String
    let year: Int
    let poster: String
    let available: Bool
    let requested: Bool
    let resumeProgress: Double?
    let library: LibraryState?
    let availabilityLabel: String?

    init(card: CatalogueCard) {
        id = card.id
        name = card.name
        kind = card.kind
        year = card.year
        poster = card.poster
        available = card.available
        requested = card.requested
        resumeProgress = card.resumeProgress
        library = card.library
        availabilityLabel = card.available ? nil : (card.requested ? "Requested" : "Unavailable")
    }

    init(title: Title) {
        id = title.id
        name = title.name
        kind = title.kind
        year = title.year
        poster = title.poster
        available = title.available
        requested = title.requested
        resumeProgress = title.progress > 0 ? title.progress : nil
        library = nil
        if title.available {
            availabilityLabel = title.isSeries || title.isPlayable ? nil : "Unavailable"
        } else {
            availabilityLabel = title.requested ? "Requested" : "Unavailable"
        }
    }
}

struct CatalogueGrid: View {
    let items: [CatalogueGridItem]
    let columns: Int
    let tileWidth: CGFloat
    let cardGap: CGFloat
    let rowGap: CGFloat
    let onOpen: (CatalogueGridItem) -> Void
    var onNearEnd: (() -> Void)? = nil
    var onRemove: ((CatalogueGridItem) -> Void)? = nil
    var pendingRemoval: Set<String> = []
    var focus: FocusState<String?>.Binding? = nil

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0, maximum: .infinity), spacing: cardGap, alignment: .top),
                                 count: max(1, columns)),
                  alignment: .leading, spacing: rowGap) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                ZStack(alignment: .topTrailing) {
                    CatalogueTile(item: item, width: tileWidth) {
                        onOpen(item)
                    }
                    .restorableFocus(focus, equals: item.id)
                    if let onRemove {
                        if pendingRemoval.contains(item.id) {
                            ProgressView()
                                .tint(LanternTheme.amber)
                                .frame(width: 44, height: 44)
                                .background(Circle().fill(LanternTheme.canvas.opacity(0.82)))
                                .accessibilityLabel("Removing \(item.name) from Watch later")
                        } else {
                            IconAction(systemName: "bookmark.slash", label: "Remove \(item.name) from Watch later",
                                       identifier: "remove-saved-\(item.id)") {
                                onRemove(item)
                            }
                            .padding(4)
                        }
                    }
                }
                .id(item.id)
                .onAppear {
                    if let onNearEnd, index >= items.count - 6 {
                        onNearEnd()
                    }
                }
            }
        }
    }
}

struct CatalogueTile: View {
    @Environment(\.displayScale) private var displayScale
    let item: CatalogueGridItem
    let width: CGFloat
    let action: () -> Void

    private var height: CGFloat { width * 1.5 }

    private var kindLabel: String {
        item.kind == "series" ? "Series" : "Film"
    }

    private var caption: String {
        var parts = [yearText, kindLabel]
        if let availabilityLabel = item.availabilityLabel { parts.append(availabilityLabel) }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private var yearText: String {
        item.year > 0 ? String(item.year) : ""
    }

    private var accessibilityText: String {
        var parts = [item.name]
        if item.year > 0 { parts.append(String(item.year)) }
        parts.append(kindLabel)
        if let availabilityLabel = item.availabilityLabel { parts.append(availabilityLabel) }
        if let progress = item.resumeProgress, progress.isFinite {
            parts.append("\(Int((min(1, max(0, progress)) * 100).rounded()))% watched")
        }
        return parts.joined(separator: ". ")
    }

    var body: some View {
        let pixels = max(1, Int((width * displayScale).rounded(.up)))
        Button(action: action) {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .bottomLeading) {
                    PosterArtView(raw: item.poster.isEmpty ? nil : item.poster, role: .poster,
                                  widthPixels: pixels, titleId: item.id, title: item.name,
                                  kind: item.kind, year: item.year, cornerRadius: 10, aspectRatio: 2 / 3)
                        .frame(width: width, height: height)
                    if item.resumeProgress != nil {
                        VStack {
                            Spacer()
                            ProgressLine(progress: item.resumeProgress, label: "\(item.name) progress")
                        }
                    }
                }
                .frame(width: width, height: height)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.name)
                        .font(LanternType.card)
                        .foregroundStyle(LanternTheme.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(caption)
                        .font(LanternType.metadata)
                        .foregroundStyle(item.availabilityLabel == nil ? LanternTheme.muted : LanternTheme.secondary)
                        .lineLimit(1)
                }
                .frame(width: width, alignment: .leading)
            }
            .frame(width: width, alignment: .leading)
            .lanternFocusRing(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("title-\(item.id)")
    }
}

struct ActiveFilterChip: Identifiable {
    let id: String
    let label: String
}

struct FilterDraft: Equatable {
    var availableOnly: Bool
    var likedOnly: Bool
    var watched: CatalogueCriteria.Watched?
    var genre: String?
    var year: Int?
    var sourceLibrary: String?
    var sort: CatalogueCriteria.Sort

    init(criteria: CatalogueCriteria) {
        availableOnly = criteria.availableOnly
        likedOnly = criteria.likedOnly
        watched = criteria.watched
        genre = criteria.genre
        year = criteria.year
        sourceLibrary = criteria.sourceLibrary
        sort = criteria.sort
    }

    func applied(to base: CatalogueCriteria) -> CatalogueCriteria {
        var next = base
        next.availableOnly = availableOnly
        next.likedOnly = likedOnly
        next.watched = watched
        next.genre = genre
        next.year = year
        next.sourceLibrary = sourceLibrary
        next.sort = sort
        return next
    }
}

struct CatalogueFiltersSheet: View {
    let base: CatalogueCriteria
    let facets: CatalogueFacets?
    let facetsError: String?
    let onApply: (CatalogueCriteria) -> Void
    let onClear: () -> Void
    let onCancel: () -> Void
    @State private var draft: FilterDraft

    init(criteria: CatalogueCriteria, facets: CatalogueFacets?, facetsError: String?,
         onApply: @escaping (CatalogueCriteria) -> Void, onClear: @escaping () -> Void, onCancel: @escaping () -> Void)
    {
        base = criteria
        self.facets = facets
        self.facetsError = facetsError
        self.onApply = onApply
        self.onClear = onClear
        self.onCancel = onCancel
        _draft = State(initialValue: FilterDraft(criteria: criteria))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(alignment: .center, spacing: 12) {
                    Text("Filters")
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    Button("Cancel", action: onCancel)
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                }
                section("Availability") {
                    Toggle("Available only", isOn: $draft.availableOnly)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.primary)
                        .tint(LanternTheme.amber)
                    Toggle("Liked only", isOn: $draft.likedOnly)
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.primary)
                        .tint(LanternTheme.amber)
                }
                section("Watch status") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            FilterPill(title: "Any", selected: draft.watched == nil) { draft.watched = nil }
                            FilterPill(title: "Unwatched", selected: draft.watched == .unwatched) { draft.watched = .unwatched }
                            FilterPill(title: "In progress", selected: draft.watched == .progress) { draft.watched = .progress }
                            FilterPill(title: "Watched", selected: draft.watched == .watched) { draft.watched = .watched }
                        }
                    }
                }
                section("Genre") {
                    if let facets {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                FilterPill(title: "All genres", selected: draft.genre == nil) { draft.genre = nil }
                                ForEach(facets.genres, id: \.self) { genre in
                                    FilterPill(title: genre, selected: draft.genre == genre) {
                                        draft.genre = draft.genre == genre ? nil : genre
                                    }
                                }
                            }
                        }
                    } else if let facetsError {
                        Text("Genres could not be loaded right now. Search and other filters still work. \(facetsError)")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    } else {
                        Text("Loading genres…")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                }
                section("Year") {
                    if let facets {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                FilterPill(title: "All years", selected: draft.year == nil) { draft.year = nil }
                                ForEach(facets.years, id: \.self) { year in
                                    FilterPill(title: String(year), selected: draft.year == year) {
                                        draft.year = draft.year == year ? nil : year
                                    }
                                }
                            }
                        }
                    } else {
                        Text("Years are unavailable right now.")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                }
                section("Source library") {
                    if let facets, !facets.libraries.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                FilterPill(title: "All libraries", selected: draft.sourceLibrary == nil) { draft.sourceLibrary = nil }
                                ForEach(facets.libraries) { library in
                                    FilterPill(title: library.available ? library.name : "\(library.name) · Offline",
                                               selected: draft.sourceLibrary == library.id) {
                                        draft.sourceLibrary = draft.sourceLibrary == library.id ? nil : library.id
                                    }
                                }
                            }
                        }
                    } else if let source = draft.sourceLibrary {
                        FilterPill(title: source, selected: true) { draft.sourceLibrary = nil }
                    } else if let facetsError {
                        Text("Libraries could not be loaded right now. \(facetsError)")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    } else {
                        Text("No source libraries are listed.")
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.muted)
                    }
                }
                section("Sort") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            FilterPill(title: "Newest", selected: draft.sort == .newest) { draft.sort = .newest }
                            FilterPill(title: "Oldest", selected: draft.sort == .oldest) { draft.sort = .oldest }
                            FilterPill(title: "Name", selected: draft.sort == .name) { draft.sort = .name }
                        }
                    }
                }
                HStack(spacing: 12) {
                    Button("Apply") {
                        onApply(draft.applied(to: base))
                    }
                    .buttonStyle(LanternButtonStyle(kind: .primary))
                    .accessibilityIdentifier("apply-filters")
                    Button("Clear", action: onClear)
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        .accessibilityIdentifier("clear-filters")
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(LanternTheme.panel)
        .foregroundStyle(LanternTheme.primary)
    }

    @ViewBuilder
    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(LanternType.eyebrow)
                .tracking(LanternType.tracking(.eyebrow))
                .foregroundStyle(LanternTheme.muted)
            content()
        }
    }
}

private struct SearchIdentity: Equatable {
    let ticket: Ticket
    let visitID: Int
    let origin: String?
    let profileId: String?

    @MainActor
    func matches(_ model: AppModel) -> Bool {
        model.visitID == visitID && model.origin?.value == origin && model.profile?.id == profileId
            && model.isCurrent(ticket)
    }
}

struct LibraryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var criteria = CatalogueCriteria()
    @State private var queryText = ""
    @State private var pager = CataloguePager()
    @State private var failure: String?
    @State private var appendFailure: String?
    @State private var searchTask: Task<Void, Never>?
    @State private var loadTask: Task<Void, Never>?
    @State private var facets: CatalogueFacets?
    @State private var facetsError: String?
    @State private var showFilters = false
    @State private var restoreAnchor: String?
    @State private var scrollResetToken = 0
    @State private var pagesLoaded = 0
    @FocusState private var filterTriggerFocused: Bool
    @FocusState private var focusedItem: String?

    private var taskKey: String {
        "\(model.generation)-\(model.visitID)-\(model.contentRevision)"
    }

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            let contentWidth = max(120, geometry.size.width - metrics.gutter * 2)
            let columnCount = max(1, metrics.gridColumns)
            let tileWidth = max(60, (contentWidth - CGFloat(columnCount - 1) * metrics.cardGap) / CGFloat(columnCount))
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                        Section {
                            content(metrics: metrics, tileWidth: tileWidth)
                                .padding(.horizontal, metrics.gutter)
                                .padding(.top, 14)
                                .padding(.bottom, metrics.sectionGap)
                                .id("library-start")
                        } header: {
                            header(metrics: metrics)
                        }
                    }
                }
                .background(LanternTheme.canvas)
                #if os(iOS)
                .refreshable { await refreshLibrary() }
                #endif
                .onChange(of: model.rootResetToken) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo("library-start", anchor: .top)
                    }
                }
                .onChange(of: scrollResetToken) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo("library-start", anchor: .top)
                    }
                }
                .onChange(of: pager.items.count) { _, _ in
                    guard let anchor = restoreAnchor, pager.items.contains(where: { $0.id == anchor }) else { return }
                    restoreAnchor = nil
                    let focus = model.position(.library)?.focus
                    Task { @MainActor in
                        await Task.yield()
                        guard !Task.isCancelled else { return }
                        proxy.scrollTo(anchor, anchor: .center)
                        guard let focus, focus == anchor else { return }
                        await FocusRestore.settle(focus, in: $focusedItem) {
                            proxy.scrollTo(anchor, anchor: .center)
                        }
                    }
                }
            }
        }
        .onChange(of: taskKey) { _, _ in
            searchTask?.cancel()
            loadTask?.cancel()
        }
        .onDisappear {
            searchTask?.cancel()
            loadTask?.cancel()
        }
        .task(id: taskKey) {
            criteria = model.catalogueCriteria
            queryText = criteria.search
            restoreAnchor = model.position(.library)?.anchor
            let targetPages = max(1, model.cataloguePagesLoaded)
            pagesLoaded = 0
            let ticket = model.ticket
            let request = pager.start(criteria)
            await fetch(request: request, ticket: ticket)
            while let anchor = restoreAnchor, !pager.items.contains(where: { $0.id == anchor }),
                  !pager.isComplete, pagesLoaded < targetPages, let next = pager.next(),
                  !Task.isCancelled, model.isCurrent(ticket)
            {
                await fetch(request: next, ticket: ticket)
            }
            guard !Task.isCancelled, model.isCurrent(ticket) else { return }
            if let anchor = restoreAnchor, !pager.items.contains(where: { $0.id == anchor }) {
                restoreAnchor = nil
                model.forgetPosition(.library)
            }
        }
        .task(id: "facets-\(model.visitID)") {
            await loadFacets()
        }
        #if os(tvOS)
        .lanternSidePanel(isPresented: showFilters, width: 460, onDismiss: { closeFilters() }) {
            CatalogueFiltersSheet(criteria: criteria, facets: facets, facetsError: facetsError,
                                  onApply: { next in
                                      closeFilters()
                                      applyCriteria(next)
                                  },
                                  onClear: {
                                      closeFilters()
                                      clearAllFilters()
                                  },
                                  onCancel: { closeFilters() })
        }
        #else
        .sheet(isPresented: $showFilters) {
            CatalogueFiltersSheet(criteria: criteria, facets: facets, facetsError: facetsError,
                                  onApply: { next in
                                      showFilters = false
                                      applyCriteria(next)
                                  },
                                  onClear: {
                                      showFilters = false
                                      clearAllFilters()
                                  },
                                  onCancel: { showFilters = false })
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(LanternTheme.panel)
                .presentationCornerRadius(20)
        }
        #endif
    }

    private func closeFilters() {
        showFilters = false
        Task { @MainActor in
            await FocusRestore.settle(true, in: $filterTriggerFocused)
        }
    }

    private func header(metrics: LanternMetrics) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Library")
                        .font(LanternType.page)
                        .tracking(LanternType.tracking(.page))
                        .foregroundStyle(LanternTheme.primary)
                        .accessibilityAddTraits(.isHeader)
                    Text(resultCountText)
                        .font(LanternType.metadata)
                        .foregroundStyle(LanternTheme.muted)
                }
                Spacer(minLength: 0)
                Button {
                    showFilters = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "line.3.horizontal.decrease")
                        Text("Filters")
                        if criteria.activeFilterCount > 0 {
                            Text(String(criteria.activeFilterCount))
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.onAmber)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(LanternTheme.amber))
                        }
                    }
                }
                .buttonStyle(LanternButtonStyle(kind: .secondary))
                .focused($filterTriggerFocused)
                .accessibilityLabel("Filters, \(criteria.activeFilterCount) active")
                .accessibilityIdentifier("filters")
            }
            searchField
            HStack(spacing: 8) {
                FilterPill(title: "All", selected: criteria.kind == nil) { setKind(nil) }
                FilterPill(title: "Films", selected: criteria.kind == .movie) { setKind(.movie) }
                FilterPill(title: "Series", selected: criteria.kind == .series) { setKind(.series) }
            }
            activeChips
        }
        .padding(.horizontal, metrics.gutter)
        .padding(.top, 12)
        .padding(.bottom, 12)
        .background(LanternTheme.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(LanternTheme.hairline).frame(height: 1)
        }
    }

    private var resultCountText: String {
        guard let total = pager.total else {
            return pager.criteria == nil ? "Loading…" : "…"
        }
        return "\(total) \(total == 1 ? "title" : "titles")"
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(LanternTheme.muted)
            TextField("Search films and series", text: $queryText)
                .font(LanternType.body)
                .foregroundStyle(LanternTheme.primary)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .textFieldStyle(.plain)
                .onSubmit { applySearchImmediately() }
                .accessibilityLabel("Search the library")
                .accessibilityIdentifier("library-search")
            if !queryText.isEmpty {
                Button {
                    queryText = ""
                    applySearchImmediately()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(LanternTheme.muted)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 48)
        .background(LanternTheme.elevated)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(LanternTheme.outline, lineWidth: 1))
        .onChange(of: queryText) { _, value in
            handleQueryChange(value)
        }
    }

    @ViewBuilder
    private var activeChips: some View {
        let chips = activeFilterChips
        if !chips.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(chips) { chip in
                        FilterPill(title: "\(chip.label) ✕", selected: true) {
                            removeFilter(chip.id)
                        }
                        .accessibilityLabel("Remove \(chip.label) filter")
                    }
                    Button("Reset") {
                        resetFilters()
                    }
                    .buttonStyle(.plain)
                    .font(LanternType.action)
                    .foregroundStyle(LanternTheme.amber)
                }
            }
        }
    }

    @ViewBuilder
    private func content(metrics: LanternMetrics, tileWidth: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            if pager.items.isEmpty {
                if let failure {
                    FailureView(message: failure) {
                        Task { await refreshLibrary() }
                    }
                } else if pager.isComplete, pager.criteria != nil {
                    emptyState
                } else {
                    loadingGrid(metrics: metrics, tileWidth: tileWidth)
                }
            } else {
                CatalogueGrid(items: pager.items.map(CatalogueGridItem.init(card:)),
                              columns: metrics.gridColumns, tileWidth: tileWidth,
                              cardGap: metrics.cardGap, rowGap: metrics.sectionGap,
                              onOpen: { item in
                                  model.rememberPosition(.library, anchor: item.id, focus: item.id)
                                  model.go(.title(titleId: item.id))
                              },
                              onNearEnd: { loadMoreIfNeeded() },
                              focus: $focusedItem)
                if let appendFailure {
                    InlineFailure(message: appendFailure) {
                        retryMore()
                    }
                } else if !pager.isComplete {
                    HStack(spacing: 12) {
                        Button("Load more") {
                            loadMore()
                        }
                        .buttonStyle(LanternButtonStyle(kind: .secondary))
                        .disabled(pager.inFlight != nil)
                        if pager.inFlight != nil {
                            ProgressView().tint(LanternTheme.amber)
                        }
                    }
                }
            }
        }
    }

    private var emptyState: some View {
        let clearable = criteria.isSearching || criteria.activeFilterCount > 0
        let clearAction: (() -> Void)? = clearable ? {
            queryText = ""
            applyCriteria(CatalogueCriteria(sort: .newest))
        } : nil
        return EmptyState(systemImage: "rectangle.stack",
                          title: criteria.isSearching ? "No titles match your search" : "No titles to show",
                          message: clearable
                              ? "Try a different title or clear a few filters."
                              : "This library has no titles yet. Add media on your Lantern server and it will appear here.",
                          actionTitle: clearable ? "Clear search and filters" : nil,
                          action: clearAction)
    }

    private func loadingGrid(metrics: LanternMetrics, tileWidth: CGFloat) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0, maximum: .infinity), spacing: metrics.cardGap, alignment: .top),
                                 count: max(1, metrics.gridColumns)),
                  alignment: .leading, spacing: metrics.sectionGap) {
            ForEach(0 ..< max(6, metrics.gridColumns * 2), id: \.self) { _ in
                SkeletonTile(width: tileWidth, aspectRatio: 2 / 3)
            }
        }
        .accessibilityLabel("Loading the library")
    }

    private var activeFilterChips: [ActiveFilterChip] {
        var chips: [ActiveFilterChip] = []
        if criteria.availableOnly { chips.append(ActiveFilterChip(id: "available", label: "Available only")) }
        if criteria.likedOnly { chips.append(ActiveFilterChip(id: "liked", label: "Liked only")) }
        if let watched = criteria.watched {
            let label: String
            switch watched {
            case .unwatched: label = "Unwatched"
            case .progress: label = "In progress"
            case .watched: label = "Watched"
            }
            chips.append(ActiveFilterChip(id: "watched", label: label))
        }
        if let genre = criteria.genre, !genre.isEmpty {
            chips.append(ActiveFilterChip(id: "genre", label: "Genre: \(genre)"))
        }
        if let year = criteria.year {
            chips.append(ActiveFilterChip(id: "year", label: "Year: \(year)"))
        }
        if let library = criteria.sourceLibrary, !library.isEmpty {
            chips.append(ActiveFilterChip(id: "library", label: "Library: \(library)"))
        }
        if criteria.sort != .newest {
            chips.append(ActiveFilterChip(id: "sort", label: "Sort: \(criteria.sort.rawValue)"))
        }
        return chips
    }

    private func currentIdentity() -> SearchIdentity {
        SearchIdentity(ticket: model.ticket, visitID: model.visitID, origin: model.origin?.value, profileId: model.profile?.id)
    }

    private func handleQueryChange(_ value: String) {
        searchTask?.cancel()
        if value == criteria.search { return }
        let identity = currentIdentity()
        let trimmedNew = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedNew == criteria.trimmedSearch {
            guard identity.matches(model) else { return }
            var next = criteria
            next.search = value
            guard model.updateCatalogueCriteria(next, ticket: identity.ticket) else { return }
            criteria = next
            return
        }
        searchTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, identity.matches(model) else { return }
            applySearch(value, identity: identity)
        }
    }

    private func applySearchImmediately() {
        searchTask?.cancel()
        let identity = currentIdentity()
        guard identity.matches(model) else { return }
        applySearch(queryText, identity: identity)
    }

    private func applySearch(_ text: String, identity: SearchIdentity) {
        guard identity.matches(model) else { return }
        var next = criteria
        next.search = text
        if next.trimmedSearch == criteria.trimmedSearch {
            guard model.updateCatalogueCriteria(next, ticket: identity.ticket) else { return }
            criteria = next
            return
        }
        applyCriteria(next, identity: identity)
    }

    private func setKind(_ kind: CatalogueCriteria.Kind?) {
        guard criteria.kind != kind else { return }
        var next = criteria
        next.kind = kind
        applyCriteria(next)
    }

    private func removeFilter(_ id: String) {
        var next = criteria
        switch id {
        case "available": next.availableOnly = false
        case "liked": next.likedOnly = false
        case "watched": next.watched = nil
        case "genre": next.genre = nil
        case "year": next.year = nil
        case "library": next.sourceLibrary = nil
        case "sort": next.sort = .newest
        default: break
        }
        applyCriteria(next)
    }

    private func resetFilters() {
        var next = criteria
        next.availableOnly = false
        next.likedOnly = false
        next.watched = nil
        next.genre = nil
        next.year = nil
        next.sourceLibrary = nil
        next.sort = .newest
        applyCriteria(next)
    }

    private func clearAllFilters() {
        var next = CatalogueCriteria(search: criteria.search, kind: criteria.kind, sort: .newest)
        next.search = criteria.search
        applyCriteria(next)
    }

    private func applyCriteria(_ next: CatalogueCriteria, identity: SearchIdentity? = nil) {
        let identity = identity ?? currentIdentity()
        guard identity.matches(model) else { return }
        searchTask?.cancel()
        loadTask?.cancel()
        guard model.updateCatalogueCriteria(next, ticket: identity.ticket) else { return }
        criteria = next
        if queryText != next.search { queryText = next.search }
        failure = nil
        appendFailure = nil
        restoreAnchor = nil
        pagesLoaded = 0
        model.setCataloguePagesLoaded(0)
        scrollResetToken += 1
        let request = pager.start(next)
        startLoad(request)
    }

    private func refreshLibrary() async {
        searchTask?.cancel()
        loadTask?.cancel()
        failure = nil
        appendFailure = nil
        restoreAnchor = nil
        pagesLoaded = 0
        model.setCataloguePagesLoaded(0)
        let ticket = model.ticket
        let request = pager.start(criteria)
        await fetch(request: request, ticket: ticket)
    }

    private func startLoad(_ request: CataloguePager.Request) {
        loadTask?.cancel()
        let ticket = model.ticket
        loadTask = Task {
            await fetch(request: request, ticket: ticket)
        }
    }

    private func fetch(request: CataloguePager.Request, ticket: Ticket) async {
        do {
            let value = try await model.call(request.path, ticket: ticket)
            guard !Task.isCancelled, model.isCurrent(ticket), pager.isCurrent(request) else { return }
            let page = try CataloguePage.read(value)
            guard !Task.isCancelled, model.isCurrent(ticket), pager.isCurrent(request) else { return }
            switch pager.receive(page, for: request) {
            case .appended:
                failure = nil
                appendFailure = nil
                pagesLoaded = max(pagesLoaded, (request.offset / max(1, request.limit)) + 1)
                model.setCataloguePagesLoaded(pagesLoaded)
            case .stale:
                return
            case .invalid:
                let message = "Lantern sent a catalogue page this app could not verify."
                if pager.items.isEmpty { failure = message } else { appendFailure = message }
            }
        } catch {
            guard !Task.isCancelled, model.isCurrent(ticket), pager.isCurrent(request) else { return }
            _ = pager.fail(request)
            let message = LanternError.text(error)
            if pager.items.isEmpty { failure = message } else { appendFailure = message }
        }
    }

    private func loadMoreIfNeeded() {
        guard pager.canLoadMore, let request = pager.next() else { return }
        startLoad(request)
    }

    private func loadMore() {
        guard let request = pager.next() else { return }
        startLoad(request)
    }

    private func retryMore() {
        appendFailure = nil
        guard let request = pager.retry() else { return }
        startLoad(request)
    }

    private func loadFacets() async {
        let ticket = model.ticket
        do {
            let value = try await model.call(CatalogueCriteria.facetsPath, ticket: ticket)
            guard model.isCurrent(ticket) else { return }
            facets = try CatalogueFacets.read(value)
            facetsError = nil
        } catch {
            guard model.isCurrent(ticket) else { return }
            facetsError = LanternError.text(error)
        }
    }
}

struct SavedView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var titles: [Title]?
    @State private var failure: String?
    @State private var mutationError: String?
    @State private var pending: Set<String> = []
    @State private var restoreAnchor: String?
    @FocusState private var focusedItem: String?

    private var taskKey: String {
        "\(model.generation)-\(model.visitID)-\(model.contentRevision)"
    }

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            let contentWidth = max(120, geometry.size.width - metrics.gutter * 2)
            let columnCount = max(1, metrics.gridColumns)
            let tileWidth = max(60, (contentWidth - CGFloat(columnCount - 1) * metrics.cardGap) / CGFloat(columnCount))
            ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Saved")
                            .font(LanternType.page)
                            .tracking(LanternType.tracking(.page))
                            .foregroundStyle(LanternTheme.primary)
                            .accessibilityAddTraits(.isHeader)
                        if let titles {
                            Text("\(titles.count) \(titles.count == 1 ? "title" : "titles")")
                                .font(LanternType.metadata)
                                .foregroundStyle(LanternTheme.muted)
                        }
                    }
                    if let mutationError {
                        Text(mutationError)
                            .font(LanternType.metadata)
                            .foregroundStyle(LanternTheme.danger)
                            .accessibilityIdentifier("notice")
                    }
                    if let titles {
                        if titles.isEmpty {
                            EmptyState(systemImage: "bookmark",
                                       title: "Save something to watch later",
                                       message: "Titles you save will appear here for this profile.",
                                       actionTitle: "Browse Library",
                                       action: { model.selectTab(.library) })
                        } else {
                            CatalogueGrid(items: titles.map(CatalogueGridItem.init(title:)),
                                          columns: metrics.gridColumns, tileWidth: tileWidth,
                                          cardGap: metrics.cardGap, rowGap: metrics.sectionGap,
                                          onOpen: { item in
                                              model.rememberPosition(.saved, anchor: item.id, focus: item.id)
                                              model.go(.title(titleId: item.id))
                                          },
                                          onRemove: { item in remove(item) },
                                          pendingRemoval: pending,
                                          focus: $focusedItem)
                        }
                    } else if let failure {
                        FailureView(message: failure) {
                            Task { await load(initial: true) }
                        }
                    } else {
                        LoadingView(what: "saved titles")
                    }
                }
                .padding(.horizontal, metrics.gutter)
                .padding(.top, 14)
                .padding(.bottom, metrics.sectionGap)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(LanternTheme.canvas)
            .onChange(of: titles?.count) { _, _ in
                guard let anchor = restoreAnchor, let items = titles else { return }
                restoreAnchor = nil
                guard items.contains(where: { $0.id == anchor }) else {
                    model.forgetPosition(.saved)
                    return
                }
                let focus = model.position(.saved)?.focus
                Task { @MainActor in
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    proxy.scrollTo(anchor, anchor: .center)
                    guard let focus, focus == anchor else { return }
                    await FocusRestore.settle(focus, in: $focusedItem) {
                        proxy.scrollTo(anchor, anchor: .center)
                    }
                }
            }
            }
        }
        .task(id: taskKey) {
            if restoreAnchor == nil, titles == nil { restoreAnchor = model.position(.saved)?.anchor }
            await load(initial: titles == nil)
        }
    }

    private func load(initial: Bool) async {
        if initial {
            failure = nil
        }
        let ticket = model.ticket
        do {
            let list = try Title.readList(try await model.call("list", ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            titles = list
            failure = nil
        } catch {
            guard model.isCurrent(ticket) else { return }
            if titles == nil {
                failure = LanternError.text(error)
            } else {
                mutationError = LanternError.text(error)
            }
        }
    }

    private func remove(_ item: CatalogueGridItem) {
        let key = "save-\(item.id)"
        guard !pending.contains(item.id), model.beginTitleMutation(key) else { return }
        pending.insert(item.id)
        mutationError = nil
        let ticket = model.ticket
        Task {
            defer {
                pending.remove(item.id)
                model.endTitleMutation(key)
            }
            do {
                let reply = try await model.call("titles/\(URIEncoding.component(item.id))/watch-later", method: "POST",
                                                 body: .object(JSONObject([("saved", .bool(false))])), ticket: ticket)
                guard model.isCurrent(ticket) else { return }
                guard reply.objectValue?.bool("saved") == false else {
                    throw LanternError.refused("Lantern did not confirm removing this title from Watch later.")
                }
                titles = (titles ?? []).filter { $0.id != item.id }
                model.contentChanged()
            } catch {
                guard model.isCurrent(ticket) else { return }
                mutationError = LanternError.text(error)
                await load(initial: false)
            }
        }
    }
}
