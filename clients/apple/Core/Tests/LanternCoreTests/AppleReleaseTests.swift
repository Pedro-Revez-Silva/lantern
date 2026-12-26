import Foundation
@testable import LanternCore
import XCTest

final class AppleReleaseTests: XCTestCase {
    let origin = try! ServerOrigin.parse("https://lantern.example.net", allowLocalCleartext: false).get()
    let token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    let hash = String(repeating: "a", count: 64)

    func value(_ name: String) throws -> JSONValue {
        try JSON.parse(Fixture.data(name, subdirectory: "Fixtures/apple"))
    }

    func releaseFile(_ name: String = "release") throws -> JSONValue {
        try value(name)
    }

    func release() throws -> AppleRelease {
        try AppleRelease.read(try releaseFile(), expectedHome: origin)
    }

    func sideloadRelease() throws -> AppleRelease {
        try AppleRelease.read(try releaseFile("release-sideload"), expectedHome: origin)
    }

    func ticketValue(_ release: AppleRelease, token: String? = nil) -> JSONValue {
        let t = token ?? self.token
        return .object(JSONObject([
            ("buildNumber", .number(Double(release.buildNumber))),
            ("sha256", .string(release.sha256)),
            ("manifestPath", .string("/api/apple-app/manifest/\(t).plist")),
            ("expiresAt", .number(1_800_000_000_000)),
        ]))
    }

    func testReadsValidReleaseFixture() throws {
        let r = try release()
        XCTAssertEqual(r.schemaVersion, 1)
        XCTAssertEqual(r.bundleId, "local.lantern.apple")
        XCTAssertEqual(r.buildNumber, 9)
        XCTAssertEqual(r.versionName, "2026.12.9")
        XCTAssertEqual(r.sha256, hash)
        XCTAssertEqual(r.sizeBytes, 9_437_184)
        XCTAssertEqual(r.minOSVersion, OSVersionTuple(major: 17, minor: 0))
        XCTAssertEqual(r.minOSVersionText, "17.0")
        XCTAssertEqual(r.ipaPath, "/api/apple-app/9-\(hash).ipa")
        XCTAssertEqual(r.manifestPath, "/api/apple-app/manifest/{ticket}.plist")
        XCTAssertNil(r.altstoreSourcePath)
        XCTAssertEqual(r.homeServer, "https://lantern.example.net")
        XCTAssertEqual(r.distributionKind, .adhoc)
        XCTAssertTrue(r.allowsOTA)
        XCTAssertEqual(r.ipaFileName, "9-\(hash).ipa")
        let bytes = JSON.data(try JSON.parse(Fixture.data("release", subdirectory: "Fixtures/apple")))
        XCTAssertEqual(try AppleRelease.read(bytes, expectedHome: origin), r)
    }

    func testReadsSideloadReleaseFixture() throws {
        let r = try sideloadRelease()
        XCTAssertEqual(r.distributionKind, .sideload)
        XCTAssertNil(r.manifestPath)
        XCTAssertEqual(r.altstoreSourcePath, "/api/apple-app/altstore/{ticket}.json")
        XCTAssertFalse(r.allowsOTA)
    }

    func testRefusesEveryInvalidReleaseFixture() throws {
        let names = [
            "bad-altstore-path", "bad-build-fraction", "bad-build-large", "bad-build-zero", "bad-bundle",
            "bad-digest-length", "bad-digest-uppercase", "bad-home-alias", "bad-home-http", "bad-home-slash",
            "bad-ipa-path", "bad-kind", "bad-manifest-path", "bad-null-manifest-ota", "bad-os-leading-zero",
            "bad-os-major", "bad-os-short", "bad-schema", "bad-size-large", "bad-size-zero", "bad-version",
            "extra-field", "missing-sha256",
        ]
        for name in names {
            XCTAssertThrowsError(try AppleRelease.read(try value("invalid/\(name)"), expectedHome: origin), name)
        }
    }

