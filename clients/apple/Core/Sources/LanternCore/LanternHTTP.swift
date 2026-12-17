import Foundation

/// Every failure a viewer may see. Messages never contain URLs, ids, tokens,
/// codes, PINs or raw server/transport text other than Lantern's own bounded,
/// viewer-safe `error` field.
public enum LanternError: Error, Equatable {
    /// A reply from Lantern itself with its safe viewer text and optional code.
    case api(status: Int, message: String, code: String?)
    /// The socket failed before a reply arrived. Never proves a credential invalid.
    case connection
    /// A reply that is not a readable Lantern answer (too large, malformed, wrong type).
    case unreadable
    /// The server answered with a redirect, which is never followed.
    case redirect
    /// Refused before sending: a target outside the configured origin's `/api/` paths.
    case outside
    /// A contract check refused the reply; the text is fixed viewer wording.
    case refused(String)
    /// The attempt that asked was abandoned (Back, profile switch, hidden app).
    case abandoned

    public var message: String {
        switch self {
        case let .api(_, message, _): return message
        case .connection: return "Cannot reach Lantern. Check the connection and try again."
        case .unreadable: return "Lantern sent a reply this app cannot read."
        case .redirect: return "Lantern refused a redirect from this server. Check the server address."
        case .outside: return "Lantern refused a resource outside this server."
        case let .refused(text): return text
        case .abandoned: return "This request was cancelled."
        }
    }

    public var status: Int? {
        if case let .api(status, _, _) = self { return status }
        return nil
    }

    public var code: String? {
        if case let .api(_, _, code) = self { return code }
        return nil
    }

    /// Network uncertainty: the server may or may not have acted.
    public var isUncertain: Bool {
        switch self {
        case .connection, .unreadable: return true
        default: return false
        }
    }
}

public enum LanternAuthorization: Equatable {
    case device(String)
    case pairing(String)
    case none

    var header: String? {
        switch self {
        case let .device(token): return "LanternDevice \(token)"
        case let .pairing(token): return "LanternPair \(token)"
        case .none: return nil
        }
    }
}

#if canImport(Darwin)
/// Refuses every redirect (including same-origin ones), keeps system TLS
/// verification, and never answers an authentication challenge with stored
/// credentials. Used by every credentialed session in this app.
public final class StrictSessionDelegate: NSObject, URLSessionTaskDelegate, URLSessionDataDelegate {
    public override init() {}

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
}

public enum StrictSession {
    /// Ephemeral configuration with no cookies, credential store, cache, or connectivity waiting.
    public static func configuration(requestTimeout: TimeInterval = 65, resourceTimeout: TimeInterval = 75) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCredentialStorage = nil
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = requestTimeout
        configuration.timeoutIntervalForResource = resourceTimeout
        configuration.httpMaximumConnectionsPerHost = 4
        configuration.tlsMinimumSupportedProtocolVersion = .TLSv12
        configuration.httpAdditionalHeaders = [:]
        return configuration
    }
}
#endif

/// What one request transports; injected so lifetimes are testable without a network.
public protocol LanternTransport: AnyObject, Sendable {
    /// One request with explicit authorization (pairing, bootstrap during pairing).
    func send(path: String, method: String, body: JSONValue?, profile: String?, authorization: LanternAuthorization) async throws -> JSONValue
    /// One request with this connection's device credential for the captured profile.
    func call(_ path: String, method: String, body: JSONValue?, profile: String?) async throws -> JSONValue
    func text(path: String, profile: String?) async throws -> String
}

struct DistributionEndpoint: Equatable, Sendable {
    static let metadataMaxBytes = 4096
    static let listMaxBytes = 16384

    let path: String
    let method: String
    let maxBytes: Int

