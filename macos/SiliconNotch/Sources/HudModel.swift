import AppKit
import Foundation
import SwiftUI

struct LiveHudSnapshot: Codable, Equatable {
    var version: Int = 1
    var updatedAtMs: Double = 0
    var state: String = "idle"
    var mode: String = "FAST"
    var modelId: String = ""
    var workspaceName: String = "silicon-harness"
    var scopeId: String = "default"
    var sessionStartedAtMs: Double = 0
    var promptCount: Int = 0
    var contextTokens: Int = 0
    var contextLength: Int = 65536
    var contextPct: Double = 0
    var kvKeepPct: Double?
    var ttftSec: Double?
    var tokensPerSec: Double?
    var prefillProgress: Double?
    var activeTool: String?
    var planStatus: String = "none"
    var memoriesConsolidated: Int = 0
    var memoriesPending: Int = 0
    var engine: String = "rust"
    var statusLine: String = "Ready"

    enum CodingKeys: String, CodingKey {
        case version, updatedAtMs, state, mode, modelId, workspaceName, scopeId
        case sessionStartedAtMs, promptCount, contextTokens, contextLength, contextPct
        case kvKeepPct, ttftSec, tokensPerSec, prefillProgress, activeTool
        case planStatus, memoriesConsolidated, memoriesPending, engine, statusLine
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        updatedAtMs = try c.decodeIfPresent(Double.self, forKey: .updatedAtMs) ?? 0
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "idle"
        mode = try c.decodeIfPresent(String.self, forKey: .mode) ?? "FAST"
        modelId = try c.decodeIfPresent(String.self, forKey: .modelId) ?? ""
        workspaceName = try c.decodeIfPresent(String.self, forKey: .workspaceName) ?? "silicon-harness"
        scopeId = try c.decodeIfPresent(String.self, forKey: .scopeId) ?? "default"
        sessionStartedAtMs = try c.decodeIfPresent(Double.self, forKey: .sessionStartedAtMs) ?? 0
        promptCount = try c.decodeIfPresent(Int.self, forKey: .promptCount) ?? 0
        contextTokens = try c.decodeIfPresent(Int.self, forKey: .contextTokens) ?? 0
        contextLength = max(1, try c.decodeIfPresent(Int.self, forKey: .contextLength) ?? 65536)
        contextPct = try c.decodeIfPresent(Double.self, forKey: .contextPct) ?? 0
        kvKeepPct = try c.decodeIfPresent(Double.self, forKey: .kvKeepPct)
        ttftSec = try c.decodeIfPresent(Double.self, forKey: .ttftSec)
        tokensPerSec = try c.decodeIfPresent(Double.self, forKey: .tokensPerSec)
        prefillProgress = try c.decodeIfPresent(Double.self, forKey: .prefillProgress)
        activeTool = try c.decodeIfPresent(String.self, forKey: .activeTool)
        planStatus = try c.decodeIfPresent(String.self, forKey: .planStatus) ?? "none"
        memoriesConsolidated = try c.decodeIfPresent(Int.self, forKey: .memoriesConsolidated) ?? 0
        memoriesPending = try c.decodeIfPresent(Int.self, forKey: .memoriesPending) ?? 0
        engine = try c.decodeIfPresent(String.self, forKey: .engine) ?? "rust"
        statusLine = try c.decodeIfPresent(String.self, forKey: .statusLine) ?? "Ready"
    }
}

private struct LmsConversationMeta: Decodable {
    struct ModelRef: Decodable { let identifier: String? }
    struct MsgItem: Decodable {
        struct Version: Decodable { let role: String? }
        let currentlySelected: Int?
        let versions: [Version]?
    }
    let name: String?
    let createdAt: Double?
    let tokenCount: Int?
    let userLastMessagedAt: Double?
    let assistantLastMessagedAt: Double?
    let lastUsedModel: ModelRef?
    let messages: [MsgItem]?
}

private struct ParsedLmsChatMeta: Sendable {
    let filePath: String
    let fileMtimeMs: Double
    let updatedMs: Double
    let createdAtMs: Double?
    let chatName: String
    let modelId: String
    let tokenCount: Int
    let userPrompts: Int
}

