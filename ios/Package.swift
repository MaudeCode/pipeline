// swift-tools-version: 5.9
import PackageDescription

// Xcode compiles this same directory into Scheduler. SwiftPM tests it without an app host.
let package = Package(
    name: "SchedulerCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    targets: [
        .target(name: "SchedulerCore", path: "Scheduler/Core"),
        .testTarget(name: "SchedulerCoreTests", dependencies: ["SchedulerCore"])
    ]
)
