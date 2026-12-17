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
        XCTAssertTrue(app.switches["remember"].exists)
    }

    func testProfileShellExposesFourTabsToTheRemoteWhenFixtureIsPaired() throws {
        let origin = try fixtureOrigin()
        guard let profile = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_PROFILE"], !profile.isEmpty else {
            throw XCTSkip("LANTERN_FIXTURE_PROFILE is not set: no fixture profile for the shell journey.")
        }
        connectForPairing(origin: origin)
        if app.staticTexts["pair-code"].waitForExistence(timeout: 15) {
            let pending = app.buttons["profile-\(profile)"]
            if !pending.waitForExistence(timeout: 30) {
                throw XCTSkip("The fixture did not approve this device automatically, so the shell journey could not continue.")
            }
        }
        let profileButton = app.buttons["profile-\(profile)"]
        XCTAssertTrue(profileButton.waitForExistence(timeout: 15))
        for _ in 0 ..< 12 where !profileButton.hasFocus { remote.press(.down) }
        if !profileButton.hasFocus {
            for _ in 0 ..< 12 where !profileButton.hasFocus { remote.press(.up) }
        }
        XCTAssertTrue(profileButton.hasFocus)
        remote.press(.select)
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["tab-library"].exists)
        XCTAssertTrue(app.buttons["tab-tv"].exists)
        XCTAssertTrue(app.buttons["tab-saved"].exists)
        XCTAssertTrue(app.buttons["profile-menu"].exists)
        let focused = app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true"))
        XCTAssertTrue(focused.waitForExistence(timeout: 5))
    }

    private func fixtureOrigin() throws -> String {
        guard let origin = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_ORIGIN"], !origin.isEmpty else {
            throw XCTSkip("LANTERN_FIXTURE_ORIGIN is not set: no isolated Lantern fixture for this run.")
        }
        return origin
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
