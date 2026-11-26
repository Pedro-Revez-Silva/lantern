// swift-tools-version:5.9
// LanternCore: the shared, testable core of the native iOS/iPadOS and tvOS
// clients (contracts, strict HTTP, loopback media relay, lifetimes). The apps
// themselves are built from Lantern.xcodeproj, which compiles the same files.
import PackageDescription

let package = Package(
    name: "LanternCore",
    platforms: [.iOS(.v17), .tvOS(.v17), .macOS(.v14)],
    products: [.library(name: "LanternCore", targets: ["LanternCore"])],
    targets: [
        .target(name: "LanternCore", path: "Core/Sources/LanternCore"),
        .testTarget(
            name: "LanternCoreTests",
            dependencies: ["LanternCore"],
            path: "Core/Tests/LanternCoreTests",
            resources: [.copy("Fixtures")]
        ),
    ]
)
