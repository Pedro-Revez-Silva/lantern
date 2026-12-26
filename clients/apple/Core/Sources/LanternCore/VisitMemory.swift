import Foundation

public enum VisitSurface: String, CaseIterable, Sendable {
    case home
    case library
    case saved
    case recordings
    case channels
}

public enum VisitRoot: String, CaseIterable, Sendable {
    case home
    case library
    case channels
    case saved

    public var surfaces: [VisitSurface] {
        switch self {
        case .home: return [.home]
        case .library: return [.library]
        case .channels: return [.channels, .recordings]
        case .saved: return [.saved]
        }
    }
}

public struct VisitPosition: Equatable, Sendable {
    public let anchor: String
    public let focus: String?

    public init?(anchor: String, focus: String?) {
        guard !anchor.isEmpty else { return nil }
        self.anchor = anchor
        self.focus = focus?.isEmpty == false ? focus : nil
    }
}

public struct GuideFilters: Equatable, Sendable {
    public let query: String
    public let group: String
    public let favoritesOnly: Bool

    public init(query: String = "", group: String = "", favoritesOnly: Bool = false) {
        self.query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        self.group = group
        self.favoritesOnly = favoritesOnly
    }

    public func with(query: String) -> GuideFilters {
        GuideFilters(query: query, group: group, favoritesOnly: favoritesOnly)
    }

    public func with(group: String) -> GuideFilters {
        GuideFilters(query: query, group: group, favoritesOnly: favoritesOnly)
    }

    public func with(favoritesOnly: Bool) -> GuideFilters {
        GuideFilters(query: query, group: group, favoritesOnly: favoritesOnly)
    }
}

public struct VisitMemory: Equatable, Sendable {
    public private(set) var positions: [VisitSurface: VisitPosition] = [:]
    public private(set) var guideFilters = GuideFilters()

    public init() {}

    public func position(_ surface: VisitSurface) -> VisitPosition? {
        positions[surface]
    }

    public mutating func remember(_ surface: VisitSurface, anchor: String, focus: String?) {
        positions[surface] = VisitPosition(anchor: anchor, focus: focus)
    }

    public mutating func forget(_ surface: VisitSurface) {
        positions.removeValue(forKey: surface)
    }

    public mutating func resetRoot(_ root: VisitRoot) {
        for surface in root.surfaces { positions.removeValue(forKey: surface) }
    }

    public mutating func setGuideFilters(_ next: GuideFilters) {
        guard next != guideFilters else { return }
        guideFilters = next
        positions.removeValue(forKey: .channels)
    }
}
