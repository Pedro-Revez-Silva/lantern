import Foundation
@testable import LanternCore
import XCTest
#if canImport(Network)
import Network
#endif

/// Pure relay pieces: reference resolution, playlist rewriting, request heads, handle table.
final class RelayPureTests: XCTestCase {
    let origin = try! ServerOrigin.parse("https://lantern.example.net:8443", allowLocalCleartext: false).get()
    let base = "/api/playback/\(String(repeating: "d", count: 32))/master.m3u8?profile=p1"

    func testResolutionKeepsReferencesOnTheExactOriginAndPath() {
        XCTAssertEqual(RelayResolve.resolve("level/1.m3u8?profile=p1", base: base, origin: origin),
                       "/api/playback/\(String(repeating: "d", count: 32))/level/1.m3u8?profile=p1")
        let level = "/api/playback/\(String(repeating: "d", count: 32))/level/1.m3u8?profile=p1"
        XCTAssertEqual(RelayResolve.resolve("../segment/1/0.ts?profile=p1", base: level, origin: origin),
                       "/api/playback/\(String(repeating: "d", count: 32))/segment/1/0.ts?profile=p1")
        XCTAssertEqual(RelayResolve.resolve("https://lantern.example.net:8443/api/tv/stream/a?session=1", base: base, origin: origin),
                       "/api/tv/stream/a?session=1")
        for refused in [
            "https://lantern.example.net/api/x", // another port
            "http://lantern.example.net:8443/api/x", // another scheme
            "https://evil.example/api/x", // another host
            "//evil.example/api/x", // scheme-relative
            "https://user:pw@lantern.example.net:8443/api/x", // userinfo
            "../../../../etc/passwd", // escapes /api/
            "/api/x/%2e%2e/y", "/api/x/%2F", "/api/x\\y", "/api/x#frag", "data:text/plain,x", "skd://key", "/other/path",
        ] {
            XCTAssertNil(RelayResolve.resolve(refused, base: base, origin: origin), refused)
        }
    }

    func rewrite(_ text: String, base: String? = nil, prefixes: [String]? = nil) throws -> (String, RelayTable) {
        var table = RelayTable(prefixes: prefixes ?? ["/api/playback/\(String(repeating: "d", count: 32))/"])
        var n = 0
        table = RelayTable(prefixes: table.prefixes) {
            n += 1
            return String(format: "%032x", n)
        }
        let data = try PlaylistRewriter.rewrite(Data(text.utf8), base: base ?? self.base, origin: origin) { upstream, kind in
            let registered = try table.handle(for: upstream, kind: kind)
            return "http://127.0.0.1:9/c/cap/h/\(registered.handle).\(registered.entry.ext)"
        }
        return (String(data: data, encoding: .utf8)!, table)
    }

    func testVodMasterAndLevelAreRewrittenToHandles() throws {
        let (master, table) = try rewrite("""
        #EXTM3U
        #EXT-X-VERSION:3
        #EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"
        level/360.m3u8?profile=p1
        """)
        XCTAssertFalse(master.contains("level/360"))
        XCTAssertTrue(master.contains("CODECS=\"avc1.64001e,mp4a.40.2\""), "quoted commas survive")
        XCTAssertEqual(table.count, 1)
        XCTAssertEqual(table.entry(String(format: "%032x", 1))?.kind, .playlist)
        let (level, levelTable) = try rewrite("""
        #EXTM3U
        #EXT-X-TARGETDURATION:6
        #EXTINF:6.000000,
        ../segment/360/0.ts?profile=p1
        #EXT-X-ENDLIST
        """, base: "/api/playback/\(String(repeating: "d", count: 32))/level/360.m3u8?profile=p1")
        XCTAssertTrue(level.contains("#EXTINF:6.000000,"))
        XCTAssertEqual(levelTable.entry(String(format: "%032x", 1)),
                       RelayTable.Entry(upstream: "/api/playback/\(String(repeating: "d", count: 32))/segment/360/0.ts?profile=p1", kind: .media, ext: "ts"))
    }

