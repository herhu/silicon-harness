import AppKit
import ApplicationServices
import CoreImage
import Foundation
import SwiftUI

enum RemoteTransportKind: String, CaseIterable {
    case lan = "lan"
    case cloudflare = "cloudflare"

    var label: String {
        switch self {
        case .lan: return "Wi-Fi"
        case .cloudflare: return "Anywhere"
        }
    }
}

enum RemoteExecMode: String, CaseIterable {
    case hybrid = "hybrid"
    case direct = "direct"

    var label: String {
        switch self {
        case .hybrid: return "Hybrid"
        case .direct: return "Direct"
        }
    }
}

private struct RemoteStatePayload: Decodable {
    let active: Bool?
    let pid: Int?
    let port: Int?
    let transport: String?
    let mode: String?
    let effectiveMode: String?
    let screenLocked: Bool?
    let keepAwake: Bool?
    let url: String?
    let pairingUrl: String?
    let pairingExpiresAtMs: Double?
    let paired: Bool?
    let pairedDevice: String?
    let blockedAttempts: Int?
    let controlToken: String?
}

private struct RemoteInboxMessage: Decodable {
    let id: String
    let text: String
    let targetChatId: String?
    let createdAtMs: Double?
}

@MainActor
final class RemoteController: ObservableObject {
    @Published var isEnabled: Bool = false
    @Published var transport: RemoteTransportKind = .lan
    @Published var mode: RemoteExecMode = .hybrid
    @Published var keepAwake: Bool = true
    @Published var isStarting: Bool = false
    @Published var isPaired: Bool = false
    @Published var pairedDevice: String = ""
    @Published var pairingURL: String = ""
    @Published var baseURL: String = ""
    @Published var effectiveMode: String = "mirror"
    @Published var screenLocked: Bool = false
    @Published var blockedAttempts: Int = 0
    @Published var remainingSeconds: Int = 0
    @Published var errorMessage: String? = nil

    private var serverProcess: Process?
    private var pollTimer: Timer?
    private var externalWatcherTimer: Timer?
    private var stateDirURL: URL
    private var controlToken: String = ""
    private var serverPort: Int = 0
    private var pairingExpiresAtMs: Double = 0
    private var lastInjectedInboxId: String = ""
    private var activeChatIdProvider: (() -> String?)?
    private var toastHandler: ((String) -> Void)?

    init() {
        let envHome = ProcessInfo.processInfo.environment["SILICON_HARNESS_HOME"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let envHome, !envHome.isEmpty {
            stateDirURL = URL(fileURLWithPath: envHome, isDirectory: true)
        } else {
            stateDirURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".silicon-harness", isDirectory: true)
        }
        try? FileManager.default.createDirectory(at: stateDirURL, withIntermediateDirectories: true)
        observeScreenLockNotifications()
        writeHostStatus()
    }

    func configure(activeChatId: @escaping () -> String?, toast: @escaping (String) -> Void) {
        self.activeChatIdProvider = activeChatId
        self.toastHandler = toast
        writeHostStatus()
        startExternalWatcher()
    }

