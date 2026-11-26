#if canImport(Network)
import Foundation
import Network

/// A bounded, per-playback-attempt HTTP relay on the loopback interface.
///
/// Why: AVPlayer has no supported way to attach Lantern's `Authorization`
/// header (Apple identifies `AVURLAssetHTTPHeaderFieldsKey` as unsupported),
/// cookies cannot pin a credential to an exact port, and a resource-loader
/// delegate cannot hand MPEG-TS HLS segment bodies to AVPlayer. The relay lets
/// AVPlayer fetch plain `http://127.0.0.1:<port>/c/<capability>/h/<handle>`
/// URLs while every upstream request is made by a strict ephemeral URLSession
/// to the exact Lantern origin and admitted `/api/` path with the device
/// credential, which never appears in an AVPlayer URL, listener log or response.
///
/// Boundaries:
/// - Listens only on 127.0.0.1 (`requiredLocalEndpoint`) over the loopback
///   interface (`requiredInterfaceType`), accepts local peers only, and
///   rechecks that each peer is 127.0.0.1.
/// - One random 128-bit capability per attempt and random 128-bit handles that
///   map only to resources this attempt admitted (the verified root plus URIs
///   found in playlists it fetched, resolved and admitted under its prefixes).
/// - Only bodiless `GET`/`HEAD`, one `bytes=` range, exact `Host`, bounded head,
///   bounded connection count, header deadline and playlist size.
/// - Upstream redirects are refused (no credential leaves the origin); a 3xx
///   becomes 502 with no body.
/// - Media streams with back-pressure: the upstream task is suspended while
///   more than `highWater` bytes wait to be written to AVPlayer.
/// - `stop()` cancels the listener, every connection and every upstream task.
///
/// This design is implemented from supported APIs but has not yet been proven
/// with AVPlayer on a device or simulator; see docs/apple.md.
public final class LoopbackRelay: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    public struct Credentials: Sendable {
        public let deviceToken: String
        public let profileId: String

