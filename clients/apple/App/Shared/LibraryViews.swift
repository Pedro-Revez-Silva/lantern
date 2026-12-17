import LanternCore
import SwiftUI

struct LibraryView: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""
    @State private var state: Load<[Title]> = .loading
    @State private var shown = 60

    var body: some View {
        Page(title: "Library", showsMenu: true) {
            TextField("Search titles and descriptions", text: $query)
                .autocorrectionDisabled()
                #if os(iOS)
                .textFieldStyle(.roundedBorder)
                #endif
                .onSubmit { search() }
                .accessibilityLabel("Search the library")
                .accessibilityIdentifier("library-search")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Layout.spacing) {
                    ForEach(["all", "movie", "series"], id: \.self) { kind in
                        let label = kind == "all" ? "All" : kind == "movie" ? "Films" : "Series"
                        Button(model.libraryCriteria.kind == kind ? "✓ \(label)" : label) {
                            model.libraryCriteria.kind = kind
                            search()
                        }
                    }
                    Button(model.libraryCriteria.availableOnly ? "✓ Available only" : "Available only") {
                        model.libraryCriteria.availableOnly.toggle()
                        search()
                    }
                    Button("Search") { search() }
                }
            }
            switch state {
            case .loading: LoadingView(what: "the library")
            case let .failed(message): FailureView(message: message) { search() }
            case let .loaded(titles):
                if titles.isEmpty {
                    Text(model.libraryCriteria.path == "catalogue" ? "This library has no titles yet." : "No titles match.")
                } else {
                    Text("\(titles.count) \(titles.count == 1 ? "title" : "titles")").font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(titles.prefix(shown)) { title in
                    RowButton(title: title.name, caption: Self.caption(title), poster: title.poster) {
                        model.go(.title(titleId: title.id))
                    }
                }
                if titles.count > shown {
                    Button("Show more titles (\(titles.count - shown) left)") { shown += 60 }
                }
            }
        }
        .task(id: model.generation) {
            query = model.libraryCriteria.query
            await load()
        }
    }

    private func search() {
        model.libraryCriteria.query = query
        shown = 60
        Task { await load() }
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        do {
            let titles = try Title.readList(try await model.call(model.libraryCriteria.path, ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            state = .loaded(titles)
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }

    static func caption(_ t: Title) -> String {
        [
            t.year > 0 ? String(t.year) : nil,
            t.isSeries ? "Series" : "Film",
            t.isSeries ? nil : (t.isPlayable ? nil : "Unavailable"),
            t.completed ? "Watched" : (t.position > 0 ? "Resume at \(Clock.label(t.position))" : nil),
        ].compactMap { $0 }.joined(separator: " · ")
    }
}

struct TitleView: View {
    @Environment(AppModel.self) private var model
    let titleId: String
    @State private var state: Load<(Title, MediaVersionList?)> = .loading

    var body: some View {
        Page(title: "Title", showsMenu: true) {
            switch state {
            case .loading: LoadingView(what: "title details")
            case let .failed(message): FailureView(message: message) { Task { await load() } }
            case let .loaded((title, list)):
                Text(title.name).font(.title.bold())
                Text([title.year > 0 ? String(title.year) : nil, title.isSeries ? "Series" : "Film", title.ageRating.map { "Age \($0)+" },
                      title.genres.isEmpty ? nil : title.genres.joined(separator: ", "), title.resolution].compactMap { $0 }
                        .joined(separator: " · "))
                    .font(.footnote).foregroundStyle(.secondary)
                if !title.overview.isEmpty { Text(title.overview) }
                if title.isSeries {
                    SeriesBody(title: title)
                } else if !title.isPlayable {
                    Text("No playable file is available for this film right now. It may be missing, unreadable or not acquired yet.")
                } else if let list {
                    PlayButtons(title: title, episode: nil, list: list)
                }
            }
        }
        .task(id: model.generation) { await load() }
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        do {
            guard let object = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket).objectValue else {
                throw LanternError.unreadable
            }
            let title = try Title.read(object)
            var list: MediaVersionList?
            if !title.isSeries, title.isPlayable {
                list = try MediaVersionList.read(try await model.call("media-versions/\(URIEncoding.component(title.id))", ticket: ticket))
            }
            guard model.isCurrent(ticket) else { return }
            state = .loaded((title, list))
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}

struct SeriesBody: View {
    @Environment(AppModel.self) private var model
    let title: Title

    static func caption(_ e: Episode) -> String {
        [
            "S\(e.season) E\(e.number)", e.name,
            !e.isPlayable ? "Unavailable" : e.completed ? "Watched" : e.position > 0 ? "Resume at \(Clock.label(e.position))"
                : e.duration > 0 ? Clock.label(e.duration) : nil,
        ].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        if let next = title.playEpisodeId.flatMap({ id in title.episodes.first { $0.id == id } }), next.isPlayable {
            RowButton(title: (next.position > 0 && !next.completed ? "Continue · " : "Next · ") + Self.caption(next)) {
                model.go(.episode(titleId: title.id, episodeId: next.id))
            }
        }
        if title.seasons.isEmpty, title.episodes.isEmpty { Text("No seasons are known for this series yet.") }
        let numbers = Array(Set(title.seasons.map(\.number) + title.episodes.map(\.season)))
            .sorted { ($0 == 0 ? Int.max : $0) < ($1 == 0 ? Int.max : $1) }
        ForEach(numbers, id: \.self) { number in
            let season = title.seasons.first { $0.number == number }
            let episodes = title.episodes.filter { $0.season == number }.sorted { $0.number < $1.number }
            Text(season.flatMap { $0.name.isEmpty ? nil : $0.name } ?? (number == 0 ? "Specials" : "Season \(number)"))
                .font(.headline).foregroundStyle(.tint)
            if let season, !season.loaded, episodes.isEmpty {
                Text("The episode list for this season is not loaded on the server yet.").font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(episodes) { episode in
                RowButton(title: Self.caption(episode)) { model.go(.episode(titleId: title.id, episodeId: episode.id)) }
            }
        }
    }
}

struct EpisodeView: View {
    @Environment(AppModel.self) private var model
    let titleId: String
    let episodeId: String
    @State private var state: Load<(Title, Episode, MediaVersionList?)> = .loading

    var body: some View {
        Page(title: "Episode", showsMenu: true) {
            switch state {
            case .loading: LoadingView(what: "the episode")
            case let .failed(message): FailureView(message: message) { Task { await load() } }
            case let .loaded((title, episode, list)):
                Text("\(title.name) · S\(episode.season) E\(episode.number)").font(.title2.bold())
                Text(episode.name)
                if let list {
                    PlayButtons(title: title, episode: episode, list: list)
                } else {
                    Text("This episode has no playable file right now. Lantern does not skip to another episode automatically.")
                }
            }
        }
        .task(id: model.generation) { await load() }
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        do {
            guard let object = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket).objectValue else {
                throw LanternError.unreadable
            }
            let title = try Title.read(object)
            guard let episode = title.episodes.first(where: { $0.id == episodeId }) else {
                throw LanternError.refused("This episode is no longer listed for this series.")
            }
            var list: MediaVersionList?
            if episode.isPlayable {
                list = try MediaVersionList.read(try await model.call(
                    "media-versions/\(URIEncoding.component(title.id))?episode=\(URIEncoding.component(episode.id))", ticket: ticket
                ))
            }
            guard model.isCurrent(ticket) else { return }
            state = .loaded((title, episode, list))
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}

struct PlayButtons: View {
    @Environment(AppModel.self) private var model
    let title: Title
    let episode: Episode?
    let list: MediaVersionList

    var body: some View {
        if let chosen = list.preferred, !list.versions.isEmpty {
            if list.selectionUnavailable {
                Text("The version you last watched is no longer available. Lantern will play the default version.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            let resume = chosen.resumePoint
            if resume > 0 {
                Button("Resume at \(Clock.label(resume))") { play(chosen, at: resume) }.accessibilityIdentifier("resume")
                Button("Play from the beginning") { play(chosen, at: 0) }
            } else {
                Button("Play") { play(chosen, at: 0) }.accessibilityIdentifier("play")
            }
            Text(chosen.summary).font(.footnote).foregroundStyle(.secondary)
            if chosen.isRange {
                Text("This episode plays from a reviewed range of a combined file, in Auto only.").font(.footnote).foregroundStyle(.secondary)
            }
            if chosen.isParts { Text(Parts.modeReason).font(.footnote).foregroundStyle(.secondary) }
            if list.versions.count > 1 {
                Button("Choose version (\(list.versions.count))") { model.go(.versions(titleId: title.id, episodeId: episode?.id)) }
            }
        } else {
            Text(episode == nil ? "No playable version is available for this film right now." : "This episode has no playable file right now.")
        }
    }

    private func play(_ version: MediaVersion, at start: Double) {
        model.go(.preparing(.vod(VodTarget(title: title, episode: episode, version: version, list: list, start: start, options: VodOptions()))))
    }
}

struct VersionsView: View {
    @Environment(AppModel.self) private var model
    let titleId: String
    let episodeId: String?
    @State private var state: Load<(Title, Episode?, MediaVersionList)> = .loading

    var body: some View {
        Page(title: "Choose version", showsMenu: true) {
            Text("Different editions can have different running times and timing. Each version keeps its own position.")
            switch state {
            case .loading: LoadingView(what: "versions")
            case let .failed(message): FailureView(message: message) { Task { await load() } }
            case let .loaded((title, episode, list)):
                ForEach(Array(list.versions.enumerated()), id: \.offset) { _, version in
                    let start = version.resumePoint
                    RowButton(title: version.summary,
                              caption: [start > 0 ? "Resume at \(Clock.label(start))" : "Start", version.selected ? "Last watched" : nil,
                                        version.note].compactMap { $0 }.joined(separator: " · "))
                    {
                        model.go(.preparing(.vod(VodTarget(title: title, episode: episode, version: version, list: list, start: start,
                                                           options: VodOptions()))))
                    }
                }
            }
        }
        .task(id: model.generation) { await load() }
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        do {
            guard let object = try await model.call("titles/\(URIEncoding.component(titleId))", ticket: ticket).objectValue else {
                throw LanternError.unreadable
            }
            let title = try Title.read(object)
            let episode = episodeId.flatMap { id in title.episodes.first { $0.id == id } }
            var path = "media-versions/\(URIEncoding.component(title.id))"
            if let episode { path += "?episode=\(URIEncoding.component(episode.id))" }
            let list = try MediaVersionList.read(try await model.call(path, ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            state = .loaded((title, episode, list))
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}
