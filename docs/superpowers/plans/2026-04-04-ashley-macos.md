# Ashley macOS — Implementation Plan

**Goal:** Build `ashley-macos` — a native Swift menu bar application that bundles `ashley-core`, manages its lifecycle, and acts as the authorized notification authority for macOS.

**Architecture:** A lightweight SwiftUI wrapper using `MenuBarExtra`. It spawns `ashley-core` as a child process, monitors its health via `NSPipe`, and provides a native window for the Chat UI (initially a `WKWebView`).

---

## Design Spec

### 1. Process Management
- **Process:** `ashley-macos` spawns `ashley-core` (Rust binary) bundled inside the `.app` package.
- **Monitoring:** Captures `stdout` to detect the `ASHLEY_READY` signal. Restarts backend on crash with exponential backoff.
- **Environment:** Injects `ASHLEY_DATA_DIR` and `ASHLEY_SOCKET_PATH`.

### 2. Notification Authority
- **Bundle ID:** `com.ashley.macos`.
- **Permissions:** Requests `UNAuthorizationOptions.alert` and `.sound` on launch.
- **Wiring:** `ashley-core` currently calls `osascript` (shelling out). Since `ashley-macos` is the parent process and has the Bundle ID, notifications from child processes (or osascript calls targeting this app) will be correctly associated and displayed.
- **Future:** App shell connects to `/tmp/ashley.sock` as an IPC client to receive direct `Notify` signals.

### 3. UI Layer
- **Menu Bar:** System tray icon with status (Ready/Starting/Error).
- **Menu Items:** "Open Ashley", "Restart Backend", "Quit".
- **Chat Window:** A floating utility window with a `WKWebView`. The WebView will eventually host the agent interface.

### 4. Build Strategy
- **Swift Package Manager (SPM):** Used for the macOS app.
- **Build Script:** `scripts/build-macos.sh` to compile Rust backend, copy into Swift resources, and build the `.app`.

---

## File Map (New Project)

```
ashley/
├── ashley-macos/
│   ├── AshleyApp.swift                 # Entry point, MenuBarExtra setup
│   ├── CoreProcessManager.swift        # Spawns/monitors ashley-core
│   ├── NotificationManager.swift       # UNUserNotificationCenter wrapper
│   ├── ChatWindowController.swift      # Manages the WKWebView window
│   ├── Resources/
│   │   └── ashley-core                 # Bundled Rust binary (added at build time)
│   └── Info.plist                      # LSUIElement=1, BundleID
└── scripts/
    └── build-macos.sh                  # Automation script
```

---

## Task 1: macOS Project Scaffolding

- [ ] **Step 1: Create the Swift project directory**
- [ ] **Step 2: Create a minimal Info.plist**
  - Set `LSUIElement` to `1` (Menu bar app).
  - Set `CFBundleIdentifier` to `com.ashley.macos`.
- [ ] **Step 3: Create the basic App entry point**

```swift
// ashley-macos/AshleyApp.swift
import SwiftUI

@main
struct AshleyApp: App {
    @StateObject private var processManager = CoreProcessManager()
    
    var body: some Scene {
        MenuBarExtra("Ashley", systemImage: "brain.head.profile") {
            Button("Open Ashley") {
                ChatWindowController.shared.show()
            }
            Divider()
            Button("Restart Backend") {
                processManager.restart()
            }
            Button("Quit") {
                processManager.stop()
                NSApplication.shared.terminate(nil)
            }
        }
    }
}
```

---

## Task 2: Core Process Manager

- [ ] **Step 1: Implement the Process wrapper**
  - Use `Foundation.Process`.
  - Handle `NSPipe` for `stdout` to find `ASHLEY_READY`.
  - Monitor `terminationHandler`.

```swift
// ashley-macos/CoreProcessManager.swift (Conceptual)
class CoreProcessManager: ObservableObject {
    private var process: Process?
    
    func start() {
        let p = Process()
        p.executableURL = Bundle.main.url(forResource: "ashley-core", withExtension: nil)
        p.environment = ProcessInfo.processInfo.environment // merge with ASHLEY_* vars
        
        let pipe = Pipe()
        p.standardOutput = pipe
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if let str = String(data: data, encoding: .utf8), str.contains("ASHLEY_READY") {
                print("Backend Ready!")
            }
        }
        
        try? p.run()
        self.process = p
    }
}
```

---

## Task 3: Notification Integration

- [ ] **Step 1: Implement NotificationManager**
  - Call `UNUserNotificationCenter.current().requestAuthorization`.
  - Provide a test function to verify delivery.

---

## Task 4: Chat UI (WKWebView)

- [ ] **Step 1: Create ChatWindowController**
  - `NSWindow` with `level = .floating`.
  - `WKWebView` loading `about:blank` for now (or a local "Hello Ashley" HTML).

---

## Task 5: Build Automation

- [ ] **Step 1: Create scripts/build-macos.sh**
  - `cargo build --release -p ashley-core`
  - `mkdir -p ashley-macos/Resources`
  - `cp target/release/ashley-core ashley-macos/Resources/`
  - `swift build` (or `xcodebuild`)

---

## Verification Plan

1. **Launch:** Run `build-macos.sh`, open `Ashley.app`. Verify brain icon in menu bar.
2. **Backend:** Check Activity Monitor for `ashley-core`.
3. **Notifications:** Trigger a test notification via the menu or IPC. Verify it shows "Ashley" with the app icon.
4. **Window:** Click "Open Ashley", verify a window appears.