        public init(deviceToken: String, profileId: String) {
            self.deviceToken = deviceToken
            self.profileId = profileId
        }
    }

    public enum RelayError: Error, Equatable {
        case listenerFailed
        case stopped
        case refused(RelayRefusal)
    }

    public let origin: ServerOrigin
    public let maxConnections: Int
    public let highWater: Int
    public let lowWater: Int
    public let headDeadline: TimeInterval
    private let credentials: Credentials
    private let queue = DispatchQueue(label: "lantern.relay")
    private let capability = RelayTable.randomToken()
    private var table: RelayTable
    private var listener: NWListener?
    private var port: UInt16 = 0
    private var stopped = false
    private var connections: [ObjectIdentifier: Exchange] = [:]
    private var transfers: [Int: Exchange] = [:]
    private var session: URLSession!

    private var refused = 0
    private var served = 0

    /// Counts for tests and diagnostics; never URLs, handles or credentials.
    public var refusedRequests: Int { queue.sync { refused } }
    public var servedPlaylists: Int { queue.sync { served } }

    public init(origin: ServerOrigin, credentials: Credentials, prefixes: [String], maxConnections: Int = 12,
                highWater: Int = 2 * 1024 * 1024, lowWater: Int = 512 * 1024, headDeadline: TimeInterval = 10,
                configuration: URLSessionConfiguration = StrictSession.configuration(requestTimeout: 30, resourceTimeout: 12 * 3600))
    {
        self.origin = origin
        self.credentials = credentials
        self.maxConnections = maxConnections
        self.highWater = highWater
        self.lowWater = lowWater
        self.headDeadline = headDeadline
        table = RelayTable(prefixes: prefixes)
        super.init()
        let operations = OperationQueue()
        operations.maxConcurrentOperationCount = 1
        operations.underlyingQueue = queue
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: operations)
    }

    /// Starts listening; returns the bound loopback port.
    public func start() async throws -> UInt16 {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        parameters.requiredInterfaceType = .loopback
        parameters.acceptLocalOnly = true
        parameters.includePeerToPeer = false
        parameters.allowLocalEndpointReuse = false
        let listener: NWListener
        do { listener = try NWListener(using: parameters) } catch { throw RelayError.listenerFailed }
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, Error>) in
            queue.async {
                guard !self.stopped else {
                    continuation.resume(throwing: RelayError.stopped)
                    return
                }
                self.listener = listener
                var resumed = false
                listener.stateUpdateHandler = { [weak self] state in
                    guard let self else { return }
                    switch state {
                    case .ready:
                        guard !resumed, let port = listener.port?.rawValue else { return }
                        resumed = true
                        self.port = port
                        continuation.resume(returning: port)
                    case .failed, .cancelled:
                        if !resumed {
                            resumed = true
                            continuation.resume(throwing: RelayError.listenerFailed)
                        }
                        self.stopLocked()
                    default:
                        break
                    }
                }
                listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
                listener.start(queue: self.queue)
            }
        }
    }

    /// The local URL for the attempt's verified root resource (an exact admitted `/api/` path).
    public func admitRoot(_ upstream: String, kind: RelayKind) throws -> URL {
        try queue.sync {
            guard !stopped, port != 0 else { throw RelayError.stopped }
            do {
                let registered = try table.handle(for: upstream, kind: kind)
                guard let url = URL(string: localURL(registered.handle, registered.entry)) else { throw RelayError.stopped }
                return url
            } catch let refusal as RelayRefusal {
                throw RelayError.refused(refusal)
            }
        }
    }

    /// Stops everything this relay owns. Idempotent and safe from any thread.
    public func stop() {
        queue.sync { stopLocked() }
    }

    public var isStopped: Bool { queue.sync { stopped } }
    public var mappedCount: Int { queue.sync { table.count } }

    private func stopLocked() {
        guard !stopped else { return }
        stopped = true
        listener?.stateUpdateHandler = nil
        listener?.newConnectionHandler = nil
        listener?.cancel()
        listener = nil
        for exchange in connections.values { exchange.finish() }
        connections.removeAll()
        transfers.removeAll()
        table.removeAll()
        session.invalidateAndCancel()
    }

    private func localURL(_ handle: String, _ entry: RelayTable.Entry) -> String {
        "http://127.0.0.1:\(port)/c/\(capability)/h/\(handle)" + (entry.ext.isEmpty ? "" : ".\(entry.ext)")
    }

    // MARK: connections

    private func accept(_ connection: NWConnection) {
        guard !stopped, connections.count < maxConnections, Self.isLoopbackPeer(connection.endpoint) else {
            refused += 1
            connection.cancel()
            return
        }
        let exchange = Exchange(relay: self, connection: connection)
        connections[ObjectIdentifier(exchange)] = exchange
        connection.stateUpdateHandler = { [weak self, weak exchange] state in
            guard let self, let exchange else { return }
            switch state {
            case .failed, .cancelled: self.forget(exchange)
            default: break
            }
        }
        connection.start(queue: queue)
        queue.asyncAfter(deadline: .now() + headDeadline) { [weak exchange] in
            guard let exchange, exchange.request == nil else { return }
            exchange.finish()
        }
        readHead(exchange)
    }

    static func isLoopbackPeer(_ endpoint: NWEndpoint) -> Bool {
        guard case let .hostPort(host, _) = endpoint else { return false }
        switch host {
        case let .ipv4(address): return address == .loopback
        default: return false
        }
    }

    private func readHead(_ exchange: Exchange) {
        exchange.connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self, weak exchange] data, _, isComplete, error in
            guard let self, let exchange, !exchange.finished else { return }
            if let data { exchange.head.append(contentsOf: data) }
            if error != nil {
                exchange.finish()
                return
            }
            do {
                let request = try RelayRequest.parse(exchange.head)
                exchange.request = request
                self.serve(exchange, request)
            } catch RelayRequest.Problem.incomplete {
                if isComplete { exchange.finish() } else { self.readHead(exchange) }
            } catch {
                self.refuse(exchange, status: (error as? RelayRequest.Problem) == .tooLarge ? 431 : 400)
            }
        }
    }

    private func refuse(_ exchange: Exchange, status: Int) {
        refused += 1
        exchange.respond(RelayResponse.empty(status: status))
    }

    private func serve(_ exchange: Exchange, _ request: RelayRequest) {
        guard request.host == "127.0.0.1:\(port)" else { return refuse(exchange, status: 421) }
        guard request.capability == capability, let entry = table.entry(request.handle) else { return refuse(exchange, status: 404) }
        guard let url = try? APIPath.url(entry.upstream, on: origin) else { return refuse(exchange, status: 404) }
        var upstream = URLRequest(url: url)
        upstream.httpMethod = entry.kind == .playlist ? "GET" : request.method
        upstream.httpShouldHandleCookies = false
        upstream.cachePolicy = .reloadIgnoringLocalCacheData
        for (name, value) in LanternHTTP.headers(profile: credentials.profileId, authorization: .device(credentials.deviceToken)) {
            upstream.setValue(value, forHTTPHeaderField: name)
        }
        if entry.kind == .media, let range = request.range { upstream.setValue(range, forHTTPHeaderField: "Range") }
        let task = session.dataTask(with: upstream)
        exchange.task = task
        exchange.entry = entry
        exchange.head = []
        transfers[task.taskIdentifier] = exchange
        // A peer that hangs up stops the upstream transfer.
        watchForClose(exchange)
        task.resume()
    }

    private func watchForClose(_ exchange: Exchange) {
        exchange.connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { [weak exchange] data, _, isComplete, error in
            guard let exchange, !exchange.finished else { return }
            // Any further byte (pipelining) or end-of-stream ends this exchange.
            if isComplete || error != nil || data != nil { exchange.finish() }
        }
    }

    private func forget(_ exchange: Exchange) {
        exchange.finish()
        discard(exchange)
    }

    /// Drops every reference this relay holds to a finished exchange.
    fileprivate func discard(_ exchange: Exchange) {
        connections.removeValue(forKey: ObjectIdentifier(exchange))
        transfers = transfers.filter { $0.value !== exchange }
    }

    // MARK: upstream (delegate callbacks arrive on `queue`)

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void)
    {
        completionHandler(nil)
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                           completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void)
    {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                           completionHandler: @escaping (URLSession.ResponseDisposition) -> Void)
    {
        guard let exchange = transfers[dataTask.taskIdentifier], !exchange.finished, let entry = exchange.entry,
              let http = response as? HTTPURLResponse, let url = http.url, origin.owns(url)
        else { return completionHandler(.cancel) }
        let status = http.statusCode
        if (300 ..< 400).contains(status) {
            exchange.respond(RelayResponse.empty(status: 502))
            return completionHandler(.cancel)
        }
        guard [200, 206, 416].contains(status) else {
            exchange.respond(RelayResponse.empty(status: status == 404 || status == 403 || status == 410 ? status : 502))
            return completionHandler(.cancel)
        }
        exchange.status = status
        if entry.kind == .playlist {
            if http.expectedContentLength > Int64(PlaylistRewriter.maxBytes) {
                exchange.respond(RelayResponse.empty(status: 502))
                return completionHandler(.cancel)
            }
            return completionHandler(.allow) // Buffered, rewritten and sent on completion.
        }
        var headers: [(String, String)] = []
        for name in RelayResponse.copiedHeaders {
            if let value = http.value(forHTTPHeaderField: name) { headers.append((name, value)) }
        }
        exchange.write(RelayResponse.head(status: status, headers: headers))
        if exchange.requestMethod == "HEAD" {
            exchange.close()
            return completionHandler(.cancel)
        }
        completionHandler(.allow)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let exchange = transfers[dataTask.taskIdentifier], !exchange.finished, let entry = exchange.entry else {
            dataTask.cancel()
            return
        }
        if entry.kind == .playlist {
            exchange.body.append(data)
            if exchange.body.count > PlaylistRewriter.maxBytes {
                exchange.respond(RelayResponse.empty(status: 502))
                dataTask.cancel()
            }
            return
        }
        exchange.write(data)
        if exchange.pending > highWater, !exchange.suspended {
            exchange.suspended = true
            dataTask.suspend()
        }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let exchange = transfers.removeValue(forKey: task.taskIdentifier), !exchange.finished else { return }
        guard error == nil, let entry = exchange.entry else {
            if exchange.headSent { exchange.finish() } else { exchange.respond(RelayResponse.empty(status: 502)) }
            return
        }
        if entry.kind == .media {
            exchange.close()
            return
        }
        // Playlist: rewrite every URI AVPlayer can follow, or refuse the whole playlist.
        do {
            let rewritten = try PlaylistRewriter.rewrite(exchange.body, base: entry.upstream, origin: origin) { upstream, kind in
                let registered = try table.handle(for: upstream, kind: kind)
                return localURL(registered.handle, registered.entry)
            }
            served += 1
            if exchange.requestMethod == "HEAD" {
                exchange.respond(RelayResponse.head(status: 200, headers: [
                    ("Content-Type", "application/vnd.apple.mpegurl"), ("Content-Length", String(rewritten.count)),
                ]))
            } else {
                exchange.respond(RelayResponse.head(status: 200, headers: [
                    ("Content-Type", "application/vnd.apple.mpegurl"), ("Content-Length", String(rewritten.count)),
                ]) + rewritten)
            }
        } catch {
            refused += 1
            exchange.respond(RelayResponse.empty(status: 502))
        }
    }

    fileprivate func resumeIfDrained(_ exchange: Exchange) {
        guard exchange.suspended, exchange.pending < lowWater, !exchange.finished, let task = exchange.task else { return }
        exchange.suspended = false
        task.resume()
    }

    /// One AVPlayer connection carrying one request (responses close the connection).
    final class Exchange {
        weak var relay: LoopbackRelay?
        let connection: NWConnection
        var head: [UInt8] = []
        var request: RelayRequest?
        var entry: RelayTable.Entry?
        var task: URLSessionDataTask?
        var body = Data()
        var status = 0
        var pending = 0
        var suspended = false
        var headSent = false
        var finished = false

        init(relay: LoopbackRelay, connection: NWConnection) {
            self.relay = relay
            self.connection = connection
        }

        var requestMethod: String { request?.method ?? "GET" }

        func write(_ data: Data) {
            guard !finished else { return }
            headSent = true
            pending += data.count
            connection.send(content: data, completion: .contentProcessed { [weak self] error in
                guard let self else { return }
                self.pending -= data.count
                if error != nil {
                    self.finish()
                    return
                }
                self.relay?.resumeIfDrained(self)
            })
        }

        /// Sends one complete response and closes.
        func respond(_ data: Data) {
            guard !finished else { return }
            write(data)
            close()
        }

        /// Ends the response after queued writes, then closes the connection.
        func close() {
            guard !finished else { return }
            let task = self.task
            self.task = nil
            connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
                self?.finish()
            })
            if let task, task.state == .running || task.state == .suspended {
                // HEAD or refusal: nothing more is wanted from upstream.
                if request?.method == "HEAD" || entry?.kind == .playlist { task.cancel() }
            }
        }

        /// Immediate teardown of the connection and its upstream transfer.
        func finish() {
            guard !finished else { return }
            finished = true
            task?.cancel()
            task = nil
            connection.stateUpdateHandler = nil
            connection.cancel()
            relay?.discard(self)
        }
    }
}
#endif
