import XCTest

/// iPhone/iPad journeys driven by touch. Server journeys need an isolated
/// Lantern fixture (production handler, generated media) reachable from the
/// simulator: set `LANTERN_FIXTURE_ORIGIN` (passed to the test runner as
/// `TEST_RUNNER_LANTERN_FIXTURE_ORIGIN`). Without it those tests are skipped,
/// never reported as passed.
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

    func testPairingShowsACodeFromTheFixtureServer() throws {
        guard let origin = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_ORIGIN"] else {
            throw XCTSkip("LANTERN_FIXTURE_ORIGIN is not set: no isolated Lantern fixture for this run.")
        }
        let field = app.textFields["server-address"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(origin)
        if origin.hasPrefix("http://") { app.switches["allow-cleartext"].tap() }
        app.buttons["connect"].tap()
        XCTAssertTrue(app.staticTexts["pair-code"].waitForExistence(timeout: 15))
    }
}