    func testEveryUriBearingTagIsRewritten() throws {
        let recording = "/api/recordings/r1/"
        let (text, table) = try rewrite("""
        #EXTM3U
        #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="track/a1"
        #EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="track/i1"
        #EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"
        track/v1
        """, base: "/api/recordings/r1/master.m3u8?profile=p", prefixes: [recording])
        XCTAssertEqual(table.count, 3)
        XCTAssertFalse(text.contains("track/"))
        let (media, mediaTable) = try rewrite("""
        #EXTM3U
        #EXT-X-KEY:METHOD=AES-128,URI="/api/recordings/r1/asset/k?profile=p",IV=0x01
        #EXT-X-MAP:URI="/api/recordings/r1/asset/init?profile=p"
        #EXTINF:4,
        /api/recordings/r1/asset/s1?profile=p
        #EXT-X-KEY:METHOD=NONE
        """, base: "/api/recordings/r1/track/v1", prefixes: [recording])
        XCTAssertEqual(mediaTable.count, 3)
        XCTAssertTrue(media.contains("IV=0x01"))
        XCTAssertTrue(media.contains("#EXT-X-KEY:METHOD=NONE"))
    }

    func testUnsupportedOrOutsideLayoutsAreRefusedWhole() {
        let cases: [(String, RelayRefusal)] = [
            ("#EXTM3U\n#EXT-X-DEFINE:NAME=\"x\",VALUE=\"y\"\n", .unsupported("playlist variables")),
            ("#EXTM3U\n#EXT-X-CONTENT-STEERING:SERVER-URI=\"https://evil.example/s\"\n", .unsupported("content steering")),
            ("#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://k\"\n", .unsupported("this encryption method")),
            ("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\",KEYFORMAT=\"com.apple.streamingkeydelivery\"\n", .unsupported("this key format")),
            ("#EXTM3U\n#EXTINF:4,\nhttps://evil.example/a.ts\n", .outside),
            ("#EXTM3U\n#EXTINF:4,\n/api/recordings/other/a.ts\n", .outside),
            ("#EXTM3U\n#EXTINF:4,\nseg{$x}.ts\n", .unsupported("playlist variables")),
            ("not a playlist", .malformed),
        ]
        for (text, expected) in cases {
            XCTAssertThrowsError(try rewrite(text), text) { error in XCTAssertEqual(error as? RelayRefusal, expected, text) }
        }
    }

    func testRequestHeadsAreBoundedAndExact() throws {
        let cap = String(repeating: "a", count: 32), handle = String(repeating: "b", count: 32)
        func head(_ text: String) -> [UInt8] { Array(text.utf8) }
        let ok = try RelayRequest.parse(head("GET /c/\(cap)/h/\(handle).ts HTTP/1.1\r\nHost: 127.0.0.1:5\r\nRange: bytes=0-99\r\n\r\n"))
        XCTAssertEqual(ok, RelayRequest(method: "GET", capability: cap, handle: handle, host: "127.0.0.1:5", range: "bytes=0-99"))
        XCTAssertThrowsError(try RelayRequest.parse(head("POST /c/\(cap)/h/\(handle) HTTP/1.1\r\nHost: h\r\n\r\n")))
        XCTAssertThrowsError(try RelayRequest.parse(head("GET /c/\(cap)/h/\(handle) HTTP/1.1\r\nHost: h\r\nContent-Length: 3\r\n\r\n")))
        XCTAssertThrowsError(try RelayRequest.parse(head("GET /c/\(cap)/h/\(handle) HTTP/1.1\r\nHost: h\r\nHost: i\r\n\r\n")))
        XCTAssertThrowsError(try RelayRequest.parse(head("GET /c/\(cap)/h/\(handle) HTTP/1.1\r\n\r\n")), "Host is required")
        XCTAssertThrowsError(try RelayRequest.parse(head("GET /api/playback/x HTTP/1.1\r\nHost: h\r\n\r\n")), "only handle targets")
        XCTAssertThrowsError(try RelayRequest.parse(head("GET /c/\(cap)/h/../x HTTP/1.1\r\nHost: h\r\n\r\n")))
        XCTAssertThrowsError(try RelayRequest.parse(head("GET /c/\(cap)/h/\(handle) HTTP/1.1\r\nHost: h\r\n\r\nGET / HTTP/1.1\r\n\r\n")),
                             "no pipelining")
        XCTAssertThrowsError(try RelayRequest.parse(Array(repeating: UInt8(ascii: "a"), count: RelayRequest.maxHead + 1))) { error in
            XCTAssertEqual(error as? RelayRequest.Problem, .tooLarge)
        }
        for range in ["bytes=0-", "bytes=5-10", "bytes=-500"] { XCTAssertTrue(RelayRequest.validRange(range), range) }
        for range in ["bytes=10-5", "bytes=0-1,5-6", "bytes=-0", "items=0-1", "bytes=a-b", "bytes=-"] {
            XCTAssertFalse(RelayRequest.validRange(range), range)
        }
    }

