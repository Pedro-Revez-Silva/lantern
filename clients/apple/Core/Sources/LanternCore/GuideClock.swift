import Foundation

public struct GuideClock: Equatable, Sendable {
    public let serverTime: Double
    public let receivedAt: Double

    public init?(serverTime: String, receivedAt: Double) {
        guard let parsed = Self.parseTimestamp(serverTime), receivedAt.isFinite else { return nil }
        self.serverTime = parsed
        self.receivedAt = receivedAt
    }

    public init?(serverTime: Double, receivedAt: Double) {
        guard serverTime.isFinite, receivedAt.isFinite else { return nil }
        self.serverTime = serverTime
        self.receivedAt = receivedAt
    }

    public func serverNow(at elapsed: Double) -> Double? {
        guard elapsed.isFinite else { return nil }
        let now = serverTime + max(0, elapsed - receivedAt)
        return now.isFinite ? now : nil
    }

    public func progress(for programme: TvProgramme, at elapsed: Double) -> Double? {
        guard !programme.restricted, let endText = programme.end, !endText.isEmpty,
              let now = serverNow(at: elapsed),
              let start = Self.parseTimestamp(programme.start),
              let end = Self.parseTimestamp(endText),
              end > start else { return nil }
        let value = (now - start) / (end - start)
        guard value.isFinite else { return nil }
        return min(1, max(0, value))
    }

    public func interval(for programme: TvProgramme) -> (start: Double, end: Double)? {
        guard let endText = programme.end, !endText.isEmpty,
              let start = Self.parseTimestamp(programme.start),
              let end = Self.parseTimestamp(endText), end > start else { return nil }
        return (start, end)
    }

    public func isAtOrPastEnd(_ programme: TvProgramme, at elapsed: Double) -> Bool? {
        guard let interval = interval(for: programme), let now = serverNow(at: elapsed) else { return nil }
        return now >= interval.end
    }

    public func isAtOrPastEnd(_ programme: TvProgramme, at elapsed: Double, accessChangeAt: String?) -> Bool? {
        guard let now = serverNow(at: elapsed) else { return nil }
        if let accessChangeAt, let boundary = Self.parseTimestamp(accessChangeAt), now >= boundary { return true }
        if let interval = interval(for: programme), now >= interval.end { return true }
        return false
    }

    public func isAccessExpired(accessChangeAt: String?, at elapsed: Double) -> Bool {
        guard let accessChangeAt, let boundary = Self.parseTimestamp(accessChangeAt),
              let now = serverNow(at: elapsed) else { return false }
        return now >= boundary
    }

    public func remainingAccessDelay(accessChangeAt: String?, at elapsed: Double) -> Double? {
        guard let accessChangeAt, let boundary = Self.parseTimestamp(accessChangeAt),
              let now = serverNow(at: elapsed) else { return nil }
        return boundary - now
    }

    public static func parseTimestamp(_ text: String) -> Double? {
        let bytes = Array(text.utf8)
        guard bytes.count >= 20 else { return nil }
        func digits(_ start: Int, _ count: Int) -> Int? {
            guard start + count <= bytes.count else { return nil }
            var value = 0
            for index in start ..< start + count {
                let byte = bytes[index]
                guard byte >= 0x30 && byte <= 0x39 else { return nil }
                value = value * 10 + Int(byte - 0x30)
            }
            return value
        }
        guard bytes[4] == 0x2D, bytes[7] == 0x2D, bytes[10] == 0x54 || bytes[10] == 0x74,
              bytes[13] == 0x3A, bytes[16] == 0x3A,
              let year = digits(0, 4), let month = digits(5, 2), let day = digits(8, 2),
              let hour = digits(11, 2), let minute = digits(14, 2), let second = digits(17, 2) else { return nil }
        guard (1 ... 12).contains(month), (0 ... 23).contains(hour), (0 ... 59).contains(minute), (0 ... 59).contains(second),
              isLeapYear(year) || month != 2 || day != 29, day >= 1, day <= daysInMonth(year, month) else { return nil }
        var index = 19
        var fraction = 0.0
        if index < bytes.count, bytes[index] == 0x2E {
            index += 1
            var scale = 0.1
            var count = 0
            while index < bytes.count, bytes[index] >= 0x30 && bytes[index] <= 0x39 {
                count += 1
                if count <= 9 { fraction += Double(bytes[index] - 0x30) * scale }
                scale /= 10
                index += 1
            }
            guard count >= 1 else { return nil }
        }
        guard index < bytes.count else { return nil }
        let offset: Int
        let zone = bytes[index]
        if zone == 0x5A || zone == 0x7A {
            offset = 0
            index += 1
        } else if zone == 0x2B || zone == 0x2D {
            index += 1
            guard index + 5 <= bytes.count, bytes[index + 2] == 0x3A,
                  let offsetHour = digits(index, 2), let offsetMinute = digits(index + 3, 2),
                  (0 ... 23).contains(offsetHour), (0 ... 59).contains(offsetMinute) else { return nil }
            let magnitude = offsetHour * 3600 + offsetMinute * 60
            offset = zone == 0x2B ? magnitude : -magnitude
            index += 5
        } else {
            return nil
        }
        guard index == bytes.count else { return nil }
        let days = daysFromCivil(year: year, month: month, day: day)
        let seconds = Double(days) * 86400 + Double(hour * 3600 + minute * 60 + second) + fraction - Double(offset)
        return seconds.isFinite ? seconds : nil
    }

    private static func isLeapYear(_ year: Int) -> Bool {
        year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
    }

    private static func daysInMonth(_ year: Int, _ month: Int) -> Int {
        switch month {
        case 1, 3, 5, 7, 8, 10, 12: return 31
        case 4, 6, 9, 11: return 30
        default: return isLeapYear(year) ? 29 : 28
        }
    }

    private static func daysFromCivil(year: Int, month: Int, day: Int) -> Int {
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let mp = month + (month > 2 ? -3 : 9)
        let doy = (153 * mp + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146097 + doe - 719468
    }
}
