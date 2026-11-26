#if canImport(CryptoKit)
import CryptoKit
#endif
import Foundation
@testable import LanternCore
import XCTest

/// The 148 root-prepared reference vectors (generated from the current pure
/// TypeScript contract helpers over recorded production-handler replies and
/// explicitly synthetic recording receipts) run through the Swift ports.
/// These prove port agreement only — not transport, timing, pairing or AVPlayer.
final class ContractVectorTests: XCTestCase {
    static let expectedSHA256 = "4ad61a950a8655ca0498cabc4048eb2e89bfad84168cdb47725fa5eb730ea1a9"
    static let expectedCounts: [String: Int] = [
        "vodOwnershipMode": 16, "recordingViewerMode": 11, "checkRecordingViewer": 29, "checkOwnedSession": 36,
        "partsOfferProblem": 16, "partsEchoProblem": 12, "catchupLeaseProblem": 12, "burnInModeProblem": 9, "negotiatedProblem": 7,
    ]

    var payload: JSONObject {
        Fixture.value("contract-vectors", subdirectory: "Fixtures").objectValue!
    }

    func testVectorFileIsTheVerifiedCopy() throws {
        #if canImport(CryptoKit)
        let data = Fixture.data("contract-vectors", subdirectory: "Fixtures")
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(digest, Self.expectedSHA256)
        #endif
        XCTAssertEqual(payload.string("format"), "lantern-native-contract-vectors-1")
        XCTAssertEqual(payload.array("vectors")?.count, 148)
    }

    func testEveryVectorMatchesTheSwiftPort() throws {
        var counts: [String: Int] = [:]
        var failures: [String] = []
        for item in payload.array("vectors") ?? [] {
            let vector = try XCTUnwrap(item.objectValue)
            let name = try XCTUnwrap(vector.string("name"))
            let checker = try XCTUnwrap(vector.string("checker"))
            let args = try XCTUnwrap(vector.array("args"))
            let expected = try XCTUnwrap(vector["expected"])
            counts[checker, default: 0] += 1
            let actual = Self.run(checker, args)
            if actual != expected { failures.append("\(checker): \(name) expected \(JSON.serialize(expected)) got \(JSON.serialize(actual))") }
        }
        XCTAssertEqual(failures, [], failures.joined(separator: "\n"))
        XCTAssertEqual(counts, Self.expectedCounts)
    }

    static func run(_ checker: String, _ args: [JSONValue]) -> JSONValue {
        switch checker {
        case "vodOwnershipMode":
            return .string(VodOwnership.mode(args[0]).rawValue)
        case "recordingViewerMode":
            return .string(RecordingViewers.mode(args[0].objectValue ?? JSONObject()).rawValue)
        case "checkRecordingViewer":
            let viewer = args.count > 3 ? args[3].stringValue : nil
            return .bool((try? RecordingViewers.check(args[0], recording: args[1].stringValue!, profile: args[2].stringValue!, viewer: viewer)) != nil)
        case "checkOwnedSession":
            guard let expected = args[0].objectValue else { return false }
            return .bool((try? VodOwnership.checkOwned(expected: expected, value: args[1], profile: args[2].stringValue!)) != nil)
        case "partsOfferProblem":
            return .bool(Parts.offerProblem(args[0].objectValue ?? JSONObject()) == nil)
        case "partsEchoProblem":
            let r = args[0].objectValue!
            let requested = Parts.Requested(partsId: r.string("partsId")!, versionKey: r.string("versionKey")!,
                                            count: r.exactInt("count")!, digest: r.string("digest")!)
            return .bool(Parts.echoProblem(requested, args[1].objectValue ?? JSONObject()) == nil)
        case "catchupLeaseProblem":
            let e = args[1].objectValue!
            let programme = e.object("programme")!
            let expected = Catchup.Expected(channelId: e.string("channelId")!, programmeId: programme.string("id")!,
                                            start: programme.string("start")!, end: programme.string("end")!,
                                            profileId: e.string("profileId")!, qualityCap: e.exactInt("qualityCap"))
            return .bool(Catchup.leaseProblem(args[0], expected) == nil)
        case "burnInModeProblem":
            let track = args[0].isNull ? nil : args[0].exactInt
            let mode = VodRequest.BurnInMode(rawValue: args[1].stringValue!)!
            return .bool(BurnIn.modeProblem(track: track, mode: mode, session: args[2].objectValue ?? JSONObject()) == nil)
        case "negotiatedProblem":
            guard let evidence = Capabilities.Evidence.read(args[1]) else { return false }
            return .bool(Capabilities.negotiatedProblem(offered: args[0].objectValue!, evidence: evidence, answer: args[2].objectValue!) == nil)
        default:
            return .string("unknown checker")
        }
    }
}

extension Fixture {
    static func value(_ name: String, subdirectory: String) -> JSONValue { try! JSON.parse(data(name, subdirectory: subdirectory)) }
}
