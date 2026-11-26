import XCTest

/// Apple TV journeys driven by the Siri Remote only (no touch). Server journeys
/// need `LANTERN_FIXTURE_ORIGIN` as in the iOS suite and are skipped without it.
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
        // Some element has focus without any touch input.
        let focused = app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true"))
        XCTAssertTrue(focused.waitForExistence(timeout: 5))
        remote.press(.down)
        remote.press(.down)
        XCTAssertTrue(app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true")).exists)
    }

    func testPairingWithTheRemote() throws {
        guard let origin = ProcessInfo.processInfo.environment["LANTERN_FIXTURE_ORIGIN"] else {
            throw XCTSkip("LANTERN_FIXTURE_ORIGIN is not set: no isolated Lantern fixture for this run.")
        }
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
        XCTAssertTrue(app.staticTexts["pair-code"].waitForExistence(timeout: 15))
    }
}
