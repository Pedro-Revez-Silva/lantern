import Foundation

public enum UpdateOperation: String, CaseIterable, Equatable, Sendable {
    case check
    case installTicket
    case enrollStore
    case refreshGrants
    case revokeGrant
    case openURL
}

public struct UpdateAccessPolicy: Equatable, Sendable {
    public let configured: Bool
    public let isDebug: Bool
    public let isDemo: Bool
    public let sameTrustedHome: Bool

    public init(configured: Bool, isDebug: Bool, isDemo: Bool, sameTrustedHome: Bool) {
        self.configured = configured
        self.isDebug = isDebug
        self.isDemo = isDemo
        self.sameTrustedHome = sameTrustedHome
    }

    public var allowsAnyWork: Bool { configured && !isDebug && !isDemo && sameTrustedHome }

    public func allows(_ operation: UpdateOperation) -> Bool {
        _ = operation
        return allowsAnyWork
    }
}

public struct UpdateSchedule: Equatable, Sendable {
    public static let successInterval: Double = 360 * 60
    public static let failureInterval: Double = 30 * 60
    public static let timeoutInterval: Double = 12

    public enum Outcome: Equatable, Sendable {
        case success
        case notFound
        case failure
    }

    public enum Action: Equatable, Sendable {
        case check(token: Int, timeout: Double)
        case timedOut(token: Int)
    }

    public struct InFlight: Equatable, Sendable {
        public let token: Int
        public let startedAt: Double

        public var deadline: Double { startedAt + UpdateSchedule.timeoutInterval }
    }

    public private(set) var eligible: Bool
    public private(set) var nextDue: Double
    public private(set) var inFlight: InFlight?
    private var tokens: Int

    public init(eligible: Bool = false) {
        self.eligible = eligible
        self.nextDue = 0
        self.inFlight = nil
        self.tokens = 0
    }

    public var isDue: Bool { nextDue <= 0 }

    public func isDue(at elapsed: Double) -> Bool {
        elapsed >= nextDue
    }

    public mutating func setEligible(_ value: Bool, at elapsed: Double) -> Action? {
        guard elapsed.isFinite else { return nil }
        if !value {
            eligible = false
            inFlight = nil
            return nil
        }
        eligible = true
        if inFlight == nil, elapsed >= nextDue {
            return start(at: elapsed)
        }
        return nil
    }

    public mutating func foreground(at elapsed: Double) -> Action? {
        guard eligible, inFlight == nil, elapsed.isFinite, elapsed >= nextDue else { return nil }
        return start(at: elapsed)
    }

    public mutating func manual(at elapsed: Double) -> Action? {
        guard eligible, inFlight == nil, elapsed.isFinite else { return nil }
        return start(at: elapsed)
    }

    public mutating func complete(token: Int, outcome: Outcome, at elapsed: Double) -> Bool {
        guard let flight = inFlight, flight.token == token, elapsed.isFinite,
              elapsed >= flight.startedAt, elapsed < flight.deadline else { return false }
        inFlight = nil
        nextDue = elapsed + (outcome == .failure ? Self.failureInterval : Self.successInterval)
        return true
    }

    public mutating func tick(at elapsed: Double) -> Action? {
        guard elapsed.isFinite else { return nil }
        if let flight = inFlight {
            guard elapsed >= flight.deadline else { return nil }
            inFlight = nil
            nextDue = elapsed + Self.failureInterval
            return .timedOut(token: flight.token)
        }
        guard eligible, elapsed >= nextDue else { return nil }
        return start(at: elapsed)
    }

    private mutating func start(at elapsed: Double) -> Action {
        tokens += 1
        let flight = InFlight(token: tokens, startedAt: elapsed)
        inFlight = flight
        return .check(token: flight.token, timeout: Self.timeoutInterval)
    }
}
