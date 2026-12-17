#if os(iOS)
import Foundation
import LanternCore
import UIKit

extension UpdateBuildContext {
    static func live() -> UpdateBuildContext {
        let info = Bundle.main.infoDictionary ?? [:]
        let bundleId = Bundle.main.bundleIdentifier ?? ""
        let buildText = (info["CFBundleVersion"] as? String) ?? ""
        let build = Int(buildText) ?? 0
        let kindText = (info["LanternDistributionKind"] as? String) ?? ""
        let kind = AppleDistributionKind(rawValue: kindText)
        let homeText = (info["LanternHomeServer"] as? String) ?? ""
        let trusted = trustedOrigin(from: homeText)
        let version = ProcessInfo.processInfo.operatingSystemVersion
        let os: OSVersionTuple
        if let parsed = OSVersionTuple.parse("\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)") {
            os = parsed
        } else {
            os = OSVersionTuple(major: max(17, min(99, version.majorVersion)),
                                minor: max(0, min(99, version.minorVersion)),
                                patch: max(0, min(99, version.patchVersion)))
        }
        #if DEBUG
        let debug = true
        #else
        let debug = false
        #endif
        let configured = !debug && kind != nil && trusted != nil && !bundleId.isEmpty && build > 0
        let reSigned = kind == .sideload
        let original = reSigned ? AppleRelease.bundleIdentifier : nil
        return UpdateBuildContext(bundleIdentifier: bundleId,
                                  originalBundleIdentifier: original,
                                  buildNumber: build,
                                  distributionKind: kind,
                                  osVersion: os,
                                  isReSigned: reSigned,
                                  trustedHome: trusted,
                                  isDebug: debug,
                                  isConfigured: configured)
    }
}

extension UpdateCoordinator {
    @MainActor
    static func systemOpen(_ url: URL, completion: @escaping @MainActor (Bool) -> Void) {
        UIApplication.shared.open(url, options: [:], completionHandler: completion)
    }
}
#endif