    private func startExternalWatcher() {
        externalWatcherTimer?.invalidate()
        let timer = Timer(timeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.checkForExternalRemoteSession()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        externalWatcherTimer = timer
        checkForExternalRemoteSession()
    }

    private func isPidAlive(_ pid: Int) -> Bool {
        guard pid > 0 else { return false }
        return kill(pid_t(pid), 0) == 0
    }

    private func checkForExternalRemoteSession() {
        guard !isEnabled, serverProcess == nil else { return }
        guard let data = try? Data(contentsOf: stateFileURL),
              let st = try? JSONDecoder().decode(RemoteStatePayload.self, from: data),
              st.active == true,
              let pid = st.pid,
              isPidAlive(pid) else {
            return
        }
        isEnabled = true
        isStarting = false
        serverPort = st.port ?? 0
        controlToken = st.controlToken ?? ""
        baseURL = st.url ?? ""
        pairingURL = st.pairingUrl ?? ""
        pairingExpiresAtMs = st.pairingExpiresAtMs ?? 0
        isPaired = st.paired ?? false
        pairedDevice = st.pairedDevice ?? "Phone"
        blockedAttempts = st.blockedAttempts ?? 0
        effectiveMode = st.effectiveMode ?? "mirror"
        startPolling()
        pollTick()
    }

    private var stateFileURL: URL { stateDirURL.appendingPathComponent("remote-state.json") }
    private var hostFileURL: URL { stateDirURL.appendingPathComponent("remote-host.json") }
    private var inboxFileURL: URL { stateDirURL.appendingPathComponent("remote-inbox.json") }

    private func observeScreenLockNotifications() {
        let center = DistributedNotificationCenter.default()
        center.addObserver(
            forName: NSNotification.Name("com.apple.screenIsLocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.screenLocked = true
                self?.writeHostStatus()
            }
        }
        center.addObserver(
            forName: NSNotification.Name("com.apple.screenIsUnlocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.screenLocked = false
                self?.writeHostStatus()
            }
        }
    }

    func writeHostStatus() {
        let lmsRunning = !NSRunningApplication
            .runningApplications(withBundleIdentifier: "ai.elementlabs.lmstudio")
            .isEmpty
        var obj: [String: Any] = [
            "screen_locked": screenLocked,
            "lms_running": lmsRunning,
            "updated_at_ms": Date().timeIntervalSince1970 * 1000.0,
        ]
        if let cid = activeChatIdProvider?(), !cid.isEmpty {
            obj["active_chat_id"] = cid
        }
        guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        try? data.write(to: hostFileURL, options: .atomic)
    }

    func setEnabled(_ on: Bool) {
        if on {
            startServer()
        } else {
            shutdown()
        }
    }

    func setTransport(_ next: RemoteTransportKind) {
        guard transport != next else { return }
        transport = next
        if isEnabled {
            startServer()
        }
    }

    func setMode(_ next: RemoteExecMode) {
        guard mode != next else { return }
        mode = next
        if isEnabled {
            startServer()
        }
    }

    func setKeepAwake(_ next: Bool) {
        guard keepAwake != next else { return }
        keepAwake = next
        if isEnabled {
            startServer()
        }
    }

    func startServer() {
        shutdown(keepError: false)
        guard let bin = Self.resolveRustBinary() else {
            errorMessage = "Rust binary missing — run install-rust-engine.sh"
            isEnabled = false
            return
        }
        errorMessage = nil
        isEnabled = true
        isStarting = true
        isPaired = false
        pairingURL = ""
        baseURL = ""
        blockedAttempts = 0

        var args = [
            "--remote",
            "--remote-transport", transport.rawValue,
            "--remote-mode", mode.rawValue,
        ]
        if keepAwake {
            args.append("--keep-awake")
        }
        if let cid = activeChatIdProvider?(), !cid.isEmpty {
            args.append(contentsOf: ["--remote-session", cid])
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: bin)
        proc.arguments = args
        let errPipe = Pipe()
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = errPipe
        proc.terminationHandler = { [weak self] p in
            Task { @MainActor in
                guard let self, self.serverProcess === p else { return }
                self.pollTimer?.invalidate()
                self.pollTimer = nil
                self.serverProcess = nil
                self.isStarting = false
                if self.isEnabled && p.terminationStatus != 0 {
                    let msg = String(
                        data: errPipe.fileHandleForReading.availableData,
                        encoding: .utf8
                    )?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Remote exited"
                    self.errorMessage = String(msg.prefix(90))
                    self.isEnabled = false
                }
            }
        }

        do {
            try proc.run()
            serverProcess = proc
            writeHostStatus()
            startPolling()
        } catch {
            errorMessage = error.localizedDescription
            isEnabled = false
            isStarting = false
        }
    }

    func requestNewQR() {
        guard isEnabled, serverPort > 0, !controlToken.isEmpty else {
            startServer()
            return
        }
        sendControlRequest(path: "/api/control/repair")
        toastHandler?("Minted new 1:1 QR code")
    }

    func shutdown(keepError: Bool = false) {
        pollTimer?.invalidate()
        pollTimer = nil
        if serverPort > 0 && !controlToken.isEmpty {
            sendControlRequest(path: "/api/control/stop")
        }
        if let p = serverProcess, p.isRunning {
            p.terminate()
        }
        serverProcess = nil
        isEnabled = false
        isStarting = false
        isPaired = false
        pairedDevice = ""
        pairingURL = ""
        baseURL = ""
        blockedAttempts = 0
        remainingSeconds = 0
        serverPort = 0
        controlToken = ""
        if !keepError {
            errorMessage = nil
        }
    }

    private func sendControlRequest(path: String) {
        guard let url = URL(string: "http://127.0.0.1:\(serverPort)\(path)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue(controlToken, forHTTPHeaderField: "X-Control-Token")
        req.timeoutInterval = 2.0
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }

    private func startPolling() {
        pollTimer?.invalidate()
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollTick()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        pollTimer = timer
    }

    private func pollTick() {
        writeHostStatus()
        if let data = try? Data(contentsOf: stateFileURL),
           let st = try? JSONDecoder().decode(RemoteStatePayload.self, from: data),
           st.active == true {
            if serverProcess == nil, let pid = st.pid, !isPidAlive(pid) {
                pollTimer?.invalidate()
                pollTimer = nil
                isEnabled = false
                isStarting = false
                isPaired = false
                return
            }
            isStarting = false
            serverPort = st.port ?? serverPort
            controlToken = st.controlToken ?? controlToken
            baseURL = st.url ?? ""
            pairingURL = st.pairingUrl ?? ""
            pairingExpiresAtMs = st.pairingExpiresAtMs ?? 0
            isPaired = st.paired ?? false
            pairedDevice = st.pairedDevice ?? "Phone"
            blockedAttempts = st.blockedAttempts ?? 0
            effectiveMode = st.effectiveMode ?? "mirror"
            if pairingExpiresAtMs > 0 {
                let rem = Int(ceil((pairingExpiresAtMs - Date().timeIntervalSince1970 * 1000.0) / 1000.0))
                remainingSeconds = max(0, rem)
            } else {
                remainingSeconds = 0
            }
        } else if serverProcess == nil {
            pollTimer?.invalidate()
            pollTimer = nil
            isEnabled = false
            isStarting = false
            isPaired = false
            return
        }
        checkInbox()
    }

    private func checkInbox() {
        guard !screenLocked else { return }
        guard let data = try? Data(contentsOf: inboxFileURL),
              let msg = try? JSONDecoder().decode(RemoteInboxMessage.self, from: data),
              msg.id != lastInjectedInboxId else {
            return
        }
        lastInjectedInboxId = msg.id
        try? FileManager.default.removeItem(at: inboxFileURL)
        injectPromptIntoLmStudio(msg.text)
    }

    private func injectPromptIntoLmStudio(_ text: String) {
        guard AXIsProcessTrusted() else {
            toastHandler?("Grant Accessibility for Live Mirror")
            return
        }
        guard let lmsApp = NSRunningApplication
            .runningApplications(withBundleIdentifier: "ai.elementlabs.lmstudio")
            .first else {
            return
        }
        let pb = NSPasteboard.general
        let previousText = pb.string(forType: .string)
        pb.clearContents()
        pb.setString(text, forType: .string)

        lmsApp.activate(options: [])
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) {
            Self.postKey(virtualKey: 9, flags: .maskCommand) // Cmd+V
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                Self.postKey(virtualKey: 36, flags: []) // Return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.30) {
                if let prev = previousText {
                    pb.clearContents()
                    pb.setString(prev, forType: .string)
                }
            }
        }
        toastHandler?("Phone → LM Studio ✓")
    }