    func testRequiresExactExpectedHome() throws {
        let other = try ServerOrigin.parse("https://other.example.net", allowLocalCleartext: false).get()
        XCTAssertThrowsError(try AppleRelease.read(try releaseFile(), expectedHome: other))
        XCTAssertThrowsError(try AppleRelease.read(try releaseFile(), expectedHome: "https://other.example.net"))
        XCTAssertEqual(try AppleRelease.read(try releaseFile(), expectedHome: "https://lantern.example.net"), try release())
        XCTAssertThrowsError(try AppleRelease.read(try releaseFile(), expectedHome: "http://lantern.example.net"))
    }

    func testVersionAndOSRules() throws {
        XCTAssertTrue(OSVersionTuple.parse("17.10")! > OSVersionTuple.parse("17.9")!)
        XCTAssertEqual(OSVersionTuple.parse("17.0"), OSVersionTuple.parse("17.0.0"))
        XCTAssertEqual(OSVersionTuple.parse("17.0")!.description, "17.0")
        XCTAssertEqual(OSVersionTuple.parse("17.0.1")!.description, "17.0.1")
        XCTAssertTrue(OSVersionTuple.parse("17.9")! < OSVersionTuple.parse("17.10")!)
        for invalid in ["", "17", "16.0", "100.0", "17.100", "17.0.100", "017.0", "17.00", "17.0.0.0", "17.a", "17.0 ", "+17.0", "17,0"] {
            XCTAssertNil(OSVersionTuple.parse(invalid), invalid)
        }
        for valid in ["17.0", "17.10", "99.99", "17.0.0", "17.10.5"] {
            XCTAssertNotNil(OSVersionTuple.parse(valid), valid)
        }
        XCTAssertTrue(AppleRelease.isVersionName("2026.12.9"))
        XCTAssertTrue(AppleRelease.isVersionName("0.0.0"))
        XCTAssertTrue(AppleRelease.isVersionName("9999.0.1"))
        for invalid in ["2026.12", "2026.12.9.1", "2026.012.9", "0001.0.0", "2026.-1.9", "2026.12.9 ", "2026.12345.9"] {
            XCTAssertFalse(AppleRelease.isVersionName(invalid), invalid)
        }
        XCTAssertTrue(AppleRelease.isLowercaseHex(hash, count: 64))
        XCTAssertFalse(AppleRelease.isLowercaseHex(String(repeating: "A", count: 64), count: 64))
        let newerOS = try AppleRelease.read(try releaseFile().setting(["minOSVersion"], "17.10"), expectedHome: origin)
        XCTAssertTrue(try AppleRelease.read(try releaseFile().setting(["minOSVersion"], "17.9"), expectedHome: origin).minOSVersion < newerOS.minOSVersion)
    }

