import Foundation

public struct Feed: Equatable {
    public let featured: Title?
    public let continuing: [Title]
    public let nextUp: [Title]
    public let ready: [Title]
    public let recommended: [Title]
    public let family: [Title]
    public let recent: [Title]
    public let watchLater: [Title]?

    public static func read(_ value: JSONValue) throws -> Feed {
        guard let o = value.objectValue else { throw LanternError.unreadable }
        guard let featuredValue = o["featured"] else { throw LanternError.unreadable }
        let featured: Title?
        if featuredValue.isNull {
            featured = nil
        } else {
            guard let object = featuredValue.objectValue else { throw LanternError.unreadable }
            featured = try Title.read(object)
        }
        func rail(_ key: String) throws -> [Title] {
            let raw = try Read.arr(o, key)
            let titles = try raw.map { item -> Title in
                guard let object = item.objectValue else { throw LanternError.unreadable }
                return try Title.read(object)
            }
            return unique(titles)
        }
        let watchLater: [Title]?
        if let raw = o["watchLater"] {
            guard let items = raw.arrayValue else { throw LanternError.unreadable }
            let titles = try items.map { item -> Title in
                guard let object = item.objectValue else { throw LanternError.unreadable }
                return try Title.read(object)
            }
            watchLater = unique(titles)
        } else {
            watchLater = nil
        }
        return Feed(featured: featured, continuing: try rail("continuing"), nextUp: try rail("nextUp"), ready: try rail("ready"),
                    recommended: try rail("recommended"), family: try rail("family"), recent: try rail("recent"), watchLater: watchLater)
    }

    private static func unique(_ titles: [Title]) -> [Title] {
        var seen = Set<String>()
        return titles.filter { seen.insert($0.id).inserted }
    }

    public init(featured: Title?, continuing: [Title], nextUp: [Title], ready: [Title], recommended: [Title], family: [Title],
                recent: [Title], watchLater: [Title]? = nil)
    {
        self.featured = featured
        self.continuing = continuing
        self.nextUp = nextUp
        self.ready = ready
        self.recommended = recommended
        self.family = family
        self.recent = recent
        self.watchLater = watchLater
    }
}
