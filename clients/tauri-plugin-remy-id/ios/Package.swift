// swift-tools-version:5.5
// The iOS part of tauri-plugin-remy-id: the sign-in sheet and Sign in with Apple
// (AuthenticationServices only, no third-party SDK). Built by the plugin's build.rs (swift-rs).
import PackageDescription

let package = Package(
  name: "tauri-plugin-remy-id",
  platforms: [.macOS(.v10_15), .iOS(.v15)],
  products: [
    .library(name: "tauri-plugin-remy-id", type: .static, targets: ["tauri-plugin-remy-id"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-remy-id",
      dependencies: [.byName(name: "Tauri")],
      path: "Sources")
  ]
)
