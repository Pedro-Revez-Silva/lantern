import Foundation
@testable import LanternCore
import XCTest

/// Test fixtures live in `Fixtures/` (copied byte-for-byte from the recorded
/// production-handler Android replies and the root-prepared contract vectors).
enum Fixture {
    static var bundle: Bundle {
        #if SWIFT_PACKAGE
        return Bundle.module
        #else
        return Bundle(for: BundleToken.self)
        #endif
    }

    static func url(_ name: String, _ ext: String = "json", subdirectory: String = "Fixtures/contract") -> URL {
        guard let url = bundle.url(forResource: name, withExtension: ext, subdirectory: subdirectory) else {
            fatalError("Missing fixture \(subdirectory)/\(name).\(ext)")
        }
        return url
    }

    static func data(_ name: String, subdirectory: String = "Fixtures/contract") -> Data {
        try! Data(contentsOf: url(name, subdirectory: subdirectory))
    }

    static func value(_ name: String) -> JSONValue { try! JSON.parse(data(name)) }
    static func object(_ name: String) -> JSONObject { value(name).objectValue! }
}

private final class BundleToken {}

extension JSONObject {
    /// A copy with `path` (dot separated, numeric parts index arrays) set to `value`.
    func setting(_ path: String, _ value: JSONValue?) -> JSONObject {
        JSONValue.object(self).setting(path.split(separator: ".").map(String.init), value).objectValue!
    }
}

extension JSONValue {
    func setting(_ keys: [String], _ value: JSONValue?) -> JSONValue {
        guard let key = keys.first else { return value ?? .null }
        switch self {
        case var .object(o):
            if keys.count == 1 {
                o[key] = value
            } else {
                o[key] = (o[key] ?? .object(JSONObject())).setting(Array(keys.dropFirst()), value)
            }
            return .object(o)
        case var .array(items):
            guard let index = Int(key), items.indices.contains(index) else { return self }
            items[index] = keys.count == 1 ? (value ?? .null) : items[index].setting(Array(keys.dropFirst()), value)
            return .array(items)
        default:
            return self
        }
    }
}

/// A scripted transport: each request is recorded; replies come from `respond`.
final class ScriptedTransport: LanternTransport, @unchecked Sendable {
    struct Sent: Equatable {
        let path: String
        let method: String
        let body: JSONValue?
        let profile: String?
    }

    private let lock = NSLock()
    private var _sent: [Sent] = []
    var respond: (Sent) async throws -> JSONValue

    init(respond: @escaping (Sent) async throws -> JSONValue) { self.respond = respond }

    var sent: [Sent] {
        lock.lock()
        defer { lock.unlock() }
        return _sent
    }

    func paths(_ method: String? = nil) -> [String] { sent.filter { method == nil || $0.method == method }.map(\.path) }

    func send(path: String, method: String, body: JSONValue?, profile: String?, authorization: LanternAuthorization) async throws -> JSONValue {
        try await call(path, method: method, body: body, profile: profile)
    }

    func call(_ path: String, method: String, body: JSONValue?, profile: String?) async throws -> JSONValue {
        let sent = Sent(path: path, method: method, body: body, profile: profile)
        lock.lock()
        _sent.append(sent)
        lock.unlock()
        return try await respond(sent)
    }

    func text(path: String, profile: String?) async throws -> String { "" }
}

/// Polls `condition` until true or the deadline (tests only).
func eventually(timeout: TimeInterval = 3, _ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return await condition()
}
