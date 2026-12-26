import Foundation

public enum ConnectLink {
    private static let prefix = "lantern://connect?server="

    public static func parse(_ link: String) -> ServerOrigin? {
        let bytes = Array(link.utf8)
        guard !bytes.isEmpty, bytes.allSatisfy({ $0 >= 0x20 && $0 <= 0x7E }) else { return nil }
        guard link.hasPrefix(prefix) else { return nil }
        let encoded = String(link.dropFirst(prefix.count))
        guard !encoded.isEmpty, !encoded.contains("&"), !encoded.contains("#"), !encoded.contains("?") else { return nil }
        guard let decoded = percentDecodeOnce(encoded) else { return nil }
        guard decoded.utf8.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }) else { return nil }
        guard case let .success(origin) = ServerOrigin.parse(decoded, allowLocalCleartext: false),
              !origin.isCleartext, origin.value == decoded else { return nil }
        return origin
    }

    public static func parse(_ url: URL) -> ServerOrigin? {
        parse(url.absoluteString)
    }

    private static func percentDecodeOnce(_ text: String) -> String? {
        let bytes = Array(text.utf8)
        var out: [UInt8] = []
        out.reserveCapacity(bytes.count)
        var index = 0
        while index < bytes.count {
            let byte = bytes[index]
            if byte == 0x25 {
                guard index + 2 < bytes.count else { return nil }
                guard let high = hex(bytes[index + 1]), let low = hex(bytes[index + 2]) else { return nil }
                let decoded = high << 4 | low
                guard !isUnreserved(decoded) else { return nil }
                out.append(decoded)
                index += 3
            } else {
                guard byte < 0x80 else { return nil }
                guard isUnreserved(byte) else { return nil }
                out.append(byte)
                index += 1
            }
        }
        return String(bytes: out, encoding: .utf8)
    }

    private static func isUnreserved(_ byte: UInt8) -> Bool {
        byte >= 0x30 && byte <= 0x39 || byte >= 0x41 && byte <= 0x5A || byte >= 0x61 && byte <= 0x7A
            || byte == 0x2D || byte == 0x2E || byte == 0x5F || byte == 0x7E
    }

    private static func hex(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30 ... 0x39: return byte - 0x30
        case 0x41 ... 0x46: return byte - 0x41 + 10
        case 0x61 ... 0x66: return byte - 0x61 + 10
        default: return nil
        }
    }
}
