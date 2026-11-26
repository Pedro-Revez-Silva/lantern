import LanternCore
import SwiftUI

struct ChannelsView: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""
    @State private var state: Load<TvGuide> = .loading

    var body: some View {
        Page(title: "Live TV", showsMenu: true) {
            TextField("Search channels", text: $query)
                .autocorrectionDisabled()
                #if os(iOS)
                .textFieldStyle(.roundedBorder)
                #endif
                .onSubmit { Task { await load() } }
            switch state {
            case .loading: LoadingView(what: "channels")
            case let .failed(message): FailureView(message: message) { Task { await load() } }
            case let .loaded(guide):
                if let warning = guide.warning { Text(warning).font(.footnote).foregroundStyle(.secondary) }
                if guide.channels.isEmpty { Text("No channels match.") }
                ForEach(guide.channels) { channel in
                    RowButton(title: channel.number > 0 ? "\(channel.number) · \(channel.name)" : channel.name,
                              caption: ChannelView.nowNext(channel)) { model.go(.channel(channelId: channel.id, notice: nil)) }
                }
            }
        }
        .task(id: model.generation) { await load() }
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        let q = query.trimmingCharacters(in: .whitespaces)
        do {
            let guide = try TvGuide.read(try await model.call("tv?limit=100" + (q.isEmpty ? "" : "&q=\(URIEncoding.component(q))"), ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            state = .loaded(guide)
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}

struct ChannelView: View {
    @Environment(AppModel.self) private var model
    let channelId: String
    let notice: String?
    @State private var state: Load<TvChannel> = .loading
    @State private var catchup: Load<CatchupPage>?
    @State private var programmes: [CatchupProgramme] = []
    @State private var next: String?

    static func nowNext(_ channel: TvChannel) -> String {
        [
            channel.now.map { $0.restricted ? "Now: Restricted for this profile" : "Now: \($0.title)" },
            channel.next.map { $0.restricted ? "Next: Restricted for this profile" : "Next: \($0.title)" },
            channel.available ? nil : "Unavailable",
        ].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Page(title: "Channel", showsMenu: true, notice: notice) {
            switch state {
            case .loading: LoadingView(what: "the channel")
            case let .failed(message): FailureView(message: message) { Task { await load() } }
            case let .loaded(channel):
                Text(channel.name).font(.title.bold())
                Text(Self.nowNext(channel)).foregroundStyle(.secondary)
                if channel.available, channel.playbackAllowed {
                    Button("Watch live") { model.go(.preparing(.live(channel: channel))) }.accessibilityIdentifier("watch-live")
                    Text(LiveLease.pauseUnavailable).font(.footnote).foregroundStyle(.secondary)
                } else {
                    Text("This programme is not available for this profile right now.")
                }
                catchupSection(channel)
            }
        }
        .task(id: model.generation) { await load() }
    }

    @ViewBuilder
    private func catchupSection(_ channel: TvChannel) -> some View {
        switch catchup {
        case nil: EmptyView()
        case .loading?: LoadingView(what: "past programmes")
        case let .failed(message)?: Text(message).font(.footnote).foregroundStyle(.secondary)
        case let .loaded(page)?:
            Text("Past programmes").font(.headline)
            if !page.status.available {
                Text(page.status.message ?? "Catch-up is not available for this channel.").font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(programmes) { programme in
                if programme.playable, !programme.restricted {
                    RowButton(title: programme.title, caption: ISO8601.parse(programme.start)?.formatted(date: .abbreviated, time: .shortened)) {
                        model.go(.preparing(.catchup(channel: channel, programme: programme)))
                    }
                } else {
                    VStack(alignment: .leading) {
                        Text(programme.restricted ? "Restricted programme" : programme.title)
                        Text(programme.message ?? "Not available").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            if let next {
                Button("Older programmes") { Task { await loadCatchup(channel, cursor: next) } }
            }
            Text(Catchup.unverified).font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func load() async {
        state = .loading
        catchup = nil
        let ticket = model.ticket
        do {
            let channel = try TvChannel.read(try await model.call("tv/channel/\(URIEncoding.component(channelId))", ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            state = .loaded(channel)
            await loadCatchup(channel, cursor: nil)
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }

    private func loadCatchup(_ channel: TvChannel, cursor: String?) async {
        let ticket = model.ticket
        if cursor == nil { catchup = .loading }
        var path = "tv/catchup/\(URIEncoding.component(channel.id))"
        if let cursor { path += "?cursor=\(URIEncoding.component(cursor))" }
        do {
            let page = try CatchupPage.read(try await model.call(path, ticket: ticket), channelId: channel.id)
            guard model.isCurrent(ticket) else { return }
            programmes = cursor == nil ? page.programmes : programmes + page.programmes
            next = page.next
            catchup = .loaded(page)
        } catch let error as LanternError where error.status == 404 {
            // An older server without catch-up: nothing to show.
            if model.isCurrent(ticket) { catchup = nil }
        } catch {
            if model.isCurrent(ticket) { catchup = .failed(LanternError.text(error)) }
        }
    }
}

struct RecordingsView: View {
    @Environment(AppModel.self) private var model
    @State private var state: Load<Recordings> = .loading
    @State private var items: [Recording] = []
    @State private var cursor: String?

    var body: some View {
        Page(title: "Recordings", showsMenu: true) {
            switch state {
            case .loading: LoadingView(what: "recordings")
            case let .failed(message): FailureView(message: message) { Task { await load(nil) } }
            case let .loaded(page):
                if !page.configured { Text("Recordings are not set up on this server.") }
                if items.isEmpty, page.configured { Text("No recordings yet.") }
                ForEach(items) { recording in
                    RowButton(title: recording.restricted ? "Restricted recording" : recording.title,
                              caption: RecordingView.caption(recording)) { model.go(.recording(recordingId: recording.id)) }
                }
                if let cursor { Button("Older recordings") { Task { await load(cursor) } } }
            }
        }
        .task(id: model.generation) { await load(nil) }
    }

    private func load(_ from: String?) async {
        if from == nil { state = .loading }
        let ticket = model.ticket
        var path = "recordings?limit=50"
        if let from { path += "&cursor=\(URIEncoding.component(from))" }
        do {
            let page = try Recordings.read(try await model.call(path, ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            items = from == nil ? page.items : items + page.items
            cursor = page.more ? page.nextCursor : nil
            state = .loaded(page)
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}

struct RecordingView: View {
    @Environment(AppModel.self) private var model
    let recordingId: String
    @State private var state: Load<Recording> = .loading

    static func caption(_ r: Recording) -> String {
        [
            r.channelName.isEmpty ? nil : r.channelName,
            Date(timeIntervalSince1970: r.startsAt / 1000).formatted(date: .abbreviated, time: .shortened),
            r.available ? (r.completed ? "Watched" : r.position > 0 ? "Resume at \(Clock.label(r.position))" : nil) : (r.message.isEmpty ? r.state : r.message),
        ].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Page(title: "Recording", showsMenu: true) {
            switch state {
            case .loading: LoadingView(what: "the recording")
            case let .failed(message): FailureView(message: message) { Task { await load() } }
            case let .loaded(recording):
                Text(recording.restricted ? "Restricted recording" : recording.title).font(.title.bold())
                if !recording.restricted, !recording.description.isEmpty { Text(recording.description) }
                Text(Self.caption(recording)).font(.footnote).foregroundStyle(.secondary)
                if recording.viewerMode == .unsupported {
                    Text(RecordingViewers.unsupported)
                } else if recording.available, !recording.restricted {
                    if recording.position > 0, !recording.completed {
                        Button("Resume at \(Clock.label(recording.position))") {
                            model.go(.preparing(.recording(recording: recording, start: recording.position)))
                        }
                        Button("Play from the beginning") { model.go(.preparing(.recording(recording: recording, start: 0))) }
                    } else {
                        Button("Play") { model.go(.preparing(.recording(recording: recording, start: 0))) }
                            .accessibilityIdentifier("play-recording")
                    }
                } else {
                    Text("This recording cannot be played right now.")
                }
            }
        }
        .task(id: model.generation) { await load() }
    }

    private func load() async {
        state = .loading
        let ticket = model.ticket
        do {
            let recording = try Recording.read(try await model.call("recordings/\(URIEncoding.component(recordingId))", ticket: ticket))
            guard model.isCurrent(ticket) else { return }
            state = .loaded(recording)
        } catch {
            guard model.isCurrent(ticket) else { return }
            state = .failed(LanternError.text(error))
        }
    }
}
