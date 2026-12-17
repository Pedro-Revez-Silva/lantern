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
        guard let profile = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_PROFILE"], !profile.isEmpty else {
            throw XCTSkip("LANTERN_FIXTURE_PROFILE is not set: no fixture profile for the shell journey.")
        }
        connect(origin: origin)
        if app.staticTexts["pair-code"].waitForExistence(timeout: 15) {
            let pending = app.buttons["profile-\(profile)"]
            if !pending.waitForExistence(timeout: 30) {
                throw XCTSkip("The fixture did not approve this device automatically, so the shell journey could not continue.")
            }
        }
        let profileButton = app.buttons["profile-\(profile)"]
        XCTAssertTrue(profileButton.waitForExistence(timeout: 15))
        profileButton.tap()
        XCTAssertTrue(app.buttons["tab-home"].waitForExistence(timeout: 20))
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

    private func fixtureOrigin() throws -> String {
        guard let origin = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_ORIGIN"], !origin.isEmpty else {
            throw XCTSkip("LANTERN_FIXTURE_ORIGIN is not set: no isolated Lantern fixture for this run.")
        }
        return origin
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
