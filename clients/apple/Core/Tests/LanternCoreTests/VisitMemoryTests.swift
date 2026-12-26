import LanternCore
import XCTest

final class VisitMemoryTests: XCTestCase {
    private func seeded() -> VisitMemory {
        var memory = VisitMemory()
        memory.remember(.home, anchor: "recent-t9", focus: "recent-t9")
        memory.remember(.library, anchor: "t42", focus: "t42")
        memory.remember(.saved, anchor: "t7", focus: "t7")
        memory.remember(.recordings, anchor: "recording-r3", focus: "recording-r3")
        memory.remember(.channels, anchor: "channel-c5", focus: "channel-c5")
        memory.setGuideFilters(GuideFilters(query: "news", group: "Sport", favoritesOnly: true))
        memory.remember(.channels, anchor: "channel-c5", focus: "channel-c5")
        return memory
    }

    func testPositionKeepsTheActionableFocusBesideTheScrollAnchor() {
        var memory = VisitMemory()
        XCTAssertNil(memory.position(.library))
        memory.remember(.library, anchor: "t42", focus: "t42")
        XCTAssertEqual(memory.position(.library)?.anchor, "t42")
        XCTAssertEqual(memory.position(.library)?.focus, "t42")
        memory.remember(.home, anchor: "home-top", focus: nil)
        XCTAssertEqual(memory.position(.home)?.anchor, "home-top")
        XCTAssertNil(memory.position(.home)?.focus)
        memory.remember(.home, anchor: "home-top", focus: "")
        XCTAssertNil(memory.position(.home)?.focus)
        memory.remember(.library, anchor: "", focus: "t42")
        XCTAssertNil(memory.position(.library))
        memory.forget(.home)
        XCTAssertNil(memory.position(.home))
    }

    func testReselectingTheActiveHomeRootForgetsTheHomePositionOnly() {
        var memory = seeded()
        memory.resetRoot(.home)
        XCTAssertNil(memory.position(.home))
        XCTAssertEqual(memory.position(.library)?.focus, "t42")
        XCTAssertEqual(memory.position(.saved)?.focus, "t7")
        XCTAssertEqual(memory.position(.recordings)?.focus, "recording-r3")
        XCTAssertEqual(memory.position(.channels)?.focus, "channel-c5")
        XCTAssertEqual(memory.guideFilters, GuideFilters(query: "news", group: "Sport", favoritesOnly: true))
    }

    func testEveryRootResetForgetsExactlyItsOwnSurfaces() {
        for root in VisitRoot.allCases {
            var memory = seeded()
            memory.resetRoot(root)
            for surface in VisitSurface.allCases {
                XCTAssertEqual(memory.position(surface) == nil, root.surfaces.contains(surface), "\(root) \(surface)")
            }
            XCTAssertEqual(memory.guideFilters, GuideFilters(query: "news", group: "Sport", favoritesOnly: true), "\(root)")
        }
        XCTAssertEqual(VisitRoot.home.surfaces, [.home])
        XCTAssertEqual(VisitRoot.library.surfaces, [.library])
        XCTAssertEqual(VisitRoot.saved.surfaces, [.saved])
        XCTAssertEqual(VisitRoot.channels.surfaces, [.channels, .recordings])
        let covered = VisitRoot.allCases.flatMap(\.surfaces)
        XCTAssertEqual(Set(covered), Set(VisitSurface.allCases))
        XCTAssertEqual(covered.count, VisitSurface.allCases.count)
    }

    func testGuideFiltersSurviveTheVisitAndDropAStaleChannelPosition() {
        var memory = VisitMemory()
        XCTAssertEqual(memory.guideFilters, GuideFilters())
        memory.remember(.channels, anchor: "channel-c5", focus: "channel-c5")
        memory.setGuideFilters(GuideFilters())
        XCTAssertEqual(memory.position(.channels)?.focus, "channel-c5")
        memory.setGuideFilters(memory.guideFilters.with(query: "  news \n"))
        XCTAssertEqual(memory.guideFilters.query, "news")
        XCTAssertNil(memory.position(.channels))
        memory.remember(.channels, anchor: "channel-c5", focus: "channel-c5")
        memory.setGuideFilters(memory.guideFilters.with(group: "Sport").with(favoritesOnly: true))
        XCTAssertEqual(memory.guideFilters, GuideFilters(query: "news", group: "Sport", favoritesOnly: true))
        XCTAssertNil(memory.position(.channels))
        memory.remember(.channels, anchor: "channel-c5", focus: "channel-c5")
        memory.remember(.home, anchor: "recent-t9", focus: "recent-t9")
        memory.setGuideFilters(GuideFilters(query: "news", group: "Sport", favoritesOnly: true))
        XCTAssertEqual(memory.position(.channels)?.focus, "channel-c5")
        XCTAssertEqual(memory.position(.home)?.focus, "recent-t9")
    }

    func testANewVisitStartsWithNothingRemembered() {
        var memory = seeded()
        memory = VisitMemory()
        for surface in VisitSurface.allCases { XCTAssertNil(memory.position(surface)) }
        XCTAssertEqual(memory.guideFilters, GuideFilters())
    }
}
