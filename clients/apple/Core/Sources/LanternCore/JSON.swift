import Foundation

/// A JSON value that keeps every distinction the Lantern contracts depend on:
/// an omitted key versus an explicit `null`, a boolean versus a number, and
/// the exact numeric value (a fractional or overflowing protocol number is
/// never rounded or wrapped into a valid one). `JSONSerialization` folds
/// booleans into `NSNumber`, so this module parses replies itself.
public enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object(JSONObject)

    public var stringValue: String? {
        if case let .string(value) = self { return value }
        return nil
    }

    public var numberValue: Double? {
        if case let .number(value) = self { return value }
        return nil
    }

    public var boolValue: Bool? {
        if case let .bool(value) = self { return value }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case let .array(value) = self { return value }
        return nil
    }

    public var objectValue: JSONObject? {
        if case let .object(value) = self { return value }
        return nil
    }

    public var isNull: Bool {
        if case .null = self { return true }
        return false
    }

    /// A finite JSON number that is exactly the integer `expected` (`1.0` is 1; `1.5`, `"1"`, `true` and 2^32+1 are not).
    public func isExactly(_ expected: Int) -> Bool {
        guard case let .number(value) = self else { return false }
        return value.isFinite && value == Double(expected)
    }

    /// The value as an exact integer within `Int32` (no fraction, no wrap), or nil.
    public var exactInt: Int? {
        guard case let .number(value) = self, value.isFinite, value.rounded(.towardZero) == value,
              value >= -2_147_483_648, value <= 2_147_483_647 else { return nil }
        return Int(value)
    }

    /// Structural equality as the shared TypeScript checks use it: numbers by value,
    /// object keys order-insensitive, an explicit `null` distinct from an omitted key.
    public static func == (lhs: JSONValue, rhs: JSONValue) -> Bool {
        switch (lhs, rhs) {
        case (.null, .null): return true
        case let (.bool(a), .bool(b)): return a == b
        case let (.number(a), .number(b)): return a == b
        case let (.string(a), .string(b)): return a == b
        case let (.array(a), .array(b)): return a == b
        case let (.object(a), .object(b)): return a == b
        default: return false
        }
    }
}

/// An ordered JSON object. Duplicate keys are refused by the parser.
public struct JSONObject: Equatable, Sendable {
    public private(set) var keys: [String]
    private var values: [String: JSONValue]

    public init() {
        keys = []
        values = [:]
    }

    public init(_ pairs: [(String, JSONValue)]) {
        self.init()
        for (key, value) in pairs { self[key] = value }
    }

    public subscript(key: String) -> JSONValue? {
        get { values[key] }
        set {
            if let newValue {
                if values[key] == nil { keys.append(key) }
                values[key] = newValue
            } else if values.removeValue(forKey: key) != nil {
                keys.removeAll { $0 == key }
            }
        }
    }

    public func has(_ key: String) -> Bool { values[key] != nil }
    public var count: Int { keys.count }
    public var keySet: Set<String> { Set(keys) }

    public func removing(_ removed: String...) -> JSONObject {
        var copy = self
        for key in removed { copy[key] = nil }
        return copy
    }

    public func string(_ key: String) -> String? { values[key]?.stringValue }
    public func number(_ key: String) -> Double? { values[key]?.numberValue.flatMap { $0.isFinite ? $0 : nil } }
    public func bool(_ key: String) -> Bool? { values[key]?.boolValue }
    public func object(_ key: String) -> JSONObject? { values[key]?.objectValue }
    public func array(_ key: String) -> [JSONValue]? { values[key]?.arrayValue }
    public func exactInt(_ key: String) -> Int? { values[key]?.exactInt }
    /// True when the key is present with an explicit JSON `null`.
    public func isNull(_ key: String) -> Bool { values[key]?.isNull ?? false }

    public static func == (lhs: JSONObject, rhs: JSONObject) -> Bool {
        guard lhs.values.count == rhs.values.count else { return false }
        for (key, value) in lhs.values {
            guard let other = rhs.values[key], other == value else { return false }
        }
        return true
    }
}

public struct JSONError: Error, Equatable {
    public let offset: Int
}

/// Strict RFC 8259 reader with bounded depth. Duplicate object keys, trailing
/// content, lone surrogates and non-finite numbers are refused.
public enum JSON {
    public static let maxDepth = 64

    public static func parse(_ data: Data) throws -> JSONValue {
        var parser = Parser(bytes: [UInt8](data))
        return try parser.document()
    }

    public static func parse(_ text: String) throws -> JSONValue {
        try parse(Data(text.utf8))
    }