    static func resolve(path: String, method: String, body: JSONValue?) -> DistributionEndpoint? {
        let upper = method.uppercased()
        let absolute: String
        if path.hasPrefix("/api/") {
            absolute = path
        } else if path.hasPrefix("apple-app/") {
            absolute = "/api/" + path
        } else {
            return nil
        }
        let noBody = body == nil
        let issuance = validIssuanceBody(body)
        switch (upper, absolute) {
        case ("GET", "/api/apple-app/release"):
            return noBody ? DistributionEndpoint(path: absolute, method: "GET", maxBytes: metadataMaxBytes) : nil
        case ("POST", "/api/apple-app/install-ticket"):
            return issuance ? DistributionEndpoint(path: absolute, method: "POST", maxBytes: metadataMaxBytes) : nil
        case ("POST", "/api/apple-app/altstore-grants"):
            return issuance ? DistributionEndpoint(path: absolute, method: "POST", maxBytes: metadataMaxBytes) : nil
        case ("GET", "/api/apple-app/altstore-grants"):
            return noBody ? DistributionEndpoint(path: absolute, method: "GET", maxBytes: listMaxBytes) : nil
        default:
            let prefix = "/api/apple-app/altstore-grants/"
            guard upper == "DELETE", noBody, absolute.hasPrefix(prefix) else { return nil }
            let id = String(absolute.dropFirst(prefix.count))
            guard AppleRelease.isLowercaseHex(id, count: 32) else { return nil }
            return DistributionEndpoint(path: absolute, method: "DELETE", maxBytes: metadataMaxBytes)
        }
    }

    private static func validIssuanceBody(_ body: JSONValue?) -> Bool {
        guard let o = body?.objectValue, o.keySet == ["buildNumber", "sha256"],
              let build = o.exactInt("buildNumber"), (1 ... AppleRelease.maxBuildNumber).contains(build),
              let sha = o.string("sha256"), AppleRelease.isLowercaseHex(sha, count: 64) else { return false }
        return JSON.data(.object(o)).count <= 512
    }
}

#if canImport(Darwin)
/// Native-contract HTTP client: `LanternDevice`/`LanternPair` authorization,
/// `X-Lantern-Request: 1` and the captured `X-Lantern-Profile`, exact-origin
/// `/api/` targets only, no redirects, cookies, cache or logging, bounded bodies.
public final class LanternHTTP: LanternTransport, @unchecked Sendable {
    public static let maxBody = 8 * 1024 * 1024
    public static let distributionMetadataLimit = DistributionEndpoint.metadataMaxBytes
    public static let distributionListLimit = DistributionEndpoint.listMaxBytes
    public let origin: ServerOrigin
    private let session: URLSession
    private let strict: StrictSessionDelegate
    private let lock = NSLock()
    private var _deviceToken: String?

