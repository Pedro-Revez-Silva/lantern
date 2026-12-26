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
        assertFocusIsHeldByThePanel(outside: shellControls, "the profile panel")
        remote.press(.menu)
        XCTAssertTrue(eventually { !app.buttons["Switch profile"].exists }, "Menu inside the profile panel must dismiss it.")
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["tab-home"].exists, "Menu inside the profile panel must not leave the app shell.")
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
        assertFocusIsHeldByThePanel(outside: shellControls + [filters], "the filter panel")
        remote.press(.menu)
        XCTAssertTrue(eventually { !app.buttons["apply-filters"].exists }, "Menu inside the filter panel must dismiss it.")
        XCTAssertTrue(app.textFields["library-search"].exists, "Menu inside the filter panel must stay on the library.")
        XCTAssertTrue(eventually { filters.hasFocus }, "Menu dismissal must return focus to the Filters trigger.")
    }

    func testRemoteMenuClosesTheEpisodePanelAndBackRestoresTheOpenedLibraryTitle() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let library = app.buttons["tab-library"]
        XCTAssertTrue(library.waitForExistence(timeout: 10))
        focus(library)
        remote.press(.select)
        let seriesFilter = app.buttons["Series"]
        XCTAssertTrue(seriesFilter.waitForExistence(timeout: 15))
        focus(seriesFilter)
        remote.press(.select)
        let tiles = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'title-' AND label CONTAINS 'Series'"))
        XCTAssertTrue(tiles.firstMatch.waitForExistence(timeout: 20), "Configured fixture did not list a series in the library.")
        focus(tiles.firstMatch)
        for _ in 0 ..< 30 { remote.press(.down) }
        let focusedTile = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'title-' AND hasFocus == true")).firstMatch
        for _ in 0 ..< 6 where !focusedTile.exists { remote.press(.up) }
        XCTAssertTrue(focusedTile.exists, "The remote could not rest on a library title after travelling down the grid.")
        let tileIdentifier = focusedTile.identifier
        XCTAssertTrue(tileIdentifier.hasPrefix("title-"))
        remote.press(.select)
        let back = app.buttons["back"]
        XCTAssertTrue(back.waitForExistence(timeout: 20), "Choosing a library title must open its page.")
        let episode = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'episode-'")).firstMatch
        XCTAssertTrue(episode.waitForExistence(timeout: 20), "Configured fixture series did not list an episode.")
        let episodeIdentifier = episode.identifier
        let trigger = app.buttons[episodeIdentifier]
        focus(trigger)
        remote.press(.select)
        let close = app.buttons["close-episode"]
        XCTAssertTrue(close.waitForExistence(timeout: 10), "Choosing an episode must present its panel.")
        assertFocusIsHeldByThePanel(outside: shellControls + [trigger, back], "the episode panel")
        remote.press(.menu)
        XCTAssertTrue(eventually { !close.exists }, "Menu inside the episode panel must dismiss it.")
        XCTAssertTrue(back.exists, "Menu inside the episode panel must stay on the series page.")
        XCTAssertTrue(eventually { trigger.hasFocus }, "Menu dismissal must return focus to the episode that opened the panel.")
        remote.press(.menu)
        XCTAssertTrue(app.buttons["filters"].waitForExistence(timeout: 20), "Menu on a title page must go back to the library.")
        let restored = app.buttons[tileIdentifier]
        XCTAssertTrue(restored.waitForExistence(timeout: 30), "Back must reload the library page that holds the opened title.")
        XCTAssertTrue(eventually(timeout: 10) { restored.hasFocus }, "Back must return focus to the title that was opened.")
    }

    func testRemoteBackFromARecordingRestoresItsRow() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let live = app.buttons["tab-tv"]
        XCTAssertTrue(live.waitForExistence(timeout: 10))
        focus(live)
        remote.press(.select)
        let segment = app.buttons["live-recordings"]
        XCTAssertTrue(segment.waitForExistence(timeout: 15))
        focus(segment)
        remote.press(.select)
        let recording = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'recording-'")).firstMatch
        XCTAssertTrue(recording.waitForExistence(timeout: 20), "Configured fixture did not list a recording.")
        let recordingIdentifier = recording.identifier
        let row = app.buttons[recordingIdentifier]
        focus(row)
        remote.press(.select)
        XCTAssertTrue(app.buttons["back"].waitForExistence(timeout: 20), "Choosing a recording must open its page.")
        XCTAssertTrue(eventually { !row.exists }, "The recording page must replace the recordings list.")
        remote.press(.menu)
        XCTAssertTrue(row.waitForExistence(timeout: 20), "Menu on a recording page must go back to the recordings list.")
        XCTAssertTrue(segment.exists, "Back from a recording must return to the Live TV recordings segment.")
        XCTAssertTrue(eventually(timeout: 10) { row.hasFocus }, "Back must return focus to the recording that was opened.")
    }

    func testReselectingTheActiveHomeTabForgetsTheRestoredCard() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let home = app.buttons["tab-home"]
        XCTAssertTrue(home.waitForExistence(timeout: 10))
        focus(home)
        for _ in 0 ..< 5 { remote.press(.down) }
        XCTAssertTrue(eventually { !self.focusSignature().isEmpty && !self.shellControls.contains { $0.hasFocus } },
                      "Configured fixture did not offer a Home card below the navigation.")
        let card = focusSignature()
        remote.press(.select)
        let back = app.buttons["back"]
        let player = app.buttons["player-back"]
        XCTAssertTrue(eventually(timeout: 30) { back.exists || player.exists }, "Choosing a Home card must leave Home.")
        remote.press(.menu)
        if player.exists { remote.press(.menu) }
        XCTAssertTrue(app.buttons["home-refresh"].waitForExistence(timeout: 20), "Menu must return to Home.")
        XCTAssertTrue(eventually(timeout: 10) { self.focusSignature() == card }, "Back must return focus to the Home card that was opened.")
        focus(home)
        remote.press(.select)
        XCTAssertTrue(app.buttons["home-refresh"].waitForExistence(timeout: 20), "Reselecting Home must stay on Home.")
        XCTAssertFalse(eventually(timeout: 4) { self.focusSignature() == card },
                       "Reselecting the active Home tab must not replay the earlier card.")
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
        let distribution = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Updates for Apple TV are installed'")).firstMatch
        XCTAssertTrue(distribution.exists, "Apple TV must explain how its builds are distributed.")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Build '")).firstMatch.exists,
                      "The About card must show the installed build.")
        XCTAssertFalse(app.buttons["check-updates"].exists, "Apple TV must not offer an update check.")
        XCTAssertFalse(app.buttons["install-update"].exists, "Apple TV must not offer an in-app install.")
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

    private var shellControls: [XCUIElement] {
        ["tab-home", "tab-library", "tab-tv", "tab-saved", "profile-menu",
         "Retry saving position", "Discard unsaved position"].map { app.buttons[$0] }
    }

    private func focusSignature() -> String {
        let element = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch
        guard element.exists else { return "" }
        return "\(element.identifier)|\(element.label)"
    }

    private func assertFocusIsHeldByThePanel(outside: [XCUIElement], _ panel: String) {
        XCTAssertTrue(eventually { !self.focusSignature().isEmpty && !outside.contains { $0.hasFocus } },
                      "Presenting \(panel) must move focus into it.")
        for direction in [XCUIRemote.Button.left, .left, .up, .up, .up, .left] {
            remote.press(direction)
            XCTAssertFalse(outside.contains { $0.hasFocus }, "Focus must not leave \(panel) while it is presented.")
        }
        XCTAssertFalse(focusSignature().isEmpty, "Focus must stay on a control inside \(panel).")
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