    func testUpdateDecisionOrderingChannelAndOS() throws {
        let r = try release()
        let os17 = try XCTUnwrap(OSVersionTuple.parse("17.0"))
        let same = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 9, distributionKind: .adhoc, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: same), .current)
        let later = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 10, distributionKind: .adhoc, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: later), .current)
        let eligible = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 8, distributionKind: .adhoc, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: eligible), .compatible(r))
        let lowOS = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 8, distributionKind: .adhoc, osVersion: OSVersionTuple(major: 16, minor: 9))
        let os17_0 = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 8, distributionKind: .adhoc, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: os17_0), .compatible(r))
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: lowOS), .requiresNewerOS(r))
        let higherFloor = try AppleRelease.read(try releaseFile().setting(["minOSVersion"], "17.10"), expectedHome: origin)
        let os17_9 = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 8, distributionKind: .adhoc, osVersion: OSVersionTuple.parse("17.9")!)
        XCTAssertEqual(AppleUpdateDecision.decide(release: higherFloor, installed: os17_9), .requiresNewerOS(higherFloor))
        let wrongKind = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 8, distributionKind: .enterprise, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: wrongKind), .wrongChannel)
        let wrongBundle = InstalledAppleBuild(bundleIdentifier: "local.lantern.other", buildNumber: 8, distributionKind: .adhoc, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: wrongBundle), .wrongChannel)
        let noChannel = InstalledAppleBuild(bundleIdentifier: "local.lantern.apple", buildNumber: 8, distributionKind: nil, osVersion: os17)
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: noChannel), .wrongChannel)
        let reSigned = InstalledAppleBuild(bundleIdentifier: "com.revoked.runtime", originalBundleIdentifier: "local.lantern.apple", buildNumber: 8,
                                           distributionKind: .sideload, osVersion: os17, isReSigned: true)
        let sideload = try sideloadRelease()
        XCTAssertEqual(AppleUpdateDecision.decide(release: sideload, installed: reSigned), .compatible(sideload))
        XCTAssertEqual(AppleUpdateDecision.decide(release: r, installed: reSigned), .wrongChannel)
        let reSignedWrongOriginal = InstalledAppleBuild(bundleIdentifier: "com.revoked.runtime", originalBundleIdentifier: "local.other",
                                                        buildNumber: 8, distributionKind: .sideload, osVersion: os17, isReSigned: true)
        XCTAssertEqual(AppleUpdateDecision.decide(release: sideload, installed: reSignedWrongOriginal), .wrongChannel)
    }

    func testInstallTicketValidation() throws {
        let r = try release()
        let ticket = try InstallTicket.read(ticketValue(r), release: r)
        XCTAssertEqual(ticket.buildNumber, 9)
        XCTAssertEqual(ticket.sha256, hash)
        XCTAssertEqual(ticket.manifestToken, token)
        XCTAssertEqual(ticket.manifestPath, "/api/apple-app/manifest/\(token).plist")
        XCTAssertEqual(ticket.expiresAt, 1_800_000_000_000)
        let sideload = try sideloadRelease()
        XCTAssertThrowsError(try InstallTicket.read(ticketValue(sideload), release: sideload))
        for (path, value) in [("buildNumber", JSONValue.number(8)), ("sha256", .string(String(repeating: "b", count: 64))),
                              ("manifestPath", .string("/api/apple-app/manifest/\(token).plist/extra")),
                              ("manifestPath", .string("https://lantern.example.net/api/apple-app/manifest/\(token).plist")),
                              ("manifestPath", .string("/api/apple-app/manifest/\(String(token.dropLast())).plist")),
                              ("expiresAt", .number(0)), ("expiresAt", .number(-1)), ("expiresAt", .number(1.5)),
                              ("expiresAt", .number(9_007_199_254_740_992)), ("expiresAt", .number(9_007_199_254_740_991)),
                              ("expiresAt", .string("1800000000000")), ("manifestPath", .null)] as [(String, JSONValue)]
        {
            var object = try XCTUnwrap(ticketValue(r).objectValue)
            object[path] = value
            if path == "expiresAt", value == .number(9_007_199_254_740_991) {
                XCTAssertNoThrow(try InstallTicket.read(.object(object), release: r))
            } else {
                XCTAssertThrowsError(try InstallTicket.read(.object(object), release: r), "\(path)=\(JSON.serialize(value))")
            }
        }
        let nonCanonical = token.dropLast() + "9"
        XCTAssertThrowsError(try InstallTicket.read(ticketValue(r, token: String(nonCanonical)), release: r))
        var extra = try XCTUnwrap(ticketValue(r).objectValue)
        extra["extra"] = true
        XCTAssertThrowsError(try InstallTicket.read(.object(extra), release: r))
    }

    func testStoreGrantAndSummaries() throws {
        let r = try sideloadRelease()
        let grantValue: JSONValue = .object(JSONObject([
            ("id", .string(String(repeating: "b", count: 32))),
            ("sourcePath", .string("/api/apple-app/altstore/\(token).json")),
            ("expiresAt", .number(1_800_000_000_000)),
            ("buildNumber", .number(9)),
            ("sha256", .string(hash)),
        ]))
        let grant = try StoreGrant.read(grantValue, release: r)
        XCTAssertEqual(grant.id, String(repeating: "b", count: 32))
        XCTAssertEqual(grant.sourceToken, token)
        XCTAssertEqual(grant.sourcePath, "/api/apple-app/altstore/\(token).json")
        XCTAssertEqual(grant.expiresAt, 1_800_000_000_000)
        XCTAssertEqual(grant.buildNumber, 9)
        XCTAssertEqual(grant.sha256, hash)
        XCTAssertThrowsError(try StoreGrant.read(grantValue, release: try release()))
        let noSource = try AppleRelease.read(try releaseFile("release-sideload").setting(["altstoreSourcePath"], .null), expectedHome: origin)
        XCTAssertThrowsError(try StoreGrant.read(grantValue, release: noSource))
        var object = try XCTUnwrap(grantValue.objectValue)
        object["id"] = .string(String(repeating: "B", count: 32))
        XCTAssertThrowsError(try StoreGrant.read(.object(object), release: r))
        object = try XCTUnwrap(grantValue.objectValue)
        object["sourcePath"] = .string("/api/apple-app/altstore/\(String(token.dropLast())).json")
        XCTAssertThrowsError(try StoreGrant.read(.object(object), release: r))
        object = try XCTUnwrap(grantValue.objectValue)
        object["sourcePath"] = .string("https://lantern.example.net/api/apple-app/altstore/\(token).json")
        XCTAssertThrowsError(try StoreGrant.read(.object(object), release: r))
        object = try XCTUnwrap(grantValue.objectValue)
        object["buildNumber"] = .number(10)
        XCTAssertThrowsError(try StoreGrant.read(.object(object), release: r))
        object = try XCTUnwrap(grantValue.objectValue)
        object["expiresAt"] = .number(0)
        XCTAssertThrowsError(try StoreGrant.read(.object(object), release: r))
        let summary: JSONValue = .object(JSONObject([
            ("id", .string(String(repeating: "c", count: 32))),
            ("createdAt", .number(1_700_000_000_000)),
            ("expiresAt", .number(1_800_000_000_000)),
        ]))
        let read = try StoreGrantSummary.read(summary)
        XCTAssertEqual(read.id, String(repeating: "c", count: 32))
        XCTAssertEqual(read.createdAt, 1_700_000_000_000)
        XCTAssertEqual(read.expiresAt, 1_800_000_000_000)
        let list = try StoreGrantSummary.readList(.object(JSONObject([("items", .array([summary]))])))
        XCTAssertEqual(list, [read])
        XCTAssertEqual(try StoreGrantSummary.readList(.object(JSONObject([("items", .array([]))]))), [])
        let expiredItem = try XCTUnwrap(summary.objectValue).setting("expiresAt", 1_700_000_000_000)
        XCTAssertThrowsError(try StoreGrantSummary.read(.object(expiredItem)))
        let badID = try XCTUnwrap(summary.objectValue).setting("id", "xyz")
        XCTAssertThrowsError(try StoreGrantSummary.read(.object(badID)))
        let extra = try XCTUnwrap(summary.objectValue).setting("extra", true)
        XCTAssertThrowsError(try StoreGrantSummary.read(.object(extra)))
        XCTAssertThrowsError(try StoreGrantSummary.readList(.object(JSONObject([("items", .number(1))]))))
        XCTAssertThrowsError(try StoreGrantSummary.readList(.object(JSONObject([("items", .array([.number(1)]))]))))
    }

    func testInstallLinksEncodeExactlyOnce() throws {
        let r = try release()
        let ticket = try InstallTicket.read(ticketValue(r), release: r)
        let manifestLink = try XCTUnwrap(AppleInstallLink.manifest(ticket: ticket, origin: origin))
        let nested = "https://lantern.example.net/api/apple-app/manifest/\(token).plist"
        XCTAssertEqual(manifestLink.absoluteString, "itms-services://?action=download-manifest&url=" + URIEncoding.component(nested))
        let encoded = String(manifestLink.absoluteString.dropFirst("itms-services://?action=download-manifest&url=".count))
        XCTAssertEqual(encoded.removingPercentEncoding, nested)
        XCTAssertFalse(encoded.contains("%25"))
        let sideload = try sideloadRelease()
        let grantValue: JSONValue = .object(JSONObject([
            ("id", .string(String(repeating: "d", count: 32))),
            ("sourcePath", .string("/api/apple-app/altstore/\(token).json")),
            ("expiresAt", .number(1_800_000_000_000)),
            ("buildNumber", .number(9)),
            ("sha256", .string(hash)),
        ]))
        let grant = try StoreGrant.read(grantValue, release: sideload)
        let source = "https://lantern.example.net/api/apple-app/altstore/\(token).json"
        for store in AppleStoreLink.allCases {
            let link = try XCTUnwrap(AppleInstallLink.source(grant: grant, origin: origin, store: store))
            XCTAssertEqual(link.absoluteString, store.urlPrefix + URIEncoding.component(source))
            XCTAssertEqual(String(link.absoluteString.dropFirst(store.urlPrefix.count)).removingPercentEncoding, source)
        }
        let local = try ServerOrigin.parse("http://192.168.1.2:3000", allowLocalCleartext: true).get()
        XCTAssertNil(AppleInstallLink.manifest(ticket: ticket, origin: local))
        XCTAssertNil(AppleInstallLink.source(grant: grant, origin: local, store: .sideStore))
        let badTicket = InstallTicket(buildNumber: ticket.buildNumber, sha256: ticket.sha256,
                                      manifestPath: "/api/apple-app/manifest/\(token).plist/extra", manifestToken: token, expiresAt: ticket.expiresAt)
        XCTAssertNil(AppleInstallLink.manifest(ticket: badTicket, origin: origin))
        let badGrant = StoreGrant(id: grant.id, sourcePath: "/api/apple-app/altstore/\(token).json/extra", sourceToken: token,
                                  expiresAt: grant.expiresAt, buildNumber: grant.buildNumber, sha256: grant.sha256)
        XCTAssertNil(AppleInstallLink.source(grant: badGrant, origin: origin, store: .altStoreClassic))
    }

    func testDistributionEndpointAllowlistAndLimits() throws {
        let issuance: JSONValue = ["buildNumber": .number(9), "sha256": .string(hash)]
        XCTAssertEqual(DistributionEndpoint.resolve(path: "apple-app/release", method: "GET", body: nil),
                       DistributionEndpoint(path: "/api/apple-app/release", method: "GET", maxBytes: 4096))
        XCTAssertEqual(DistributionEndpoint.resolve(path: "/api/apple-app/release", method: "GET", body: nil),
                       DistributionEndpoint(path: "/api/apple-app/release", method: "GET", maxBytes: 4096))
        XCTAssertEqual(DistributionEndpoint.resolve(path: "apple-app/install-ticket", method: "POST", body: issuance),
                       DistributionEndpoint(path: "/api/apple-app/install-ticket", method: "POST", maxBytes: 4096))
        XCTAssertEqual(DistributionEndpoint.resolve(path: "apple-app/altstore-grants", method: "POST", body: issuance),
                       DistributionEndpoint(path: "/api/apple-app/altstore-grants", method: "POST", maxBytes: 4096))
        XCTAssertEqual(DistributionEndpoint.resolve(path: "apple-app/altstore-grants", method: "GET", body: nil),
                       DistributionEndpoint(path: "/api/apple-app/altstore-grants", method: "GET", maxBytes: 16384))
        let id = String(repeating: "a", count: 32)
        XCTAssertEqual(DistributionEndpoint.resolve(path: "apple-app/altstore-grants/\(id)", method: "DELETE", body: nil),
                       DistributionEndpoint(path: "/api/apple-app/altstore-grants/\(id)", method: "DELETE", maxBytes: 4096))
        for (path, method, body) in [("apple-app/release", "POST", nil), ("apple-app/release", "GET", issuance),
                                     ("apple-app/release?x=1", "GET", nil), ("apple-app/release/", "GET", nil),
                                     ("apple-app/manifest/\(token).plist", "GET", nil),
                                     ("apple-app/install-ticket", "POST", nil),
                                     ("apple-app/install-ticket", "POST", .object(JSONObject([("buildNumber", 9)]))),
                                     ("apple-app/install-ticket", "POST", .object(JSONObject([("buildNumber", 0), ("sha256", .string(hash))]))),
                                     ("apple-app/install-ticket", "POST", .object(JSONObject([("buildNumber", 9), ("sha256", .string(String(repeating: "A", count: 64)))]))),
                                     ("apple-app/altstore-grants/\(id)", "DELETE", issuance),
                                     ("apple-app/altstore-grants/\(String(id.dropLast()))", "DELETE", nil),
                                     ("apple-app/altstore-grants/\(id.uppercased())", "DELETE", nil),
                                     ("apple-app/altstore-grants/\(id)/extra", "DELETE", nil),
                                     ("https://lantern.example.net/api/apple-app/release", "GET", nil)] as [(String, String, JSONValue?)]
        {
            XCTAssertNil(DistributionEndpoint.resolve(path: path, method: method, body: body), "\(method) \(path)")
        }
    }
}