    public init(origin: ServerOrigin, configuration: URLSessionConfiguration = StrictSession.configuration()) {
        self.origin = origin
        let delegate = StrictSessionDelegate()
        strict = delegate
        session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    /// Device credential for this connection; memory only (the Keychain holds the remembered copy).
    public var deviceToken: String? {
        get { lock.lock(); defer { lock.unlock() }; return _deviceToken }
        set { lock.lock(); _deviceToken = newValue; lock.unlock() }
    }

    public func url(_ path: String) throws -> URL {
        do { return try APIPath.url(path, on: origin) } catch { throw LanternError.outside }
    }

    public func send(path: String, method: String = "GET", body: JSONValue? = nil, profile: String? = nil,
                     authorization: LanternAuthorization = .none) async throws -> JSONValue
    {
        let data = try await raw(path: path, method: method, body: body, profile: profile, authorization: authorization, accept: "application/json")
        if data.isEmpty { return .null }
        do { return try JSON.parse(data) } catch { throw LanternError.unreadable }
    }

    /// Device-authorized request (the common case).
    public func call(_ path: String, method: String = "GET", body: JSONValue? = nil, profile: String? = nil) async throws -> JSONValue {
        let auth: LanternAuthorization = deviceToken.map { .device($0) } ?? .none
        return try await send(path: path, method: method, body: body, profile: profile, authorization: auth)
    }

    public func object(_ path: String, method: String = "GET", body: JSONValue? = nil, profile: String? = nil) async throws -> JSONObject {
        guard let object = try await call(path, method: method, body: body, profile: profile).objectValue else { throw LanternError.unreadable }
        return object
    }

    public func distributionJSON(path: String, method: String = "GET", body: JSONValue? = nil, profile: String? = nil) async throws -> JSONValue {
        guard let endpoint = DistributionEndpoint.resolve(path: path, method: method, body: body) else { throw LanternError.outside }
        let auth: LanternAuthorization = deviceToken.map { .device($0) } ?? .none
        let data = try await raw(path: endpoint.path, method: endpoint.method, body: body, profile: profile, authorization: auth,
                                 accept: "application/json", maxBytes: endpoint.maxBytes, requiresJSONContentType: true)
        guard !data.isEmpty else { throw LanternError.unreadable }
        do { return try JSON.parse(data) } catch { throw LanternError.unreadable }
    }

    public func text(path: String, profile: String?) async throws -> String {
        let auth: LanternAuthorization = deviceToken.map { .device($0) } ?? .none
        let data = try await raw(path: path, method: "GET", body: nil, profile: profile, authorization: auth, accept: "text/vtt, text/plain")
        guard let text = String(data: data, encoding: .utf8) else { throw LanternError.unreadable }
        return text
    }

    /// Credentialed headers for one request; never logged.
    public static func headers(profile: String?, authorization: LanternAuthorization) -> [String: String] {
        var headers = ["X-Lantern-Request": "1", "Cache-Control": "no-store"]
        if let value = authorization.header { headers["Authorization"] = value }
        if let profile { headers["X-Lantern-Profile"] = profile }
        return headers
    }

    private func raw(path: String, method: String, body: JSONValue?, profile: String?, authorization: LanternAuthorization,
                     accept: String, maxBytes: Int = LanternHTTP.maxBody, requiresJSONContentType: Bool = false) async throws -> Data
    {
        var request = URLRequest(url: try url(path))
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        for (name, value) in Self.headers(profile: profile, authorization: authorization) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = JSON.data(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        } else if method != "GET", method != "HEAD", method != "DELETE" {
            request.httpBody = Data("{}".utf8)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let reply: (Int, Data, String?)
        do {
            reply = try await perform(request, maxBytes: maxBytes)
        } catch LanternError.connection where method == "GET" {
            // Reads are idempotent: one fresh attempt after a stale pooled socket. Writes never replay.
            reply = try await perform(request, maxBytes: maxBytes)
        }
        let (status, data, contentType) = reply
        if (300 ..< 400).contains(status) { throw LanternError.redirect }
        guard (200 ..< 300).contains(status) else { throw Self.failure(status: status, body: data) }
        if requiresJSONContentType {
            guard let contentType, let media = contentType.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: true).first,
                  media.trimmingCharacters(in: .whitespaces).lowercased() == "application/json" else { throw LanternError.unreadable }
        }
        return data
    }

    static func failure(status: Int, body: Data) -> LanternError {
        let error = (try? JSON.parse(body))?.objectValue
        let message = error?.string("error").flatMap { text -> String? in
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty || text.count > 500 ? nil : text
        }
        let code = error?.string("code").flatMap { value -> String? in
            value.count <= 40 && !value.isEmpty && value.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") }) ? value : nil
        }
        if message == nil, status >= 500 {
            return .api(status: status, message: "Lantern could not complete this request. Try again.", code: code)
        }
        return .api(status: status, message: message ?? "Lantern could not complete this request. Check your connection and profile.", code: code)
    }

    private func perform(_ request: URLRequest, maxBytes: Int) async throws -> (Int, Data, String?) {
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            // The task delegate repeats the session delegate so redirect refusal also binds async tasks.
            (bytes, response) = try await session.bytes(for: request, delegate: strict)
        } catch is CancellationError {
            throw LanternError.abandoned
        } catch let error as URLError where error.code == .cancelled {
            throw LanternError.abandoned
        } catch {
            throw LanternError.connection
        }
        guard let http = response as? HTTPURLResponse, let url = http.url, origin.owns(url) else {
            bytes.task.cancel()
            throw LanternError.unreadable
        }
        if (300 ..< 400).contains(http.statusCode) {
            bytes.task.cancel()
            throw LanternError.redirect
        }
        if http.expectedContentLength > Int64(maxBytes) {
            bytes.task.cancel()
            throw LanternError.unreadable
        }
        var data = Data()
        if http.expectedContentLength > 0 { data.reserveCapacity(Int(http.expectedContentLength)) }
        do {
            for try await byte in bytes {
                data.append(byte)
                if data.count > maxBytes {
                    bytes.task.cancel()
                    throw LanternError.unreadable
                }
            }
        } catch let error as LanternError {
            throw error
        } catch is CancellationError {
            throw LanternError.abandoned
        } catch {
            throw LanternError.connection
        }
        return (http.statusCode, data, http.value(forHTTPHeaderField: "Content-Type"))
    }
}

extension LanternHTTP: DistributionTransport {}
#endif
