import XCTest

final class LanternTVUITests: XCTestCase {
    var app: XCUIApplication!
    let remote = XCUIRemote.shared

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["--lantern-ui-test-reset"]
        app.launch()
    }

    func testConnectScreenIsReachableWithTheRemoteAndFocusStartsOnAControl() {
        XCTAssertTrue(app.textFields["server-address"].waitForExistence(timeout: 10))
        let focused = app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true"))
        XCTAssertTrue(focused.waitForExistence(timeout: 5))
        remote.press(.down)
        remote.press(.down)
        XCTAssertTrue(app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true")).exists)
    }

    func testPairingWithTheRemote() throws {
        let origin = try fixtureOrigin()
        connectForPairing(origin: origin)
        XCTAssertTrue(app.staticTexts["pair-code"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["pair-status"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.switches["remember"].exists)
    }

    func testProfileShellExposesFourTabsToTheRemoteWhenFixtureIsPaired() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["tab-library"].exists)
        XCTAssertTrue(app.buttons["tab-tv"].exists)
        XCTAssertTrue(app.buttons["tab-saved"].exists)
        XCTAssertTrue(app.buttons["profile-menu"].exists)
        let focused = app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true"))
        XCTAssertTrue(focused.waitForExistence(timeout: 5))
    }

    func testRemoteMenuDismissesProfileSheetAndReturnsFocus() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let menu = app.buttons["profile-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        focus(menu)
        remote.press(.select)
        XCTAssertTrue(app.buttons["Switch profile"].waitForExistence(timeout: 10))
        remote.press(.menu)
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { menu.hasFocus }, "Menu dismissal must return focus to the profile trigger.")
    }

    func testRemoteMenuDismissesFilterPanelAndRestoresFocus() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let library = app.buttons["tab-library"]
        XCTAssertTrue(library.waitForExistence(timeout: 10))
        focus(library)
        remote.press(.select)
        let filters = app.buttons["filters"]
        XCTAssertTrue(filters.waitForExistence(timeout: 15))
        focus(filters)
        remote.press(.select)
        XCTAssertTrue(app.buttons["apply-filters"].waitForExistence(timeout: 10))
        remote.press(.menu)
        XCTAssertTrue(eventually { !app.buttons["apply-filters"].exists })
        XCTAssertTrue(eventually { filters.hasFocus }, "Menu dismissal must return focus to the Filters trigger.")
    }

    func testProfileSwitchPlaybackGuideAndUpdateCardThroughTheRemote() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let menu = app.buttons["profile-menu"]
        focus(menu)
        remote.press(.select)
        XCTAssertTrue(app.buttons["Switch profile"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.otherElements["update-card"].exists || app.staticTexts["About & updates"].exists)
        XCTAssertTrue(app.buttons["check-updates"].exists)
        let switchButton = app.buttons["Switch profile"]
        focus(switchButton)
        remote.press(.select)
        let profileButton = app.buttons["profile-\(profile)"]
        XCTAssertTrue(profileButton.waitForExistence(timeout: 20))
        focus(profileButton)
        remote.press(.select)
        let play = app.buttons.matching(NSPredicate(format: "identifier IN {'play', 'resume'}")).firstMatch
        XCTAssertTrue(play.waitForExistence(timeout: 15), "Configured fixture did not offer a playable Home item.")
        focus(play)
        remote.press(.select)
        XCTAssertTrue(app.buttons["player-back"].waitForExistence(timeout: 30))
        remote.press(.menu)
        if app.buttons["player-back"].exists { remote.press(.menu) }
        let live = app.buttons["tab-tv"]
        XCTAssertTrue(live.waitForExistence(timeout: 15))
        focus(live)
        remote.press(.select)
        XCTAssertTrue(app.buttons["live-channels"].waitForExistence(timeout: 15))
        let recordings = app.buttons["live-recordings"]
        focus(recordings)
        remote.press(.select)
        XCTAssertTrue(app.staticTexts["Recordings"].waitForExistence(timeout: 15))
    }

    private func fixtureOrigin() throws -> String {
        guard let origin = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_ORIGIN"], !origin.isEmpty else {
            throw XCTSkip("LANTERN_FIXTURE_ORIGIN is not set: no isolated Lantern fixture for this run.")
        }
        return origin
    }

    private func fixtureProfile() throws -> String {
        guard let profile = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_PROFILE"], !profile.isEmpty else {
            throw XCTSkip("LANTERN_FIXTURE_PROFILE is not set: no fixture profile for the shell journey.")
        }
        return profile
    }

    private func pair(origin: String, profile: String) {
        connectForPairing(origin: origin)
        let profileButton = app.buttons["profile-\(profile)"]
        if app.staticTexts["pair-code"].waitForExistence(timeout: 15) {
            XCTAssertTrue(profileButton.waitForExistence(timeout: 30), "The configured fixture did not approve this device automatically.")
        }
        XCTAssertTrue(profileButton.waitForExistence(timeout: 15))
        focus(profileButton)
        remote.press(.select)
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20))
    }

    private func focus(_ element: XCUIElement) {
        for direction in [XCUIRemote.Button.down, .right, .up, .left] {
            for _ in 0 ..< 16 where !element.hasFocus {
                remote.press(direction)
            }
            if element.hasFocus { break }
        }
        XCTAssertTrue(element.hasFocus, "Could not move focus to \(element)")
    }

    private func eventually(timeout: TimeInterval = 5, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        return condition()
    }

    private func connectForPairing(origin: String) {
        let field = app.textFields["server-address"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        remote.press(.select)
        app.typeText(origin + "\n")
        if origin.hasPrefix("http://") {
            remote.press(.down)
            remote.press(.select)
        }
        for _ in 0 ..< 6 where !app.buttons["connect"].hasFocus { remote.press(.down) }
        XCTAssertTrue(app.buttons["connect"].hasFocus)
        remote.press(.select)
    }
}