@MainActor
final class HudModel: ObservableObject {
    @Published var snapshot: LiveHudSnapshot = LiveHudSnapshot()
    @Published var isExpanded: Bool = false
    @Published var isPetDetached: Bool = false
    @Published var toastMessage: String? = nil
    @Published var elapsedLabel: String = "0m"
    @Published var notchWidth: CGFloat = 184
    @Published var notchHeight: CGFloat = 32
    @Published var hasHardwareNotch: Bool = true

    private let stateDirURL: URL
    private let hudFileURL: URL
    private let lmsConvDirURL: URL
    private var dirFd: Int32 = -1
    private var dirSource: DispatchSourceFileSystemObject?
    private var lmsDirFd: Int32 = -1
    private var lmsDirSource: DispatchSourceFileSystemObject?
    private var lastLmsFilePath: String = ""
    private var lastLmsFileMtimeMs: Double = 0
    private var latestLmsMeta: ParsedLmsChatMeta?
    private var refreshTimer: Timer?
    private var toastClearWorkItem: DispatchWorkItem?
    private let decoder = JSONDecoder()

    init() {
        let envHome = ProcessInfo.processInfo.environment["SILICON_HARNESS_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let envHome, !envHome.isEmpty {
            stateDirURL = URL(fileURLWithPath: envHome, isDirectory: true)
        } else {
            stateDirURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".silicon-harness", isDirectory: true)
        }
        hudFileURL = stateDirURL.appendingPathComponent("live-hud.json")
        lmsConvDirURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".lmstudio/conversations", isDirectory: true)

        try? FileManager.default.createDirectory(at: stateDirURL, withIntermediateDirectories: true)
        loadFromDisk()
        refreshActiveLmsConversation(force: true)
        startDirectoryWatcher()
        startLmsConversationWatcher()
        startElapsedTimer()
    }

    deinit {
        dirSource?.cancel()
        lmsDirSource?.cancel()
        refreshTimer?.invalidate()
    }

    func updateNotchGeometry(width: CGFloat, height: CGFloat, hardwareNotch: Bool) {
        notchWidth = width
        notchHeight = height
        hasHardwareNotch = hardwareNotch
    }

    func loadFromDisk() {
        guard let data = try? Data(contentsOf: hudFileURL),
              let decoded = try? decoder.decode(LiveHudSnapshot.self, from: data)
        else {
            if let meta = latestLmsMeta {
                applyLmsMeta(meta)
            }
            updateElapsedLabel()
            return
        }
        snapshot = applyStaleDecay(decoded)
        if let meta = latestLmsMeta {
            applyLmsMeta(meta)
        }
        updateElapsedLabel()
    }

    private func startLmsConversationWatcher() {
        guard FileManager.default.fileExists(atPath: lmsConvDirURL.path) else { return }
        lmsDirFd = open(lmsConvDirURL.path, O_EVTONLY)
        guard lmsDirFd >= 0 else { return }
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: lmsDirFd,
            eventMask: [.write, .rename, .extend, .attrib],
            queue: .main
        )
        src.setEventHandler { [weak self] in
            Task { @MainActor in
                self?.refreshActiveLmsConversation(force: false)
            }
        }
        let fdToClose = lmsDirFd
        src.setCancelHandler {
            close(fdToClose)
        }
        src.resume()
        lmsDirSource = src
    }

    func refreshActiveLmsConversation(force: Bool) {
        let dirURL = lmsConvDirURL
        let prevPath = lastLmsFilePath
        let prevMtime = lastLmsFileMtimeMs
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let fm = FileManager.default
            guard let urls = try? fm.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
            ) else { return }

            var newestURL: URL?
            var newestMtimeMs: Double = 0
            for url in urls where url.lastPathComponent.hasSuffix(".conversation.json") {
                guard let vals = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
                      let modDate = vals.contentModificationDate
                else { continue }
                let sizeBytes = vals.fileSize ?? 0
                if sizeBytes > 12 * 1024 * 1024 { continue }
                let ms = modDate.timeIntervalSince1970 * 1000.0
                if ms > newestMtimeMs {
                    newestMtimeMs = ms
                    newestURL = url
                }
            }

            guard let target = newestURL else { return }
            if !force && target.path == prevPath && abs(newestMtimeMs - prevMtime) < 50 {
                return
            }
            guard let data = try? Data(contentsOf: target),
                  let meta = try? JSONDecoder().decode(LmsConversationMeta.self, from: data)
            else { return }

            let userPrompts = (meta.messages ?? []).reduce(0) { acc, item in
                let idx = item.currentlySelected ?? 0
                let versions = item.versions ?? []
                let role = (idx >= 0 && idx < versions.count) ? versions[idx].role : versions.first?.role
                return acc + (role == "user" ? 1 : 0)
            }
            let rawName = meta.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let chatName = rawName.isEmpty ? target.deletingPathExtension().lastPathComponent : rawName
            let updatedMs = max(meta.userLastMessagedAt ?? 0, meta.assistantLastMessagedAt ?? 0, newestMtimeMs)
            let parsed = ParsedLmsChatMeta(
                filePath: target.path,
                fileMtimeMs: newestMtimeMs,
                updatedMs: updatedMs,
                createdAtMs: meta.createdAt,
                chatName: chatName,
                modelId: meta.lastUsedModel?.identifier ?? "",
                tokenCount: meta.tokenCount ?? 0,
                userPrompts: userPrompts
            )

            Task { @MainActor in
                guard let self else { return }
                self.lastLmsFilePath = parsed.filePath
                self.lastLmsFileMtimeMs = parsed.fileMtimeMs
                self.latestLmsMeta = parsed
                self.applyLmsMeta(parsed)
                self.updateElapsedLabel()
            }
        }
    }

    private func applyLmsMeta(_ meta: ParsedLmsChatMeta) {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let hudAgeSec = snapshot.updatedAtMs > 0 ? (nowMs - snapshot.updatedAtMs) / 1000.0 : .infinity
        let hudIsLiveActive = snapshot.state != "idle" && hudAgeSec < 20.0
        let isGenericName = snapshot.workspaceName.isEmpty
            || snapshot.workspaceName == "default"
            || snapshot.workspaceName == "silicon-harness"
            || snapshot.workspaceName.hasPrefix("chat-")
            || snapshot.workspaceName == "local-dev"

        if hudIsLiveActive {
            if isGenericName && !meta.chatName.isEmpty {
                snapshot.workspaceName = meta.chatName
            }
            return
        }

        if snapshot.contextTokens == 0 || meta.updatedMs > snapshot.updatedAtMs + 1000.0 {
            var next = snapshot
            next.workspaceName = meta.chatName
            if !meta.modelId.isEmpty {
                next.modelId = meta.modelId
            }
            next.contextTokens = meta.tokenCount
            next.contextPct = min(100.0, (Double(meta.tokenCount) / Double(max(1, next.contextLength))) * 100.0)
            next.promptCount = meta.userPrompts
            if let created = meta.createdAtMs, created > 0 {
                next.sessionStartedAtMs = created
            }
            let short = Self.shortenModelName(next.modelId)
            next.statusLine = short.isEmpty ? "Connected to LM Studio" : "Live · \(short)"
            snapshot = next
        } else if isGenericName && !meta.chatName.isEmpty {
            snapshot.workspaceName = meta.chatName
        }
    }

    static func shortenModelName(_ modelId: String) -> String {
        let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    var shortModelName: String {
        Self.shortenModelName(snapshot.modelId)
    }

    var displaySubtitle: String {
        if snapshot.statusLine == "Ready" && !shortModelName.isEmpty {
            return "Live · \(shortModelName)"
        }
        return snapshot.statusLine
    }

    private func applyStaleDecay(_ raw: LiveHudSnapshot) -> LiveHudSnapshot {
        var copy = raw
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let ageSec = copy.updatedAtMs > 0 ? (nowMs - copy.updatedAtMs) / 1000.0 : 0
        if ageSec > 45.0 && copy.state != "idle" && copy.state != "sleeping" {
            copy.state = "idle"
            copy.activeTool = nil
            copy.statusLine = "Ready"
        }
        return copy
    }

    private func startDirectoryWatcher() {
        dirFd = open(stateDirURL.path, O_EVTONLY)
        guard dirFd >= 0 else { return }
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: dirFd,
            eventMask: [.write, .rename, .extend, .attrib],
            queue: .main
        )
        src.setEventHandler { [weak self] in
            Task { @MainActor in
                self?.loadFromDisk()
            }
        }
        let fdToClose = dirFd
        src.setCancelHandler {
            close(fdToClose)
        }
        src.resume()
        dirSource = src
    }

    private func startElapsedTimer() {
        refreshTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                let decayed = self.applyStaleDecay(self.snapshot)
                if decayed != self.snapshot {
                    self.snapshot = decayed
                }
                self.refreshActiveLmsConversation(force: false)
                self.updateElapsedLabel()
            }
        }
    }

    private func updateElapsedLabel() {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        guard snapshot.sessionStartedAtMs > 0 else {
            elapsedLabel = "0m"
            return
        }
        let totalSec = max(0, Int((nowMs - snapshot.sessionStartedAtMs) / 1000.0))
        let days = totalSec / 86_400
        let hours = (totalSec % 86_400) / 3_600
        let mins = (totalSec % 3_600) / 60
        if days > 0 {
            elapsedLabel = "\(days)d \(hours)h"
        } else if hours > 0 {
            elapsedLabel = "\(hours)h \(mins)m"
        } else if mins > 0 {
            elapsedLabel = "\(mins)m"
        } else {
            elapsedLabel = "\(totalSec)s"
        }
    }

    func copyCommand(_ command: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(command, forType: .string)
        showToast("Copied \(command)")
    }

    func showToast(_ message: String) {
        toastClearWorkItem?.cancel()
        withAnimation(.spring(response: 0.22, dampingFraction: 0.8)) {
            toastMessage = message
        }
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                withAnimation(.easeOut(duration: 0.25)) {
                    self?.toastMessage = nil
                }
            }
        }
        toastClearWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
    }

    var modeBadgeText: String {
        switch snapshot.mode {
        case "DEEP": return "DEEP"
        case "EXPLORE": return "EXPLORE"
        case "EXPLORE_DEEP": return "EXPLORE 2×"
        case "FUSE": return "FUSE"
        case "PLAN": return "PLAN"
        case "SLEEP": return "SLEEP"
        default: return "FAST"
        }
    }

    var modeAccentColor: Color {
        switch snapshot.state {
        case "sleeping": return Color(red: 0.65, green: 0.50, blue: 0.98)
        case "loop_caught": return Color(red: 0.98, green: 0.60, blue: 0.18)
        case "plan_blocked": return Color(red: 0.96, green: 0.30, blue: 0.32)
        case "tool": return Color(red: 0.96, green: 0.72, blue: 0.24)
        case "thinking": return Color(red: 0.72, green: 0.52, blue: 0.98)
        case "generating": return Color(red: 0.24, green: 0.88, blue: 0.72)
        case "prefilling": return Color(red: 0.24, green: 0.70, blue: 1.0)
        default:
            switch snapshot.mode {
            case "EXPLORE", "EXPLORE_DEEP", "FUSE": return Color(red: 0.68, green: 0.50, blue: 0.98)
            case "PLAN": return Color(red: 0.30, green: 0.65, blue: 1.0)
            case "SLEEP": return Color(red: 0.65, green: 0.50, blue: 0.98)
            default: return Color(red: 0.28, green: 0.62, blue: 1.0)
            }
        }
    }

    var contextBarColor: Color {
        if snapshot.contextPct >= 80 {
            return Color(red: 0.96, green: 0.32, blue: 0.32)
        }
        if snapshot.contextPct >= 65 {
            return Color(red: 0.98, green: 0.68, blue: 0.22)
        }
        return Color(red: 0.25, green: 0.58, blue: 0.98)
    }

    var wingReadoutText: String {
        switch snapshot.state {
        case "sleeping": return "zzz"
        case "loop_caught": return "LOOP"
        case "plan_blocked": return "LOCK"
        case "tool": return "EXEC"
        case "prefilling":
            let pct = Int(round((snapshot.prefillProgress ?? 0) * 100))
            return "PF \(pct)%"
        case "generating":
            if let tps = snapshot.tokensPerSec, tps > 0 {
                return "\(Int(round(tps)))t/s"
            }
            return "\(Int(round(snapshot.contextPct)))%"
        case "thinking":
            return "THK"
        default:
            return "\(Int(round(snapshot.contextPct)))%"
        }
    }

    static func compactTokens(_ n: Int) -> String {
        guard n > 0 else { return "0" }
        if n >= 1_000_000 {
            return String(format: "%.1fM", Double(n) / 1_000_000.0)
        }
        if n >= 100_000 {
            return String(format: "%.0fk", Double(n) / 1_000.0)
        }
        if n >= 1_000 {
            return String(format: "%.1fk", Double(n) / 1_000.0)
        }
        return "\(n)"
    }
}