    func testTableAdmitsOnlyPrefixedPathsAndIsBounded() throws {
        var table = RelayTable(prefixes: ["/api/tv/catchup/stream/abc"], capacity: 2)
        XCTAssertNoThrow(try table.handle(for: "/api/tv/catchup/stream/abc?profile=p", kind: .playlist))
        XCTAssertNoThrow(try table.handle(for: "/api/tv/catchup/stream/abc/seg?x=1", kind: .media))
        XCTAssertThrowsError(try table.handle(for: "/api/tv/catchup/stream/abcd", kind: .media), "a sibling prefix is outside")
        XCTAssertThrowsError(try table.handle(for: "/api/tv/catchup/stream/abc/other", kind: .media)) { error in
            XCTAssertEqual(error as? RelayRefusal, .capacity)
        }
        XCTAssertThrowsError(try table.handle(for: "/api/tv/catchup/stream/abc?profile=p", kind: .media), "one kind per resource")
        let first = try table.handle(for: "/api/tv/catchup/stream/abc?profile=p", kind: .playlist)
        XCTAssertEqual(first.handle.count, 32, "re-registration returns the same handle")
        XCTAssertEqual(RelayTable.randomToken().count, 32)
        XCTAssertNotEqual(RelayTable.randomToken(), RelayTable.randomToken())
    }
}

#if canImport(Network)
/// The real loopback listener with a stubbed upstream (URLProtocol) and a raw TCP client.
final class LoopbackRelayTests: XCTestCase {
    let origin = try! ServerOrigin.parse("https://lantern.example.net", allowLocalCleartext: false).get()
    let session = String(repeating: "d", count: 32)
    let token = String(repeating: "e", count: 64)
    let profile = String(repeating: "f", count: 32)

    override func setUp() {
        StubUpstream.reset()
    }

    func makeRelay() async throws -> (LoopbackRelay, UInt16) {
        let configuration = StrictSession.configuration()
        configuration.protocolClasses = [StubUpstream.self]
        let relay = LoopbackRelay(origin: origin, credentials: .init(deviceToken: token, profileId: profile),
                                  prefixes: ["/api/playback/\(session)/"], configuration: configuration)
        let port = try await relay.start()
        return (relay, port)
    }

