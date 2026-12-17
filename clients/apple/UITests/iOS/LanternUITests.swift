import XCTest

final class LanternUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["--lantern-ui-test-reset"]
        app.launch()
    }

    func testConnectScreenRefusesAmbiguousOrPublicCleartextAddresses() {
        let field = app.textFields["server-address"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("http://8.8.8.8")
        app.buttons["connect"].tap()
        XCTAssertTrue(app.staticTexts["notice"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["notice"].label.contains("unencrypted"))
    }

    func testRotationKeepsTheConnectScreenUsable() {
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(app.textFields["server-address"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["connect"].isHittable)
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(app.buttons["connect"].isHittable)
    }

    func testPairingShowsACodeAndStatusFromTheFixtureServer() throws {
        let origin = try fixtureOrigin()
        connect(origin: origin)
        XCTAssertTrue(app.staticTexts["pair-code"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["pair-status"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.switches["remember"].exists)
    }

    func testProfileShellShowsFourTabsAndNewIdentifiersWhenFixtureIsPaired() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        XCTAssertTrue(app.buttons["tab-library"].exists)
        XCTAssertTrue(app.buttons["tab-tv"].exists)
        XCTAssertTrue(app.buttons["tab-saved"].exists)
        XCTAssertTrue(app.buttons["profile-menu"].exists)
        app.buttons["tab-library"].tap()
        XCTAssertTrue(app.textFields["library-search"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["filters"].exists)
        app.buttons["tab-saved"].tap()
        XCTAssertTrue(app.staticTexts["Saved"].waitForExistence(timeout: 10))
        app.buttons["profile-menu"].tap()
        XCTAssertTrue(app.otherElements["update-card"].waitForExistence(timeout: 5) || app.staticTexts["About & updates"].exists)
    }

    func testPINLockedProfileRequiresPinEntry() throws {
        let origin = try fixtureOrigin()
        _ = try fixtureProfile()
        connect(origin: origin)
        let locked = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'profile-' AND label CONTAINS 'PIN'")).firstMatch
        XCTAssertTrue(locked.waitForExistence(timeout: 30), "Configured fixture did not expose a PIN-locked profile.")
        locked.tap()
        let pin = app.secureTextFields["pin"]
        XCTAssertTrue(pin.waitForExistence(timeout: 10))
        pin.tap()
        pin.typeText("00000000")
        let confirm = app.buttons["Confirm PIN"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.staticTexts["notice"].waitForExistence(timeout: 10) || pin.exists)
        XCTAssertTrue(pin.exists || app.buttons["Confirm PIN"].exists, "A rejected PIN must keep the viewer on the PIN screen.")
    }

    func testPlaybackOpensThePlayerAndReturns() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        let play = app.buttons.matching(NSPredicate(format: "identifier IN {'play', 'resume'}")).firstMatch
        XCTAssertTrue(play.waitForExistence(timeout: 15), "Configured fixture did not offer a playable Home item.")
        play.tap()
        XCTAssertTrue(app.buttons["player-back"].waitForExistence(timeout: 30), "Playback did not reach the player surface.")
        app.buttons["player-back"].tap()
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20) || app.buttons["back"].waitForExistence(timeout: 5))
    }

    func testProfileSwitchReturnsToProfilePickerAndBack() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        app.buttons["profile-menu"].tap()
        XCTAssertTrue(app.buttons["Switch profile"].waitForExistence(timeout: 5))
        app.buttons["Switch profile"].tap()
        let profileButton = app.buttons["profile-\(profile)"]
        XCTAssertTrue(profileButton.waitForExistence(timeout: 20))
        profileButton.tap()
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20))
    }

    func testRestrictedGuideSegmentAndRefresh() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        app.buttons["tab-tv"].tap()
        XCTAssertTrue(app.buttons["live-channels"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["live-recordings"].exists)
        app.buttons["live-recordings"].tap()
        XCTAssertTrue(app.staticTexts["Recordings"].waitForExistence(timeout: 15))
        app.buttons["live-channels"].tap()
        let refresh = app.buttons["refresh-guide"]
        XCTAssertTrue(refresh.waitForExistence(timeout: 15))
        refresh.tap()
        XCTAssertTrue(app.buttons["live-channels"].exists)
    }

    func testUpdateCardShowsTrustedState() throws {
        let origin = try fixtureOrigin()
        let profile = try fixtureProfile()
        pair(origin: origin, profile: profile)
        app.buttons["profile-menu"].tap()
        XCTAssertTrue(app.otherElements["update-card"].waitForExistence(timeout: 5) || app.staticTexts["About & updates"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["check-updates"].waitForExistence(timeout: 5))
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
        connect(origin: origin)
        let profileButton = app.buttons["profile-\(profile)"]
        if app.staticTexts["pair-code"].waitForExistence(timeout: 15) {
            XCTAssertTrue(profileButton.waitForExistence(timeout: 30), "The configured fixture did not approve this device automatically.")
        }
        XCTAssertTrue(profileButton.waitForExistence(timeout: 15))
        profileButton.tap()
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20))
    }

    private func connect(origin: String) {
        let field = app.textFields["server-address"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(origin)
        if origin.hasPrefix("http://") { app.switches["allow-cleartext"].tap() }
        app.buttons["connect"].tap()
    }
}