    /// Compact serialization. Keys keep their insertion order.
    public static func serialize(_ value: JSONValue) -> String {
        var out = ""
        write(value, into: &out)
        return out
    }

    public static func data(_ value: JSONValue) -> Data { Data(serialize(value).utf8) }

    private static func write(_ value: JSONValue, into out: inout String) {
        switch value {
        case .null: out += "null"
        case let .bool(b): out += b ? "true" : "false"
        case let .number(n): out += numberText(n)
        case let .string(s): writeString(s, into: &out)
        case let .array(items):
            out += "["
            for (i, item) in items.enumerated() {
                if i > 0 { out += "," }
                write(item, into: &out)
            }
            out += "]"
        case let .object(object):
            out += "{"
            for (i, key) in object.keys.enumerated() {
                if i > 0 { out += "," }
                writeString(key, into: &out)
                out += ":"
                write(object[key] ?? .null, into: &out)
            }
            out += "}"
        }
    }

    /// JavaScript `String(number)` for the values Lantern sends and templates:
    /// integers print without a fraction, others use the shortest round-trip form.
    public static func numberText(_ n: Double) -> String {
        guard n.isFinite else { return "null" }
        if n == n.rounded(.towardZero), abs(n) < 1e21 {
            if n == 0 { return "0" }
            if abs(n) <= 9_007_199_254_740_992 { return String(Int64(n)) }
        }
        var text = "\(n)"
        // Swift prints `1e-07`; JavaScript prints `1e-7`. Both are valid JSON; keep JS's form.
        if let range = text.range(of: "e-0") { text.replaceSubrange(range, with: "e-") }
        if let range = text.range(of: "e+0") { text.replaceSubrange(range, with: "e+") }
        return text
    }

    private static func writeString(_ s: String, into out: inout String) {
        out += "\""
        for scalar in s.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out += "\""
    }

    private struct Parser {
        let bytes: [UInt8]
        var i = 0
        var depth = 0

        init(bytes: [UInt8]) { self.bytes = bytes }

        mutating func document() throws -> JSONValue {
            // A UTF-8 byte-order mark is not JSON (RFC 8259 §8.1).
            skipSpace()
            let value = try parseValue()
            skipSpace()
            guard i == bytes.count else { throw JSONError(offset: i) }
            return value
        }

        mutating func skipSpace() {
            while i < bytes.count, bytes[i] == 0x20 || bytes[i] == 0x0A || bytes[i] == 0x0D || bytes[i] == 0x09 { i += 1 }
        }

        mutating func parseValue() throws -> JSONValue {
            guard i < bytes.count else { throw JSONError(offset: i) }
            switch bytes[i] {
            case UInt8(ascii: "{"): return try parseObject()
            case UInt8(ascii: "["): return try parseArray()
            case UInt8(ascii: "\""): return .string(try parseString())
            case UInt8(ascii: "t"): try literal("true"); return .bool(true)
            case UInt8(ascii: "f"): try literal("false"); return .bool(false)
            case UInt8(ascii: "n"): try literal("null"); return .null
            default: return .number(try parseNumber())
            }
        }

        mutating func literal(_ word: String) throws {
            let expected = Array(word.utf8)
            guard i + expected.count <= bytes.count, Array(bytes[i ..< i + expected.count]) == expected else {
                throw JSONError(offset: i)
            }
            i += expected.count
        }

        mutating func enter() throws {
            depth += 1
            if depth > JSON.maxDepth { throw JSONError(offset: i) }
        }

        mutating func parseObject() throws -> JSONValue {
            try enter()
            i += 1
            var object = JSONObject()
            skipSpace()
            if i < bytes.count, bytes[i] == UInt8(ascii: "}") {
                i += 1
                depth -= 1
                return .object(object)
            }
            while true {
                skipSpace()
                guard i < bytes.count, bytes[i] == UInt8(ascii: "\"") else { throw JSONError(offset: i) }
                let key = try parseString()
                if object.has(key) { throw JSONError(offset: i) }
                skipSpace()
                guard i < bytes.count, bytes[i] == UInt8(ascii: ":") else { throw JSONError(offset: i) }
                i += 1
                skipSpace()
                object[key] = try parseValue()
                skipSpace()
                guard i < bytes.count else { throw JSONError(offset: i) }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "}") { i += 1; break }
                throw JSONError(offset: i)
            }
            depth -= 1
            return .object(object)
        }