    func testPlaylistsAndMediaFlowOnlyThroughAdmittedHandles() async throws {
        let base = "/api/playback/\(session)/"
        StubUpstream.routes = [
            base + "master.m3u8?profile=p": (200, "application/vnd.apple.mpegurl",
                                             Data("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlevel/1.m3u8?profile=p\n".utf8)),
            base + "level/1.m3u8?profile=p": (200, "application/vnd.apple.mpegurl",
                                              Data("#EXTM3U\n#EXTINF:4,\n../segment/1/0.ts?profile=p\n#EXT-X-ENDLIST\n".utf8)),
            base + "segment/1/0.ts?profile=p": (200, "video/mp2t", Data(repeating: 0x47, count: 188 * 100)),
        ]
        let (relay, port) = try await makeRelay()
        defer { relay.stop() }
        let root = try relay.admitRoot(base + "master.m3u8?profile=p", kind: .playlist)
        XCTAssertEqual(root.host, "127.0.0.1")
        XCTAssertFalse(root.absoluteString.contains(token), "the credential never appears in an AVPlayer URL")
        let master = try await RawClient.get(port: port, path: root.path)
        XCTAssertEqual(master.status, 200)
        let child = try XCTUnwrap(String(data: master.body, encoding: .utf8)?.split(separator: "\n").last.map(String.init))
        let level = try await RawClient.get(port: port, path: URL(string: child)!.path)
        XCTAssertEqual(level.status, 200)
        let segmentURL = try XCTUnwrap(String(data: level.body, encoding: .utf8)?.split(separator: "\n").first { $0.hasPrefix("http://") })
        let segment = try await RawClient.get(port: port, path: URL(string: String(segmentURL))!.path)
        XCTAssertEqual(segment.status, 200)
        XCTAssertEqual(segment.body.count, 188 * 100)
        XCTAssertFalse(String(decoding: master.head + level.head + segment.head, as: UTF8.self).contains(token))
        for request in StubUpstream.requests {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "LanternDevice \(token)")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Lantern-Profile"), profile)
            XCTAssertEqual(request.url?.host, "lantern.example.net")
        }
        XCTAssertEqual(StubUpstream.requests.compactMap { $0.url?.path }, [base + "master.m3u8", base + "level/1.m3u8", base + "segment/1/0.ts"])
    }

    func testGuessedStaleOrForeignRequestsGetNothing() async throws {
        let base = "/api/playback/\(session)/"
        StubUpstream.routes = [base + "original?profile=p": (200, "video/mp4", Data(count: 10))]
        let (relay, port) = try await makeRelay()
        let root = try relay.admitRoot(base + "original?profile=p", kind: .media)
        let parts = root.path.split(separator: "/")
        let guessed = "/c/\(parts[1])/h/\(String(repeating: "0", count: 32))"
        let foreign = "/c/\(String(repeating: "0", count: 32))/h/\(parts[3])"
        let (guessedReply, foreignReply) = (try await RawClient.get(port: port, path: guessed), try await RawClient.get(port: port, path: foreign))
        XCTAssertEqual(guessedReply.status, 404)
        XCTAssertEqual(foreignReply.status, 404)
        let wrongHost = try await RawClient.send(port: port, "GET \(root.path) HTTP/1.1\r\nHost: evil.example\r\n\r\n")
        XCTAssertEqual(wrongHost.status, 421)
        let post = try await RawClient.send(port: port, "POST \(root.path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n")
        XCTAssertEqual(post.status, 400)
        XCTAssertTrue(StubUpstream.requests.isEmpty, "nothing reached upstream")
        XCTAssertThrowsError(try relay.admitRoot("/api/playback/other/original", kind: .media), "outside this attempt")
        relay.stop()
        let after = try? await RawClient.get(port: port, path: root.path)
        XCTAssertNotEqual(after?.status, 200, "a stopped relay serves nothing")
    }

    func testRedirectsAndOtherOriginReferencesGetNoMedia() async throws {
        let base = "/api/playback/\(session)/"
        StubUpstream.routes = [
            base + "remux.mp4?profile=p": (302, "text/plain", Data("moved".utf8)),
            base + "master.m3u8?profile=p": (200, "application/vnd.apple.mpegurl",
                                             Data("#EXTM3U\n#EXTINF:4,\nhttps://lantern.example.net:444/api/playback/\(session)/x.ts\n".utf8)),
        ]
        let (relay, port) = try await makeRelay()
        defer { relay.stop() }
        let redirected = try await RawClient.get(port: port, path: try relay.admitRoot(base + "remux.mp4?profile=p", kind: .media).path)
        XCTAssertEqual(redirected.status, 502)
        XCTAssertTrue(redirected.body.isEmpty)
        let refused = try await RawClient.get(port: port, path: try relay.admitRoot(base + "master.m3u8?profile=p", kind: .playlist).path)
        XCTAssertEqual(refused.status, 502)
        XCTAssertFalse(StubUpstream.requests.contains { $0.url?.port == 444 })
    }

    func testRangesArePassedThrough() async throws {
        let base = "/api/playback/\(session)/"
        StubUpstream.routes = [base + "original?profile=p": (206, "video/mp4", Data([1, 2, 3, 4]))]
        let (relay, port) = try await makeRelay()
        defer { relay.stop() }
        let path = try relay.admitRoot(base + "original?profile=p", kind: .media).path
        let reply = try await RawClient.send(port: port, "GET \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nRange: bytes=0-3\r\n\r\n")
        XCTAssertEqual(reply.status, 206)
        XCTAssertEqual(StubUpstream.requests.last?.value(forHTTPHeaderField: "Range"), "bytes=0-3")
    }

    /// The listener is bound to 127.0.0.1 on the loopback interface: another local address gets no answer.
    func testNonLoopbackAddressCannotReachTheListener() async throws {
        guard let lan = RawClient.firstNonLoopbackIPv4() else { throw XCTSkip("No non-loopback IPv4 address on this host.") }
        let (relay, port) = try await makeRelay()
        defer { relay.stop() }
        let reply = try? await RawClient.send(host: lan, port: port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n", timeout: 2)
        XCTAssertNil(reply, "connection to \(lan) must fail")
    }
}