    private static func postKey(virtualKey: CGKeyCode, flags: CGEventFlags) {
        let src = CGEventSource(stateID: .hidSystemState)
        if let down = CGEvent(keyboardEventSource: src, virtualKey: virtualKey, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: virtualKey, keyDown: false) {
            down.flags = flags
            up.flags = flags
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    func copyPairingURL() {
        let value = pairingURL.isEmpty ? baseURL : pairingURL
        guard !value.isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(value, forType: .string)
        toastHandler?("Copied pairing link")
    }

    nonisolated static func generateQRImage(from string: String, scale: CGFloat = 6.0) -> NSImage? {
        guard !string.isEmpty, let data = string.data(using: .utf8) else { return nil }
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(data, forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let rep = NSCIImageRep(ciImage: scaled)
        let img = NSImage(size: rep.size)
        img.addRepresentation(rep)
        return img
    }

    nonisolated private static func resolveRustBinary() -> String? {
        let envBin = ProcessInfo.processInfo.environment["SILICON_HARNESS_BIN"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var candidates: [String] = []
        if let envBin, !envBin.isEmpty {
            candidates.append(envBin)
        }
        candidates.append("\(home)/.silicon-harness/bin/silicon-harness")
        candidates.append("\(home)/projects/silicon-harness/rust/target/release/silicon-harness")
        candidates.append("\(home)/projects/harness-compact/target/release/silicon-harness")
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) {
            return c
        }
        return nil
    }
}