        mutating func parseArray() throws -> JSONValue {
            try enter()
            i += 1
            var items: [JSONValue] = []
            skipSpace()
            if i < bytes.count, bytes[i] == UInt8(ascii: "]") {
                i += 1
                depth -= 1
                return .array(items)
            }
            while true {
                skipSpace()
                items.append(try parseValue())
                skipSpace()
                guard i < bytes.count else { throw JSONError(offset: i) }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "]") { i += 1; break }
                throw JSONError(offset: i)
            }
            depth -= 1
            return .array(items)
        }

        mutating func hex4() throws -> UInt32 {
            guard i + 4 <= bytes.count else { throw JSONError(offset: i) }
            var value: UInt32 = 0
            for _ in 0 ..< 4 {
                let c = bytes[i]
                let digit: UInt32
                switch c {
                case 0x30 ... 0x39: digit = UInt32(c - 0x30)
                case 0x41 ... 0x46: digit = UInt32(c - 0x41 + 10)
                case 0x61 ... 0x66: digit = UInt32(c - 0x61 + 10)
                default: throw JSONError(offset: i)
                }
                value = value * 16 + digit
                i += 1
            }
            return value
        }

        mutating func parseString() throws -> String {
            i += 1
            var raw: [UInt8] = []
            while true {
                guard i < bytes.count else { throw JSONError(offset: i) }
                let c = bytes[i]
                if c == UInt8(ascii: "\"") { i += 1; break }
                if c < 0x20 { throw JSONError(offset: i) }
                if c != UInt8(ascii: "\\") {
                    raw.append(c)
                    i += 1
                    continue
                }
                i += 1
                guard i < bytes.count else { throw JSONError(offset: i) }
                let escape = bytes[i]
                i += 1
                switch escape {
                case UInt8(ascii: "\""): raw.append(0x22)
                case UInt8(ascii: "\\"): raw.append(0x5C)
                case UInt8(ascii: "/"): raw.append(0x2F)
                case UInt8(ascii: "b"): raw.append(0x08)
                case UInt8(ascii: "f"): raw.append(0x0C)
                case UInt8(ascii: "n"): raw.append(0x0A)
                case UInt8(ascii: "r"): raw.append(0x0D)
                case UInt8(ascii: "t"): raw.append(0x09)
                case UInt8(ascii: "u"):
                    var code = try hex4()
                    if code >= 0xD800, code <= 0xDBFF {
                        guard i + 6 <= bytes.count, bytes[i] == UInt8(ascii: "\\"), bytes[i + 1] == UInt8(ascii: "u") else {
                            throw JSONError(offset: i)
                        }
                        i += 2
                        let low = try hex4()
                        guard low >= 0xDC00, low <= 0xDFFF else { throw JSONError(offset: i) }
                        code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                    } else if code >= 0xDC00, code <= 0xDFFF {
                        throw JSONError(offset: i)
                    }
                    guard let scalar = Unicode.Scalar(code) else { throw JSONError(offset: i) }
                    raw.append(contentsOf: Array(String(Character(scalar)).utf8))
                default:
                    throw JSONError(offset: i)
                }
            }
            guard let text = String(bytes: raw, encoding: .utf8) else { throw JSONError(offset: i) }
            return text
        }

        mutating func parseNumber() throws -> Double {
            let start = i
            if i < bytes.count, bytes[i] == UInt8(ascii: "-") { i += 1 }
            guard i < bytes.count else { throw JSONError(offset: i) }
            if bytes[i] == UInt8(ascii: "0") {
                i += 1
            } else if bytes[i] >= UInt8(ascii: "1"), bytes[i] <= UInt8(ascii: "9") {
                while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 { i += 1 }
            } else {
                throw JSONError(offset: i)
            }
            if i < bytes.count, bytes[i] == UInt8(ascii: ".") {
                i += 1
                let digits = i
                while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 { i += 1 }
                if i == digits { throw JSONError(offset: i) }
            }
            if i < bytes.count, bytes[i] == UInt8(ascii: "e") || bytes[i] == UInt8(ascii: "E") {
                i += 1
                if i < bytes.count, bytes[i] == UInt8(ascii: "+") || bytes[i] == UInt8(ascii: "-") { i += 1 }
                let digits = i
                while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 { i += 1 }
                if i == digits { throw JSONError(offset: i) }
            }
            guard let text = String(bytes: bytes[start ..< i], encoding: .ascii), let value = Double(text), value.isFinite else {
                throw JSONError(offset: start)
            }
            return value
        }
    }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral,
    ExpressibleByBooleanLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral
{
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(JSONObject(elements)) }
}

public extension JSONValue {
    static func optional(_ value: String?) -> JSONValue { value.map { .string($0) } ?? .null }
    static func optional(_ value: Int?) -> JSONValue { value.map { .number(Double($0)) } ?? .null }
    static func optional(_ value: Double?) -> JSONValue { value.map { .number($0) } ?? .null }
}