/// Upstream stand-in for the relay's URLSession (no network).
final class StubUpstream: URLProtocol {
    static let lock = NSLock()
    static var routes: [String: (Int, String, Data)] = [:]
    static var _requests: [URLRequest] = []

    static var requests: [URLRequest] { lock.lock(); defer { lock.unlock() }; return _requests }

    static func reset() {
        lock.lock()
        routes = [:]
        _requests = []
        lock.unlock()
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.lock()
        Self._requests.append(request)
        let key = (request.url?.path ?? "") + (request.url?.query.map { "?" + $0 } ?? "")
        let route = Self.routes[key]
        Self.lock.unlock()
        let (status, type, body) = route ?? (404, "text/plain", Data())
        var headers = ["Content-Type": type, "Content-Length": String(body.count)]
        if status == 302 { headers["Location"] = "https://elsewhere.example/x" }
        if status == 206 { headers["Content-Range"] = "bytes 0-\(body.count - 1)/100" }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// Minimal HTTP/1.1 client over a raw TCP connection (no ATS, exact bytes).
enum RawClient {
    struct Reply {
        let status: Int
        let head: Data
        let body: Data
    }

    static func get(port: UInt16, path: String) async throws -> Reply {
        try await send(port: port, "GET \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n")
    }

    static func send(host: String = "127.0.0.1", port: UInt16, _ text: String, timeout: TimeInterval = 5) async throws -> Reply {
        let connection = NWConnection(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        let queue = DispatchQueue(label: "raw-client")
        let data: Data = try await withCheckedThrowingContinuation { continuation in
            var buffer = Data()
            var done = false
            func finish(_ result: Result<Data, Error>) {
                guard !done else { return }
                done = true
                connection.cancel()
                continuation.resume(with: result)
            }
            func receive() {
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { chunk, _, complete, error in
                    if let chunk { buffer.append(chunk) }
                    if complete { return finish(.success(buffer)) }
                    if let error { return finish(.failure(error)) }
                    receive()
                }
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    connection.send(content: Data(text.utf8), completion: .contentProcessed { _ in receive() })
                case let .failed(error), let .waiting(error):
                    finish(.failure(error))
                default: break
                }
            }
            connection.start(queue: queue)
            queue.asyncAfter(deadline: .now() + timeout) { finish(.failure(URLError(.timedOut))) }
        }
        guard let split = data.range(of: Data("\r\n\r\n".utf8)),
              let line = String(data: data[..<split.lowerBound], encoding: .ascii)?.split(separator: "\r\n").first,
              let status = Int(line.split(separator: " ").dropFirst().first ?? "") else { throw URLError(.badServerResponse) }
        return Reply(status: status, head: data[..<split.upperBound], body: data[split.upperBound...])
    }

    static func firstNonLoopbackIPv4() -> String? {
        var pointer: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&pointer) == 0, let first = pointer else { return nil }
        defer { freeifaddrs(pointer) }
        var current: UnsafeMutablePointer<ifaddrs>? = first
        while let item = current {
            defer { current = item.pointee.ifa_next }
            guard let address = item.pointee.ifa_addr, address.pointee.sa_family == UInt8(AF_INET) else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                let text = String(cString: host)
                if !text.hasPrefix("127.") { return text }
            }
        }
        return nil
    }
}
#endif
