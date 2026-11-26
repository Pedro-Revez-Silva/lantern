import Foundation
@testable import LanternCore
import XCTest

final class JSONTests: XCTestCase {
    func testKeepsTheDistinctionsContractsNeed() throws {
        let value = try JSON.parse(#"{"a":null,"b":true,"c":1,"d":1.5,"e":"1","f":4294967297,"g":[1.0]}"#).objectValue!
        XCTAssertTrue(value.isNull("a"))
        XCTAssertFalse(value.has("missing"))
        XCTAssertEqual(value["b"], .bool(true))
        XCTAssertNotEqual(value["b"], .number(1), "a boolean is never a number")
        XCTAssertTrue(value["c"]!.isExactly(1))
        XCTAssertFalse(value["d"]!.isExactly(1))
        XCTAssertFalse(value["e"]!.isExactly(1))
        XCTAssertFalse(value["f"]!.isExactly(1), "no 32-bit wrap")
        XCTAssertNil(value.exactInt("f"))
        XCTAssertEqual(value["g"], .array([.number(1)]))
    }

    func testRefusesMalformedOrAmbiguousReplies() {
        for text in [#"{"a":1,"a":2}"#, "[1,]", "{\"a\":01}", "1 2", "\u{FEFF}{}", #""\ud800""#, "NaN", "{'a':1}", "[1e999]",
                     String(repeating: "[", count: 100) + String(repeating: "]", count: 100)]
        {
            XCTAssertThrowsError(try JSON.parse(text), text)
        }
    }

    func testObjectEqualityIgnoresKeyOrderButNotNullVersusMissing() throws {
        XCTAssertEqual(try JSON.parse(#"{"a":1,"b":2}"#), try JSON.parse(#"{"b":2,"a":1.0}"#))
        XCTAssertNotEqual(try JSON.parse(#"{"a":null}"#), try JSON.parse("{}"))
    }

    func testSerializationRoundTripsAndPrintsNumbersLikeJavaScript() throws {
        let text = #"{"s":"a\"b\\c\n","n":[0,3,2.5,-1,1e-7],"t":true,"z":null}"#
        XCTAssertEqual(try JSON.parse(JSON.serialize(try JSON.parse(text))), try JSON.parse(text))
        XCTAssertEqual(JSON.numberText(3), "3")
        XCTAssertEqual(JSON.numberText(2.5), "2.5")
        XCTAssertEqual(JSON.numberText(1e-7), "1e-7")
    }
}

final class ServerOriginTests: XCTestCase {
    func origin(_ text: String, cleartext: Bool = false) -> ServerOrigin? {
        try? ServerOrigin.parse(text, allowLocalCleartext: cleartext).get()
    }

    func problem(_ text: String, cleartext: Bool = false) -> ServerOrigin.Problem? {
        if case let .failure(problem) = ServerOrigin.parse(text, allowLocalCleartext: cleartext) { return problem }
        return nil
    }

    func testAcceptsExactOrigins() {
        XCTAssertEqual(origin("https://Lantern.Example.net")?.value, "https://lantern.example.net")
        XCTAssertEqual(origin("https://lantern.example.net/")?.value, "https://lantern.example.net")
        XCTAssertEqual(origin("https://lantern.example.net:443")?.value, "https://lantern.example.net")
        XCTAssertEqual(origin("https://lantern.example.net:8443")?.port, 8443)
        XCTAssertEqual(origin("http://192.168.1.20:3000", cleartext: true)?.value, "http://192.168.1.20:3000")
        XCTAssertEqual(origin("http://tv.local", cleartext: true)?.value, "http://tv.local")
        XCTAssertEqual(origin("http://[FE80:0:0::1]:80", cleartext: true)?.value, "http://[fe80::1]")
        XCTAssertEqual(origin("https://[2001:db8::1]:8443")?.value, "https://[2001:db8::1]:8443")
    }

    func testRefusesAnythingThatWouldBeRewritten() {
        XCTAssertEqual(problem(""), .empty)
        XCTAssertEqual(problem("lantern.example.net"), .malformed)
        XCTAssertEqual(problem("ftp://lantern.example.net"), .scheme)
        XCTAssertEqual(problem("https://user:pw@lantern.example.net"), .credentials)
        XCTAssertEqual(problem("https://lantern.example.net/app"), .path)
        XCTAssertEqual(problem("https://lantern.example.net?x=1"), .path)
        XCTAssertEqual(problem("https://lantern.example.net#x"), .path)
        XCTAssertEqual(problem("https://lantern.example.net\\@evil.example"), .malformed)
        XCTAssertEqual(problem("https://lantern.example.net:0"), .malformed)
        XCTAssertEqual(problem("https://lantern.example.net:65536"), .malformed)
        XCTAssertEqual(problem("https://lantern.example.net:+80"), .malformed)
        XCTAssertEqual(problem("https://exämple.net"), .internationalized)
        XCTAssertEqual(problem("http://192.168.1.2"), .cleartextNotChosen)
        XCTAssertEqual(problem("http://8.8.8.8", cleartext: true), .cleartextPublic)
        XCTAssertEqual(problem("http://lantern.example.net", cleartext: true), .cleartextPublic)
        // Ambiguous IPv4 spellings never parse as a different address.
        for ambiguous in ["http://0x7f.0.0.1", "http://127.1", "http://017.0.0.1", "http://192.168.001.2", "http://2130706433",
                          "http://192.168.1.256", "http://1.2.3.4.5", "http://[::1%25lo0]"]
        {
            XCTAssertEqual(problem(ambiguous, cleartext: true), .malformed, ambiguous)
        }
    }

    func testLocalClassification() {
        for local in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "::1", "fd00::1", "fe80::1",
                      "localhost", "box.local"]
        {
            XCTAssertTrue(ServerOrigin.isLocalHost(local), local)
        }
        for remote in ["172.32.0.1", "8.8.8.8", "100.64.0.1", "2001:db8::1", "::ffff:192.168.0.1", "example.net"] {
            XCTAssertFalse(ServerOrigin.isLocalHost(remote), remote)
        }
    }

    func testRestoreAndOwnership() throws {
        let https = try XCTUnwrap(origin("https://lantern.example.net:8443"))
        XCTAssertEqual(ServerOrigin.restore(https.value), https)
        XCTAssertNil(ServerOrigin.restore("https://lantern.example.net:8443/"))
        XCTAssertTrue(https.owns(URL(string: "https://lantern.example.net:8443/api/x")!))
        XCTAssertFalse(https.owns(URL(string: "https://lantern.example.net/api/x")!))
        XCTAssertFalse(https.owns(URL(string: "http://lantern.example.net:8443/api/x")!))
        XCTAssertFalse(https.owns(URL(string: "https://u@lantern.example.net:8443/api/x")!))
    }

    func testApiPathAdmission() throws {
        let https = try XCTUnwrap(origin("https://lantern.example.net"))
        XCTAssertEqual(try APIPath.url("bootstrap", on: https).absoluteString, "https://lantern.example.net/api/bootstrap")
        XCTAssertEqual(try APIPath.admit("/api/playback/a/master.m3u8?profile=p&x=1"), "/api/playback/a/master.m3u8?profile=p&x=1")
        for refused in ["/other", "https://evil.example/api/x", "//evil.example/api/x", "../x", "a/../b", "a/./b", "a//b", "a%2e%2e/b",
                        "a%2Fb", "a%5cb", "a\\b", "a#b", "a b", "a@b", "a%zz", "a%"]
        {
            XCTAssertThrowsError(try APIPath.url(refused, on: https), refused)
        }
    }
}

final class CredentialStoreTests: XCTestCase {
    let token = String(repeating: "a", count: 64)
    var now: Double = 1_000

    func store(_ vault: MemoryVault) -> CredentialStore { CredentialStore(vault: vault) { [unowned self] in self.now } }

    func testBoundToOriginAndExpiry() {
        let vault = MemoryVault()
        let credentials = store(vault)
        XCTAssertTrue(credentials.remember(origin: "https://a.example", token: token, expiresAt: 2_000))
        XCTAssertEqual(credentials.read(origin: "https://a.example")?.token, token)
        XCTAssertNil(credentials.read(origin: "https://a.example:8443"), "another origin never uses it")
        XCTAssertNil(vault.stored, "a mismatched record is removed")
        XCTAssertTrue(credentials.remember(origin: "https://a.example", token: token, expiresAt: 2_000))
        now = 3_000
        XCTAssertNil(credentials.read(origin: "https://a.example"), "an expired grant pairs again")
        XCTAssertNil(vault.stored)
    }

    func testRefusesBadInputAndUnavailableStorage() {
        let vault = MemoryVault(available: false)
        let credentials = store(vault)
        XCTAssertFalse(credentials.remember(origin: "https://a.example", token: token, expiresAt: 2_000), "visit-only connection")
        XCTAssertFalse(store(MemoryVault()).remember(origin: "https://a.example", token: "short", expiresAt: 2_000))
        XCTAssertFalse(store(MemoryVault()).remember(origin: "https://a.example", token: token, expiresAt: 500))
        let tampered = MemoryVault()
        tampered.stored = Data("{\"version\":2}".utf8)
        XCTAssertNil(store(tampered).read(origin: "https://a.example"))
        XCTAssertNil(tampered.stored)
    }

    func testForgetRemovesEverything() {
        let vault = MemoryVault()
        let credentials = store(vault)
        _ = credentials.remember(origin: "https://a.example", token: token, expiresAt: 2_000)
        XCTAssertTrue(credentials.forget())
        XCTAssertNil(vault.stored)
    }
}

final class CaptionTests: XCTestCase {
    func testParsesLanternWebVtt() {
        let cues = Vtt.parse("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500 line:90%\n<i>Hello</i> &amp; bye\n\n00:01:00,000 --> 00:01:01,000\nSecond\nline\n")
        XCTAssertEqual(cues, [Vtt.Cue(start: 1, end: 2.5, text: "Hello & bye"), Vtt.Cue(start: 60, end: 61, text: "Second\nline")])
        XCTAssertEqual(Vtt.active(cues, at: 1.5), "Hello & bye")
        XCTAssertEqual(Vtt.active(cues, at: 2.5), "")
    }

    func testExactLanguageMatchOnly() {
        XCTAssertTrue(Languages.matches("eng", "en"))
        XCTAssertTrue(Languages.matches("pt-PT", "pt_pt"))
        XCTAssertFalse(Languages.matches("pt-PT", "pt"), "generic pt never matches pt-PT")
        XCTAssertFalse(Languages.matches("en", "off"))
        XCTAssertFalse(Languages.matches("und", "und"))
    }
}
