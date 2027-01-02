import AppKit
import ApplicationServices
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

private struct LmsConversationConfig: Decodable {
    let selectedConversation: String?
}

private struct LmsLoadedModel: Decodable {
    let identifier: String?
    let contextLength: Int?
    let status: String?
}

private struct LmsConversationMeta: Decodable {
    struct ModelRef: Decodable { let identifier: String? }
    struct StepStyle: Decodable { let type: String? }
    struct ContentPart: Decodable {
        let text: String?
        let tokensCount: Int?
    }
    struct StepItem: Decodable {
        let style: StepStyle?
        let includeInContext: Bool?
        let defaultShouldIncludeInContext: Bool?
        let content: [ContentPart]?
    }
    struct MsgItem: Decodable {
        struct Version: Decodable {
            let role: String?
            let steps: [StepItem]?
            let content: [ContentPart]?
        }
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
    let sidebarTokenCount: Int
    let activeTokenCount: Int
    let userPrompts: Int
}

enum HostApp: String {
    case lmstudio = "LMS"
    case bionic = "BIONIC"
}

@MainActor
final class HudModel: ObservableObject {
    @Published var snapshot: LiveHudSnapshot = LiveHudSnapshot()
    @Published var activeHost: HostApp = .lmstudio
    @Published var otherHostRunning: Bool = false
    @Published var isExpanded: Bool = false
    @Published var isPetDetached: Bool = false
    @Published var toastMessage: String? = nil
    @Published var pendingActionReason: String? = nil
    @Published var elapsedLabel: String = "0m"
    @Published var notchWidth: CGFloat = 184
    @Published var notchHeight: CGFloat = 32
    @Published var hasHardwareNotch: Bool = true

    // Tabs, Plans, Projects & Direct Auto-Send state
    @Published var activeTab: NotchTab = .hud
    @Published var plans: [PlanEntry] = []
    @Published var planViewMode: PlanViewMode = .latest
    @Published var planSortNewestFirst: Bool = true
    @Published var projects: [ProjectEntry] = []
    @Published var projectSortMode: ProjectSortMode = .recent
    @Published var activeProjectPath: String? = nil
    @Published var activeProjectArtifacts: ProjectArtifacts = ProjectArtifacts(hasAgentsMd: false, agentsPath: nil, skillFiles: [])
    @Published var isModalOpen: Bool = false
    @Published var autoSendEnabled: Bool = {
        let d = UserDefaults.standard
        if d.object(forKey: "colo.autoSendEnabled") != nil {
            return d.bool(forKey: "colo.autoSendEnabled")
        }
        return d.bool(forKey: "siliconNotch.autoSendEnabled")
    }()
    let remote = RemoteController()
    @Published var hasAccessibilityPermission: Bool = AXIsProcessTrusted()
    private var promptedAccessibilityThisSession: Bool = false
    @Published var currentVerb: String = ""
    private var lastVerbState: String = "idle"
    private var lastVerbRotateMs: Double = 0

    private let stateDirURL: URL
    private let hudFileURL: URL
    private let bionicHudFileURL: URL
    private let hudSessionsURL: URL
    private let lmsConvDirURL: URL
    private let lmsInternalDirURL: URL
    private let lmsConvConfigURL: URL
    private let bionicDirURL: URL
    private let bionicServerLogsURL: URL
    private let bionicSessionsDbURL: URL
    private var dirFd: Int32 = -1
    private var dirSource: DispatchSourceFileSystemObject?
    private var lmsDirFd: Int32 = -1
    private var lmsDirSource: DispatchSourceFileSystemObject?
    private var lmsInternalFd: Int32 = -1
    private var lmsInternalSource: DispatchSourceFileSystemObject?
    private var lastLmsFilePath: String = ""
    private var lastLmsFileMtimeMs: Double = 0
    private var lastConfigMtimeMs: Double = 0
    private var latestLmsMeta: ParsedLmsChatMeta?
    private var metaCache: [String: ParsedLmsChatMeta] = [:]
    private var loadedModelId: String = ""
    private var loadedContextLength: Int = 0
    private var lastModelPollMs: Double = 0
    private var cachedSessionHuds: [String: LiveHudSnapshot] = [:]
    private var liveByConvPath: [String: LiveHudSnapshot] = [:]
    private var lastBionicDbPath: String = ""
    private var lastBionicDbMtimeMs: Double = 0
    private var lastBionicSessionName: String = "Bionic Session"
    private var lastBionicSessionTsMs: Double = 0
    private var lastBionicContextTokens: Int = 0
    private var lastBionicContextLength: Int = 16384
    private var lastBionicModelId: String = ""
    private var lastBionicPromptCount: Int = 0
    private var lastBionicActionRequestId: String = ""
    private var lastBionicActionReason: String? = nil
    private var lastNotifiedActionRequestId: String = ""
    private var lastMemoryDbMtimeMs: Double = 0
    private var lastBionicMemConsolidated: Int = 0
    private var lastBionicMemPending: Int = 0
    private var lastBionicSyncMs: Double = 0
    private var isBionicSyncInFlight: Bool = false
    private var lastSeenPlanStatus: String = "none"
    private var lastBionicLogPath: String = ""
    private var lastBionicLogMtimeMs: Double = 0
    private var lastBionicLogSize: UInt64 = 0
    private var isBionicRefreshInFlight: Bool = false
    private var lmsFallbackPollCounter: Int = 0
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
        bionicHudFileURL = stateDirURL.appendingPathComponent("live-hud-bionic.json")
        hudSessionsURL = stateDirURL.appendingPathComponent("hud-sessions.json")
        lmsConvDirURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".lmstudio/conversations", isDirectory: true)
        lmsInternalDirURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".lmstudio/.internal", isDirectory: true)
        lmsConvConfigURL = lmsInternalDirURL.appendingPathComponent("conversation-config.json")
        bionicDirURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".lmstudio/apps/bionic", isDirectory: true)
        bionicServerLogsURL = bionicDirURL.appendingPathComponent("server-logs", isDirectory: true)
        bionicSessionsDbURL = bionicDirURL.appendingPathComponent(".internal/ng-sessions.sqlite")

        try? FileManager.default.createDirectory(at: stateDirURL, withIntermediateDirectories: true)
        if isHostAppRunning(.bionic) && !isHostAppRunning(.lmstudio) {
            activeHost = .bionic
        } else {
            activeHost = .lmstudio
        }
        refreshHostAvailability()
        loadSessionCacheFromDisk()
        loadFromDisk()
        refreshPlansAndProjects()
        if activeHost == .lmstudio {
            refreshLoadedModelContext(force: true)
            refreshActiveLmsConversation(force: true, preferSelectedConfig: false)
        } else {
            refreshBionicTelemetry(force: true)
        }
        startDirectoryWatcher()
        startLmsConversationWatcher()
        startLmsInternalWatcher()
        startElapsedTimer()
        remote.configure(
            activeChatId: { [weak self] in
                guard let self, !self.lastLmsFilePath.isEmpty else { return nil }
                return URL(fileURLWithPath: self.lastLmsFilePath).lastPathComponent
                    .replacingOccurrences(of: ".conversation.json", with: "")
            },
            toast: { [weak self] msg in
                self?.showToast(msg)
            }
        )
    }

    deinit {
        dirSource?.cancel()
        lmsDirSource?.cancel()
        lmsInternalSource?.cancel()
        refreshTimer?.invalidate()
    }

    func updateNotchGeometry(width: CGFloat, height: CGFloat, hardwareNotch: Bool) {
        notchWidth = width
        notchHeight = height
        hasHardwareNotch = hardwareNotch
    }

    private func loadSessionCacheFromDisk() {
        guard let data = try? Data(contentsOf: hudSessionsURL),
              let decoded = try? decoder.decode([String: LiveHudSnapshot].self, from: data)
        else { return }
        cachedSessionHuds = decoded
    }

    func loadFromDisk() {
        let targetURL = activeHost == .bionic ? bionicHudFileURL : hudFileURL
        guard let data = try? Data(contentsOf: targetURL),
              let decoded = try? decoder.decode(LiveHudSnapshot.self, from: data)
        else {
            if activeHost == .lmstudio, let meta = latestLmsMeta {
                applyLmsMeta(meta)
            }
            updateElapsedLabel()
            return
        }
        var next = applyStaleDecay(decoded)
        if loadedContextLength > 0 && (next.contextLength == 0 || next.contextLength == 65536 || next.contextLength == 32768) {
            next.contextLength = loadedContextLength
            if next.contextTokens > 0 {
                next.contextPct = min(100.0, (Double(next.contextTokens) / Double(loadedContextLength)) * 100.0)
            }
        }
        if activeHost == .bionic {
            // Preserve exact Bionic SQLite session metrics when live-hud-bionic.json only carries tool state
            if next.workspaceName.isEmpty || next.workspaceName == "silicon-harness" || next.workspaceName == "default" {
                next.workspaceName = lastBionicSessionName
            }
            if lastBionicContextTokens > 0 {
                next.contextTokens = lastBionicContextTokens
                next.contextLength = max(1, lastBionicContextLength)
                next.contextPct = min(100.0, (Double(lastBionicContextTokens) / Double(next.contextLength)) * 100.0)
            } else if next.contextLength == 65536 || next.contextLength == 32768 {
                next.contextLength = max(1, lastBionicContextLength)
            }
            if !lastBionicModelId.isEmpty {
                next.modelId = lastBionicModelId
            }
            next.promptCount = lastBionicPromptCount
            if lastBionicSessionTsMs > 0 {
                next.sessionStartedAtMs = lastBionicSessionTsMs
            }
            let nowMs = Date().timeIntervalSince1970 * 1000.0
            let hudAgeSec = next.updatedAtMs > 0 ? (nowMs - next.updatedAtMs) / 1000.0 : .infinity
            let logDrivenActive = snapshot.state == "prefilling" || snapshot.state == "thinking" || snapshot.state == "generating" || snapshot.state == "needs_action"
            if logDrivenActive && !(next.state == "tool" && hudAgeSec < 20.0) {
                next.state = snapshot.state
                next.prefillProgress = snapshot.prefillProgress
                next.statusLine = snapshot.statusLine
            }
            if lastBionicMemConsolidated > 0 || lastBionicMemPending > 0 {
                next.memoriesConsolidated = lastBionicMemConsolidated
                next.memoriesPending = lastBionicMemPending
            }
            let planChanged = next.planStatus != lastSeenPlanStatus && next.planStatus != "none"
            if next.planStatus != lastSeenPlanStatus {
                lastSeenPlanStatus = next.planStatus
            }
            snapshot = next
            if planChanged {
                refreshPlansAndProjects()
            }
            syncVerb(force: false)
            updateElapsedLabel()
            return
        }
        loadSessionCacheFromDisk()
        snapshot = next
        if !lastLmsFilePath.isEmpty && (next.contextTokens > 0 || next.kvKeepPct != nil || next.tokensPerSec != nil) {
            liveByConvPath[lastLmsFilePath] = next
        }
        if let meta = latestLmsMeta {
            applyLmsMeta(meta)
        }
        syncVerb(force: false)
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
                self?.refreshActiveLmsConversation(force: false, preferSelectedConfig: false)
            }
        }
        let fdToClose = lmsDirFd
        src.setCancelHandler { close(fdToClose) }
        src.resume()
        lmsDirSource = src
    }

    private func startLmsInternalWatcher() {
        guard FileManager.default.fileExists(atPath: lmsInternalDirURL.path) else { return }
        lmsInternalFd = open(lmsInternalDirURL.path, O_EVTONLY)
        guard lmsInternalFd >= 0 else { return }
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: lmsInternalFd,
            eventMask: [.write, .rename, .extend, .attrib],
            queue: .main
        )
        src.setEventHandler { [weak self] in
            Task { @MainActor in
                self?.refreshActiveLmsConversation(force: false, preferSelectedConfig: true)
            }
        }
        let fdToClose = lmsInternalFd
        src.setCancelHandler { close(fdToClose) }
        src.resume()
        lmsInternalSource = src
    }

    private func resolveLmsBinary() -> String? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidates = [
            "\(home)/.lmstudio/bin/lms",
            "/opt/homebrew/bin/lms",
            "/usr/local/bin/lms",
        ]
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) {
            return c
        }
        return nil
    }

    func refreshLoadedModelContext(force: Bool) {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        if !force && nowMs - lastModelPollMs < 15_000 { return }
        lastModelPollMs = nowMs
        guard let lmsPath = resolveLmsBinary() else { return }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: lmsPath)
            proc.arguments = ["ps", "--json"]
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = FileHandle.nullDevice
            do {
                try proc.run()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                guard proc.terminationStatus == 0,
                      let models = try? JSONDecoder().decode([LmsLoadedModel].self, from: data),
                      let first = models.first,
                      let ctx = first.contextLength, ctx > 0
                else { return }
                let id = first.identifier ?? ""
                Task { @MainActor in
                    guard let self else { return }
                    let changed = (self.loadedContextLength != ctx || self.loadedModelId != id)
                    self.loadedContextLength = ctx
                    self.loadedModelId = id
                    if changed && self.activeHost == .lmstudio {
                        var next = self.snapshot
                        next.contextLength = ctx
                        if next.contextTokens > 0 {
                            next.contextPct = min(100.0, (Double(next.contextTokens) / Double(ctx)) * 100.0)
                        }
                        self.snapshot = next
                    }
                }
            } catch {
                // Ignore transient lms ps errors
            }
        }
    }

    func refreshActiveLmsConversation(force: Bool, preferSelectedConfig: Bool) {
        guard activeHost == .lmstudio else { return }
        let convDirURL = lmsConvDirURL
        let configURL = lmsConvConfigURL
        let prevPath = lastLmsFilePath
        let prevMtime = lastLmsFileMtimeMs
        let prevCfgMtime = lastConfigMtimeMs
        let cacheSnap = metaCache

        DispatchQueue.global(qos: .utility).async { [weak self] in
            let fm = FileManager.default
            var cfgMtimeMs: Double = 0
            var selectedFile: String?
            if let cfgVals = try? configURL.resourceValues(forKeys: [.contentModificationDateKey]),
               let cfgDate = cfgVals.contentModificationDate {
                cfgMtimeMs = cfgDate.timeIntervalSince1970 * 1000.0
                if let cfgData = try? Data(contentsOf: configURL),
                   let cfg = try? JSONDecoder().decode(LmsConversationConfig.self, from: cfgData),
                   let sel = cfg.selectedConversation,
                   sel.hasSuffix(".conversation.json") {
                    selectedFile = sel
                }
            }

            // Pick target URL: prefer selectedConversation instantly when config changed,
            // otherwise fall back to newest modified conversation file.
            var targetURL: URL?
            var targetMtimeMs: Double = 0

            if let sel = selectedFile {
                let candidate = convDirURL.appendingPathComponent(sel)
                if let vals = try? candidate.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
                   let modDate = vals.contentModificationDate,
                   (vals.fileSize ?? 0) <= 12 * 1024 * 1024 {
                    if preferSelectedConfig || cfgMtimeMs > prevCfgMtime + 50 {
                        targetURL = candidate
                        targetMtimeMs = modDate.timeIntervalSince1970 * 1000.0
                    }
                }
            }

            if targetURL == nil {
                if let urls = try? fm.contentsOfDirectory(
                    at: convDirURL,
                    includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey],
                    options: [.skipsHiddenFiles]
                ) {
                    for url in urls where url.lastPathComponent.hasSuffix(".conversation.json") {
                        guard let vals = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
                              let modDate = vals.contentModificationDate,
                              (vals.fileSize ?? 0) <= 12 * 1024 * 1024
                        else { continue }
                        let ms = modDate.timeIntervalSince1970 * 1000.0
                        if ms > targetMtimeMs {
                            targetMtimeMs = ms
                            targetURL = url
                        }
                    }
                }
            }

            guard let target = targetURL else { return }
            if !force && target.path == prevPath && abs(targetMtimeMs - prevMtime) < 50 && abs(cfgMtimeMs - prevCfgMtime) < 50 {
                return
            }

            // Fast path: < 1 ms hit from in-memory cache when switching back to a previously opened chat
            if let cached = cacheSnap[target.path], abs(cached.fileMtimeMs - targetMtimeMs) < 50 {
                Task { @MainActor in
                    guard let self else { return }
                    self.lastLmsFilePath = cached.filePath
                    self.lastLmsFileMtimeMs = cached.fileMtimeMs
                    self.lastConfigMtimeMs = cfgMtimeMs
                    self.latestLmsMeta = cached
                    self.applyLmsMeta(cached)
                    self.updateElapsedLabel()
                }
                return
            }

            guard let data = try? Data(contentsOf: target),
                  let meta = try? JSONDecoder().decode(LmsConversationMeta.self, from: data)
            else { return }

            var userPrompts = 0
            var activeChars = 0
            var explicitTokSum = 0
            var explicitParts = 0

            for item in (meta.messages ?? []) {
                let idx = item.currentlySelected ?? 0
                let versions = item.versions ?? []
                guard let v = (idx >= 0 && idx < versions.count) ? versions[idx] : versions.first else { continue }
                if v.role == "user" { userPrompts += 1 }
                if let steps = v.steps {
                    for s in steps {
                        if s.style?.type == "thinking" { continue }
                        if s.includeInContext == false || s.defaultShouldIncludeInContext == false { continue }
                        for part in (s.content ?? []) {
                            if let tc = part.tokensCount, tc > 0 {
                                explicitTokSum += tc
                                explicitParts += 1
                            } else if let txt = part.text {
                                activeChars += txt.utf8.count
                            }
                        }
                    }
                } else if let content = v.content {
                    for part in content {
                        if let tc = part.tokensCount, tc > 0 {
                            explicitTokSum += tc
                            explicitParts += 1
                        } else if let txt = part.text {
                            activeChars += txt.utf8.count
                        }
                    }
                }
            }

            let estimatedActive = explicitTokSum + Int(ceil(Double(activeChars) / 4.8))
            let sidebarTok = meta.tokenCount ?? 0
            // Prefer LM Studio's persisted tokenCount (includes tool calls, results & schemas — matches the UI ring)
            let activeTok = sidebarTok > 0 ? sidebarTok : estimatedActive

            let rawName = meta.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let chatName = rawName.isEmpty ? "Unnamed Chat" : rawName
            let updatedMs = max(meta.userLastMessagedAt ?? 0, meta.assistantLastMessagedAt ?? 0, targetMtimeMs)
            let parsed = ParsedLmsChatMeta(
                filePath: target.path,
                fileMtimeMs: targetMtimeMs,
                updatedMs: updatedMs,
                createdAtMs: meta.createdAt,
                chatName: chatName,
                modelId: meta.lastUsedModel?.identifier ?? "",
                sidebarTokenCount: sidebarTok,
                activeTokenCount: activeTok,
                userPrompts: userPrompts
            )

            Task { @MainActor in
                guard let self else { return }
                let modelChanged = (!parsed.modelId.isEmpty && parsed.modelId != self.snapshot.modelId)
                self.metaCache[parsed.filePath] = parsed
                self.lastLmsFilePath = parsed.filePath
                self.lastLmsFileMtimeMs = parsed.fileMtimeMs
                self.lastConfigMtimeMs = cfgMtimeMs
                self.latestLmsMeta = parsed
                self.applyLmsMeta(parsed)
                self.updateElapsedLabel()
                if modelChanged {
                    self.refreshLoadedModelContext(force: true)
                }
            }
        }
    }

    private func findMatchingCachedHud(for meta: ParsedLmsChatMeta) -> LiveHudSnapshot? {
        let lowerTitle = meta.chatName.lowercased()
        return cachedSessionHuds.values
            .filter { s in
                let ws = s.workspaceName.lowercased()
                return !ws.isEmpty && (ws == lowerTitle || lowerTitle.contains(ws))
            }
            .sorted { $0.updatedAtMs > $1.updatedAtMs }
            .first
    }

    private func applyLmsMeta(_ meta: ParsedLmsChatMeta) {
        guard activeHost == .lmstudio else { return }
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

        let ctxLen = loadedContextLength > 0 ? loadedContextLength : max(1, snapshot.contextLength)
        var next = snapshot
        next.workspaceName = meta.chatName
        next.contextLength = ctxLen
        if !meta.modelId.isEmpty {
            next.modelId = meta.modelId
        }

        // Restore exact llama.cpp telemetry (KV, TTFT, SPD, memories) bound to this conversation or hud-sessions.json.
        // Use a 2-minute window or promptCount match so LM Studio's delayed .conversation.json flush never overwrites live GPU metrics.
        let matched = liveByConvPath[meta.filePath] ?? findMatchingCachedHud(for: meta)
        if let matched, (matched.updatedAtMs + 120_000 >= meta.updatedMs || (matched.promptCount >= meta.userPrompts && matched.contextTokens > 0)) {
            next.contextTokens = matched.contextTokens > 0 ? matched.contextTokens : meta.activeTokenCount
            next.kvKeepPct = matched.kvKeepPct
            next.ttftSec = matched.ttftSec
            next.tokensPerSec = matched.tokensPerSec
            next.memoriesConsolidated = matched.memoriesConsolidated
            next.memoriesPending = matched.memoriesPending
            next.planStatus = matched.planStatus
        } else {
            next.contextTokens = meta.activeTokenCount
            next.kvKeepPct = nil
            next.ttftSec = nil
            next.tokensPerSec = nil
        }

        next.contextPct = min(100.0, (Double(next.contextTokens) / Double(ctxLen)) * 100.0)
        next.promptCount = meta.userPrompts
        if let created = meta.createdAtMs, created > 0 {
            next.sessionStartedAtMs = created
        }
        let short = Self.shortenModelName(next.modelId)
        next.statusLine = short.isEmpty ? "Connected to LM Studio" : "Live · \(short)"
        snapshot = next
    }

    static func shortenModelName(_ modelId: String) -> String {
        let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    var shortModelName: String {
        Self.shortenModelName(snapshot.modelId)
    }

    var isActiveAnimationState: Bool {
        snapshot.state != "idle"
    }

    var collapsedWingWidth: CGFloat {
        isActiveAnimationState ? 156 : 78
    }

    func syncVerb(force: Bool) {
        let state = snapshot.state
        if state == "idle" {
            if !currentVerb.isEmpty { currentVerb = "" }
            lastVerbState = "idle"
            return
        }
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        if force || state != lastVerbState || currentVerb.isEmpty || (nowMs - lastVerbRotateMs) >= 2_700 {
            lastVerbState = state
            lastVerbRotateMs = nowMs
            currentVerb = SpinnerVerbs.nextVerb(for: state, avoiding: currentVerb)
        }
    }

    var displaySubtitle: String {
        if isActiveAnimationState && !currentVerb.isEmpty {
            if snapshot.statusLine.lowercased().hasPrefix(currentVerb.lowercased()) {
                return snapshot.statusLine
            }
            let suffix = currentVerb.hasSuffix("!") ? "" : "…"
            if snapshot.statusLine == "Ready" || snapshot.statusLine.isEmpty {
                return "\(currentVerb)\(suffix)"
            }
            return "\(currentVerb)\(suffix) · \(snapshot.statusLine)"
        }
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
        refreshTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                let trusted = AXIsProcessTrusted()
                if self.hasAccessibilityPermission != trusted {
                    self.hasAccessibilityPermission = trusted
                }
                self.refreshHostAvailability()
                if self.activeHost == .bionic {
                    self.refreshBionicTelemetry(force: false)
                } else {
                    let decayed = self.applyStaleDecay(self.snapshot)
                    if decayed != self.snapshot {
                        self.snapshot = decayed
                    }
                    self.refreshLoadedModelContext(force: false)
                    self.lmsFallbackPollCounter += 1
                    if self.lmsFallbackPollCounter >= 10 {
                        self.lmsFallbackPollCounter = 0
                        self.refreshActiveLmsConversation(force: false, preferSelectedConfig: false)
                    }
                }
                self.syncVerb(force: false)
                self.updateElapsedLabel()
            }
        }
    }

    func isHostAppRunning(_ host: HostApp) -> Bool {
        let bundleId = host == .bionic ? "ai.elementlabs.bionic" : "ai.elementlabs.lmstudio"
        let name = host == .bionic ? "Bionic" : "LM Studio"
        return !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty
            || NSWorkspace.shared.runningApplications.contains(where: { $0.localizedName == name })
    }

    func refreshHostAvailability() {
        let other: HostApp = activeHost == .bionic ? .lmstudio : .bionic
        let running = isHostAppRunning(other)
        if otherHostRunning != running {
            otherHostRunning = running
        }
    }

    func toggleActiveHost() {
        let next: HostApp = activeHost == .lmstudio ? .bionic : .lmstudio
        guard isHostAppRunning(next) else {
            let label = next == .bionic ? "Bionic" : "LM Studio"
            showToast("\(label) is not open")
            refreshHostAvailability()
            return
        }
        setActiveHostApp(next)
        showToast(next == .bionic ? "Switched HUD → Bionic" : "Switched HUD → LM Studio")
    }

    func setActiveHostApp(_ host: HostApp) {
        let changed = (activeHost != host)
        activeHost = host
        refreshHostAvailability()
        guard changed else { return }
        pendingActionReason = nil
        // Reset per-host metrics so LM Studio numbers never bleed into Bionic (or vice versa)
        var clean = LiveHudSnapshot()
        clean.workspaceName = host == .bionic ? lastBionicSessionName : "silicon-harness"
        clean.statusLine = host == .bionic ? "Bionic · Ready" : "Ready"
        clean.contextLength = host == .bionic
            ? max(1, lastBionicContextLength)
            : max(1, loadedContextLength > 0 ? loadedContextLength : 65536)
        snapshot = clean
        if host == .bionic {
            loadFromDisk()
            refreshBionicTelemetry(force: true)
        } else {
            loadFromDisk()
            refreshActiveLmsConversation(force: true, preferSelectedConfig: true)
        }
    }

    nonisolated private static func cleanBionicModelName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var name = (trimmed as NSString).lastPathComponent
        if name.lowercased().hasSuffix(".gguf") {
            name = String(name.dropLast(5))
        }
        if let range = name.range(of: #"-UD-|-Q\d|_Q\d|-\d{5}-of-\d{5}"#, options: .regularExpression) {
            name = String(name[..<range.lowerBound])
        }
        return name
    }

    nonisolated private static func humanizeBionicAction(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Bionic needs your input" }
        switch trimmed {
        case "firstShellWarning":
            return "Allow shell commands?"
        case "shellCommand", "shellApproval":
            return "Approve shell command"
        case "permission", "fileWrite":
            return "Permission requested"
        case "question", "userQuestion", "clarification":
            return "Agent asked a question"
        case "action":
            return "Bionic needs your input"
        default:
            if trimmed.contains(" ") && trimmed.count <= 48 {
                return trimmed
            }
            let spaced = trimmed.replacingOccurrences(
                of: #"([a-z0-9])([A-Z])"#,
                with: "$1 $2",
                options: .regularExpression
            )
            let cleaned = spaced.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
            guard !cleaned.isEmpty else { return "Bionic needs your input" }
            let cap = cleaned.prefix(1).uppercased() + cleaned.dropFirst().lowercased()
            return cap.count <= 48 ? cap : String(cap.prefix(45)) + "…"
        }
    }

    func focusActiveHostApp() {
        let targetBundle = activeHost == .bionic ? "ai.elementlabs.bionic" : "ai.elementlabs.lmstudio"
        let targetName = activeHost == .bionic ? "Bionic" : "LM Studio"
        let targetApp = NSRunningApplication
            .runningApplications(withBundleIdentifier: targetBundle)
            .first ?? NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == targetName })

        if let app = targetApp {
            app.activate(options: [.activateAllWindows])
        } else if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: targetBundle) {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
        }
        isExpanded = false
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

    func refreshBionicTelemetry(force: Bool = false) {
        guard activeHost == .bionic, !isBionicRefreshInFlight else { return }
        isBionicRefreshInFlight = true

        let bionicRoot = bionicDirURL
        let logsRoot = bionicServerLogsURL
        let rootDbURL = bionicSessionsDbURL
        let memoryDbURL = stateDirURL.appendingPathComponent("memory.sqlite")
        let prevDbPath = lastBionicDbPath
        let prevDbMtime = lastBionicDbMtimeMs
        let prevMemMtime = lastMemoryDbMtimeMs
        let cachedMemConsolidated = lastBionicMemConsolidated
        let cachedMemPending = lastBionicMemPending
        let cachedName = lastBionicSessionName
        let cachedTs = lastBionicSessionTsMs
        let cachedCtxTok = lastBionicContextTokens
        let cachedCtxLen = lastBionicContextLength
        let cachedModel = lastBionicModelId
        let cachedPrompts = lastBionicPromptCount
        let cachedActionReqId = lastBionicActionRequestId
        let cachedActionReason = lastBionicActionReason
        let prevLogPath = lastBionicLogPath
        let prevLogMtime = lastBionicLogMtimeMs
        let prevLogSize = lastBionicLogSize

        DispatchQueue.global(qos: .utility).async { [weak self] in
            let fm = FileManager.default
            var sessionName = cachedName
            var sessionUpdatedMs = cachedTs
            var ctxTokens = cachedCtxTok
            var ctxLength = cachedCtxLen
            var modelId = cachedModel
            var promptCount = cachedPrompts
            var actionReqId = cachedActionReqId
            var actionReason = cachedActionReason
            var nextDbPath = prevDbPath
            var nextDbMtime = prevDbMtime
            var nextMemMtime = prevMemMtime
            var memConsolidated = cachedMemConsolidated
            var memPending = cachedMemPending
            var bionicDbChanged = false

            // 1. Scan root + all project ng-sessions.sqlite DBs and pick newest by mtime
            var candidateDbs: [URL] = []
            if fm.fileExists(atPath: rootDbURL.path) {
                candidateDbs.append(rootDbURL)
            }
            let projectsDir = bionicRoot.appendingPathComponent("projects", isDirectory: true)
            if let projURLs = try? fm.contentsOfDirectory(
                at: projectsDir,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) {
                for p in projURLs {
                    let db = p.appendingPathComponent(".internal/ng-sessions.sqlite")
                    if fm.fileExists(atPath: db.path) {
                        candidateDbs.append(db)
                    }
                }
            }

            var bestDb: URL?
            var bestMtimeMs: Double = 0
            for db in candidateDbs {
                let wal = URL(fileURLWithPath: db.path + "-wal")
                let dbMod = (try? db.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0
                let walMod = (try? wal.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0
                let ms = max(dbMod, walMod) * 1000.0
                if ms > bestMtimeMs {
                    bestMtimeMs = ms
                    bestDb = db
                }
            }

            // Query SQLite ONLY if the newest DB path or mtime changed (0 spawns when idle)
            if let dbURL = bestDb, (force || dbURL.path != prevDbPath || abs(bestMtimeMs - prevDbMtime) > 1.0) {
                bionicDbChanged = true
                nextDbPath = dbURL.path
                nextDbMtime = bestMtimeMs
                let query = """
                SELECT
                  COALESCE(NULLIF(s.session_name, ''), NULLIF(s.suggested_session_name, ''), 'Bionic Session'),
                  s.updated_timestamp,
                  COALESCE(json_extract(s.session_json, '$.contextEstimation.total'), 0),
                  COALESCE(json_extract(s.session_json, '$.modelSpecifier.indexedModelIdentifier'), ''),
                  (SELECT COUNT(*) FROM chat_entries ce
                   JOIN chat_entry_positions cep ON cep.entry_rowid = ce.rowid
                   JOIN session_path_segments sps ON sps.segment_id = cep.segment_id AND sps.session_id = s.session_id
                   WHERE json_extract(ce.entry_json, '$.type') = 'message' AND json_extract(ce.entry_json, '$.message.role') = 'user'),
                  COALESCE((
                    SELECT json_extract(req.entry_json, '$.requestId') || '|' ||
                           COALESCE(json_extract(req.entry_json, '$.steps[0].title'), json_extract(req.entry_json, '$.steps[0].type'), json_extract(req.entry_json, '$.source.toolId'), 'action')
                    FROM chat_entries req
                    WHERE json_extract(req.entry_json, '$.type') = 'elicitationRequest'
                      AND (
                        req.id = s.committed_head_entry_id
                        OR EXISTS (
                          SELECT 1 FROM chat_entry_positions cep
                          JOIN session_path_segments sps ON sps.segment_id = cep.segment_id
                          WHERE cep.entry_rowid = req.rowid AND sps.session_id = s.session_id
                        )
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM chat_entries resp
                        WHERE json_extract(resp.entry_json, '$.type') = 'elicitationResponse'
                          AND json_extract(resp.entry_json, '$.requestId') = json_extract(req.entry_json, '$.requestId')
                      )
                      AND req.rowid > COALESCE((
                        SELECT MAX(fp.rowid) FROM chat_entries fp
                        JOIN chat_entry_positions fp_pos ON fp_pos.entry_rowid = fp.rowid
                        JOIN session_path_segments fp_sps ON fp_sps.segment_id = fp_pos.segment_id AND fp_sps.session_id = s.session_id
                        WHERE json_extract(fp.entry_json, '$.type') = 'forkPoint'
                          AND json_extract(fp.entry_json, '$.forkPoint') = 'assistantTurnEnd'
                      ), 0)
                    ORDER BY req.rowid DESC
                    LIMIT 1
                  ), '')
                FROM sessions s
                WHERE s.is_transient = 0
                ORDER BY s.updated_timestamp DESC
                LIMIT 1;
                """
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/sqlite3")
                proc.arguments = ["-readonly", "-separator", "\t", dbURL.path, query]
                let pipe = Pipe()
                proc.standardOutput = pipe
                proc.standardError = FileHandle.nullDevice
                if (try? proc.run()) != nil {
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    proc.waitUntilExit()
                    if proc.terminationStatus == 0,
                       let line = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !line.isEmpty {
                        let parts = line.components(separatedBy: "\t")
                        if let name = parts.first, !name.isEmpty {
                            sessionName = name
                        }
                        if parts.count >= 2, let ts = Double(parts[1]) {
                            sessionUpdatedMs = ts > 1_000_000_000_000 ? ts : ts * 1000.0
                        }
                        if parts.count >= 3, let total = Int(parts[2]), total > 0 {
                            ctxTokens = total
                        }
                        if parts.count >= 4, !parts[3].isEmpty {
                            modelId = Self.cleanBionicModelName(parts[3])
                        }
                        if parts.count >= 5, let pc = Int(parts[4]) {
                            promptCount = pc
                        }
                        if parts.count >= 6 {
                            let rawAction = parts[5].trimmingCharacters(in: .whitespacesAndNewlines)
                            if rawAction.isEmpty {
                                actionReqId = ""
                                actionReason = nil
                            } else {
                                let actionParts = rawAction.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false)
                                actionReqId = String(actionParts[0])
                                let rawKind = actionParts.count >= 2 ? String(actionParts[1]) : "action"
                                actionReason = Self.humanizeBionicAction(rawKind)
                            }
                        } else {
                            actionReqId = ""
                            actionReason = nil
                        }
                    }
                }
            }

            // 1b. Query shared memory.sqlite ONLY when its db/wal mtime changed (0 spawns while idle)
            if fm.fileExists(atPath: memoryDbURL.path) {
                let memWal = URL(fileURLWithPath: memoryDbURL.path + "-wal")
                let mMod = (try? memoryDbURL.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0
                let wMod = (try? memWal.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0
                let memMs = max(mMod, wMod) * 1000.0
                if force || abs(memMs - prevMemMtime) > 1.0 {
                    nextMemMtime = memMs
                    let memQuery = "SELECT (SELECT COUNT(*) FROM memories WHERE tombstoned = 0), (SELECT COUNT(*) FROM episodes WHERE consolidated = 0);"
                    let mProc = Process()
                    mProc.executableURL = URL(fileURLWithPath: "/usr/bin/sqlite3")
                    mProc.arguments = ["-cmd", ".timeout 1000", "-separator", "\t", memoryDbURL.path, memQuery]
                    let mPipe = Pipe()
                    mProc.standardOutput = mPipe
                    mProc.standardError = FileHandle.nullDevice
                    if (try? mProc.run()) != nil {
                        let mData = mPipe.fileHandleForReading.readDataToEndOfFile()
                        mProc.waitUntilExit()
                        if mProc.terminationStatus == 0,
                           let mLine = String(data: mData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !mLine.isEmpty {
                            let mParts = mLine.components(separatedBy: "\t")
                            if mParts.count >= 2,
                               let active = Int(mParts[0]),
                               let pend = Int(mParts[1]) {
                                memConsolidated = active
                                memPending = pend
                            }
                        }
                    }
                }
            }

            // Fallback denominator from Bionic .internal/settings.json if not yet parsed from logs
            if ctxLength <= 1 || force {
                let settingsURL = bionicRoot.appendingPathComponent(".internal/settings.json")
                if let data = try? Data(contentsOf: settingsURL),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let lm = obj["localModels"] as? [String: Any],
                   let fit = lm["autoFitMinContextLength"] as? Int, fit > 0 {
                    ctxLength = fit
                }
            }

            // 2. Stat-gated 16 KB log tail reader across current month (survives midnight rollover)
            let fmt = DateFormatter()
            fmt.dateFormat = "yyyy-MM"
            let monthDir = logsRoot.appendingPathComponent(fmt.string(from: Date()), isDirectory: true)
            var latestLog: URL?
            var latestMtime = Date.distantPast
            var latestSize: UInt64 = 0
            var allMonthLogs: [URL] = []
            if let urls = try? fm.contentsOfDirectory(
                at: monthDir,
                includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
            ) {
                let logURLs = urls.filter { $0.pathExtension == "log" }
                allMonthLogs = logURLs.sorted {
                    let a = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    let b = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    return a > b
                }
                if let newest = allMonthLogs.first {
                    let vals = try? newest.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
                    latestLog = newest
                    latestMtime = vals?.contentModificationDate ?? .distantPast
                    latestSize = UInt64(vals?.fileSize ?? 0)
                }
            }

            let logPath = latestLog?.path ?? ""
            let logMtimeMs = latestLog != nil ? latestMtime.timeIntervalSince1970 * 1000.0 : 0
            let logAgeSec = latestLog != nil ? Date().timeIntervalSince(latestMtime) : .infinity
            let logChanged = force || logPath != prevLogPath || abs(logMtimeMs - prevLogMtime) > 1.0 || latestSize != prevLogSize

            var parsedState: String?
            var parsedProgress: Double?
            var parsedKvPct: Double?
            var parsedTps: Double?
            var parsedTokens: Int?

            if logChanged {
                for candidate in allMonthLogs.prefix(2) {
                    guard let handle = try? FileHandle(forReadingFrom: candidate) else { continue }
                    defer { try? handle.close() }
                    let size = (try? handle.seekToEnd()) ?? 0
                    let readLen = min(size, 24_576)
                    guard readLen > 0 else { continue }
                    try? handle.seek(toOffset: size - readLen)
                    guard let tailData = try? handle.read(upToCount: Int(readLen)),
                          let tail = String(data: tailData, encoding: .utf8)
                    else { continue }

                    if let m = Self.lastMatch(#"n_ctx_slot\s*=\s*(\d+)"#, in: tail), let n = Int(m), n > 0 {
                        ctxLength = n
                    }
                    if candidate == latestLog {
                        if let m = Self.lastMatch(#"f_keep\s*=\s*([0-9.]+)"#, in: tail), let v = Double(m) {
                            parsedKvPct = min(100.0, max(0.0, v * 100.0))
                        }
                        if let m = Self.lastMatch(#"tg\s*=\s*([0-9.]+)\s*t/s"#, in: tail), let v = Double(m) {
                            parsedTps = v
                        }
                        if let m = Self.lastMatch(#"stop processing:\s*n_tokens\s*=\s*(\d+)"#, in: tail), let n = Int(m) {
                            parsedTokens = n
                        }
                        if logAgeSec <= 25.0 {
                            let lines = tail.split(separator: "\n")
                            for l in lines.reversed() {
                                if l.contains("stop processing:") {
                                    parsedState = "idle"
                                    break
                                } else if l.contains("n_gen =") {
                                    parsedState = "generating"
                                    break
                                } else if l.contains("prompt processing"), l.contains("progress =") {
                                    if let pStr = Self.lastMatch(#"progress\s*=\s*([0-9.]+)"#, in: String(l)),
                                       let p = Double(pStr) {
                                        if p < 1.0 {
                                            parsedState = "prefilling"
                                            parsedProgress = p
                                        } else {
                                            parsedState = "thinking"
                                        }
                                    } else {
                                        parsedState = "prefilling"
                                    }
                                    break
                                } else if l.contains("launch_slot_:") {
                                    parsedState = "prefilling"
                                    break
                                }
                            }
                        }
                    }
                }
            } else if !logChanged && logAgeSec > 25.0 {
                parsedState = "idle"
            }

            Task { @MainActor in
                guard let self else { return }
                self.isBionicRefreshInFlight = false
                self.lastBionicDbPath = nextDbPath
                self.lastBionicDbMtimeMs = nextDbMtime
                self.lastBionicSessionName = sessionName
                self.lastBionicSessionTsMs = sessionUpdatedMs
                self.lastBionicContextTokens = ctxTokens
                self.lastBionicContextLength = max(1, ctxLength)
                self.lastBionicModelId = modelId
                self.lastBionicPromptCount = promptCount
                self.lastBionicActionRequestId = actionReqId
                self.lastBionicActionReason = actionReason
                self.lastMemoryDbMtimeMs = nextMemMtime
                self.lastBionicMemConsolidated = memConsolidated
                self.lastBionicMemPending = memPending
                self.lastBionicLogPath = logPath
                self.lastBionicLogMtimeMs = logMtimeMs
                self.lastBionicLogSize = latestSize

                guard self.activeHost == .bionic else { return }
                let nowMs = Date().timeIntervalSince1970 * 1000.0
                let hudAgeSec = self.snapshot.updatedAtMs > 0 ? (nowMs - self.snapshot.updatedAtMs) / 1000.0 : .infinity
                let hudToolActive = self.snapshot.state == "tool" && hudAgeSec < 20.0
                var next = self.snapshot
                var changed = false

                if next.memoriesConsolidated != memConsolidated || next.memoriesPending != memPending {
                    next.memoriesConsolidated = memConsolidated
                    next.memoriesPending = memPending
                    changed = true
                }

                // Auto-ingest newly completed Bionic turns into shared episodic buffer when idle (0 GPU, >= 60s throttle)
                let bionicIdle = actionReqId.isEmpty && (parsedState == nil || parsedState == "idle")
                if (bionicDbChanged || force),
                   bionicIdle,
                   !self.isBionicSyncInFlight,
                   (nowMs - self.lastBionicSyncMs) >= 60_000,
                   let rustBin = Self.resolveRustBinary() {
                    self.isBionicSyncInFlight = true
                    self.lastBionicSyncMs = nowMs
                    DispatchQueue.global(qos: .utility).async { [weak self] in
                        let proc = Process()
                        proc.executableURL = URL(fileURLWithPath: rustBin)
                        proc.arguments = ["--sync-bionic-sleep"]
                        proc.standardOutput = FileHandle.nullDevice
                        proc.standardError = FileHandle.nullDevice
                        try? proc.run()
                        proc.waitUntilExit()
                        Task { @MainActor in
                            self?.isBionicSyncInFlight = false
                            self?.lastMemoryDbMtimeMs = 0
                        }
                    }
                }

                if next.workspaceName != sessionName {
                    next.workspaceName = sessionName
                    changed = true
                }
                if sessionUpdatedMs > 0 && next.sessionStartedAtMs != sessionUpdatedMs {
                    next.sessionStartedAtMs = sessionUpdatedMs
                    changed = true
                }
                if !modelId.isEmpty && next.modelId != modelId {
                    next.modelId = modelId
                    changed = true
                }
                if next.promptCount != promptCount {
                    next.promptCount = promptCount
                    changed = true
                }
                if let kv = parsedKvPct { next.kvKeepPct = kv; changed = true }
                if let tps = parsedTps { next.tokensPerSec = tps; changed = true }

                // Prefer Bionic's exact contextEstimation.total (matches UI "Context: 7.7K")
                let effectiveTok = ctxTokens > 0 ? ctxTokens : (parsedTokens ?? 0)
                let effectiveLen = max(1, ctxLength)
                let effectivePct = min(100.0, (Double(effectiveTok) / Double(effectiveLen)) * 100.0)
                if next.contextTokens != effectiveTok || next.contextLength != effectiveLen {
                    next.contextTokens = effectiveTok
                    next.contextLength = effectiveLen
                    next.contextPct = effectivePct
                    changed = true
                }

                if !actionReqId.isEmpty {
                    let reason = actionReason ?? "Bionic needs your input"
                    if self.pendingActionReason != reason {
                        self.pendingActionReason = reason
                    }
                    let line = "Needs Action · \(reason)"
                    if next.state != "needs_action" || next.prefillProgress != nil || next.statusLine != line {
                        next.state = "needs_action"
                        next.prefillProgress = nil
                        next.statusLine = line
                        changed = true
                    }
                    if actionReqId != self.lastNotifiedActionRequestId {
                        self.lastNotifiedActionRequestId = actionReqId
                        if !self.isExpanded {
                            self.activeTab = .hud
                        }
                        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "ai.elementlabs.bionic" {
                            NSSound(named: NSSound.Name("Pop"))?.play()
                        }
                    }
                } else {
                    if self.pendingActionReason != nil {
                        self.pendingActionReason = nil
                    }
                    if !hudToolActive, let st = parsedState {
                        let line: String
                        if st == "prefilling" {
                            if let p = parsedProgress, p > 0 && p < 1.0 {
                                line = "Bionic · Prefilling \(Int(round(p * 100)))%"
                            } else {
                                line = "Bionic · Prefilling"
                            }
                        } else if st == "thinking" {
                            line = "Bionic · Thinking"
                        } else if st == "generating" {
                            line = "Bionic · Generating"
                        } else {
                            line = "Bionic · Ready"
                        }
                        if next.state != st || next.prefillProgress != parsedProgress || next.statusLine != line {
                            next.state = st
                            next.prefillProgress = parsedProgress
                            next.statusLine = line
                            changed = true
                        }
                    } else if !hudToolActive && next.state == "needs_action" {
                        next.state = "idle"
                        next.prefillProgress = nil
                        next.statusLine = "Bionic · Ready"
                        changed = true
                    } else if !hudToolActive && hudAgeSec > 10.0 && next.state == "idle" && next.statusLine != "Bionic · Ready" {
                        next.statusLine = "Bionic · Ready"
                        changed = true
                    }
                }
                if changed {
                    self.snapshot = next
                    self.syncVerb(force: false)
                }
            }
        }
    }

    nonisolated private static func lastMatch(_ pattern: String, in text: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = re.matches(in: text, range: range).last,
              match.numberOfRanges >= 2,
              let r = Range(match.range(at: 1), in: text)
        else { return nil }
        return String(text[r])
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

    var sortedPlans: [PlanEntry] {
        plans.sorted { a, b in
            planSortNewestFirst ? a.modifiedAtMs > b.modifiedAtMs : a.modifiedAtMs < b.modifiedAtMs
        }
    }

    var sortedProjects: [ProjectEntry] {
        switch projectSortMode {
        case .recent:
            return projects.sorted { $0.lastUsedAtMs > $1.lastUsedAtMs }
        case .oldest:
            return projects.sorted { $0.addedAtMs < $1.addedAtMs }
        case .alpha:
            return projects.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        }
    }

    var activeExpandedHeight: CGFloat {
        switch activeTab {
        case .hud: return snapshot.state == "needs_action" ? 266 : 226
        case .plans, .project: return 290
        case .remote: return remote.isEnabled ? 302 : 230
        }
    }

    func refreshPlansAndProjects() {
        let dir = stateDirURL
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let projs = PlansAndProjectsStore.loadRegisteredProjects(stateDir: dir)
            let active = PlansAndProjectsStore.loadActiveProject(stateDir: dir)
            let scannedPlans = PlansAndProjectsStore.scanAllPlans(stateDir: dir, projects: projs)
            let artifacts = PlansAndProjectsStore.listProjectArtifacts(rootPath: active?.rootPath)
            Task { @MainActor in
                guard let self else { return }
                self.projects = projs
                self.activeProjectPath = active?.rootPath
                self.activeProjectArtifacts = artifacts
                self.plans = scannedPlans
            }
        }
    }

    func openInNativeApp(_ filePath: String) {
        NSWorkspace.shared.open(URL(fileURLWithPath: filePath))
    }

    func revealInFinder(_ filePath: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: filePath)])
    }

    func openInTerminal(_ dirPath: String) {
        let terminalURL = URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app")
        let folderURL = URL(fileURLWithPath: dirPath, isDirectory: true)
        NSWorkspace.shared.open([folderURL], withApplicationAt: terminalURL, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
    }

    func pickAndAddProject() {
        isModalOpen = true
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Bind Project"
        panel.message = "Choose or create a project folder to bind as your LM Studio coding sandbox."
        let projectsDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("projects")
        if FileManager.default.fileExists(atPath: projectsDir.path) {
            panel.directoryURL = projectsDir
        }
        let resp = panel.runModal()
        isModalOpen = false
        guard resp == .OK, let url = panel.url else { return }
        let entry = PlansAndProjectsStore.bindProjectFromNotch(
            rootPath: url.path,
            activeScopeId: snapshot.scopeId,
            stateDir: stateDirURL
        )
        activeTab = .project
        refreshPlansAndProjects()
        showToast("Bound \(entry.name)")
    }

    func selectProject(_ entry: ProjectEntry) {
        let updated = PlansAndProjectsStore.bindProjectFromNotch(
            rootPath: entry.rootPath,
            activeScopeId: snapshot.scopeId,
            stateDir: stateDirURL
        )
        refreshPlansAndProjects()
        showToast("Active: \(updated.name)")
    }

    func unbindActiveProject() {
        PlansAndProjectsStore.clearActiveProjectFromNotch(
            activeScopeId: snapshot.scopeId,
            stateDir: stateDirURL
        )
        refreshPlansAndProjects()
        showToast("Unbound project")
    }

    func initKitForActiveProject() {
        guard let root = activeProjectPath else { return }
        let created = PlansAndProjectsStore.scaffoldProjectKitFromNotch(rootPath: root)
        refreshPlansAndProjects()
        showToast(created.isEmpty ? "Kit already ready" : "Created \(created.joined(separator: ", "))")
    }

    func openAccessibilitySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    func toggleAutoSend() {
        let trusted = AXIsProcessTrusted()
        hasAccessibilityPermission = trusted
        if autoSendEnabled && !trusted {
            let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            AXIsProcessTrustedWithOptions([promptKey: true] as CFDictionary)
            openAccessibilitySettings()
            showToast("Enable Colo in Accessibility")
            return
        }
        let next = !autoSendEnabled
        autoSendEnabled = next
        UserDefaults.standard.set(next, forKey: "colo.autoSendEnabled")
        if next && !trusted {
            let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            let opts = [promptKey: true] as CFDictionary
            AXIsProcessTrustedWithOptions(opts)
            openAccessibilitySettings()
            showToast("Enable Colo in Accessibility")
        } else {
            showToast(next ? "Auto-Send ON" : "Auto-Send OFF (copy mode)")
        }
    }

    func deliverCommand(_ command: String, autoSubmit: Bool) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(command, forType: .string)

        let label = command.trimmingCharacters(in: .whitespaces)
        let trusted = AXIsProcessTrusted()
        hasAccessibilityPermission = trusted
        guard autoSendEnabled else {
            showToast("Copied \(label)")
            return
        }
        guard trusted else {
            if !promptedAccessibilityThisSession {
                promptedAccessibilityThisSession = true
                let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
                AXIsProcessTrustedWithOptions([promptKey: true] as CFDictionary)
            }
            showToast("Copied \(label) · Grant Colo Accessibility")
            return
        }

        let targetBundle = activeHost == .bionic ? "ai.elementlabs.bionic" : "ai.elementlabs.lmstudio"
        let targetName = activeHost == .bionic ? "Bionic" : "LM Studio"
        let targetApp = NSRunningApplication
            .runningApplications(withBundleIdentifier: targetBundle)
            .first ?? NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == targetName })

        guard let app = targetApp else {
            showToast("Copied \(command) (open \(targetName))")
            return
        }

        app.activate(options: [])
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) {
            Self.postKey(virtualKey: 9, flags: .maskCommand) // Cmd+V
            if autoSubmit {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                    Self.postKey(virtualKey: 36, flags: []) // Return
                }
            }
        }
        showToast(autoSubmit ? "Sent \(label) → \(targetName)" : "Pasted \(label) → \(targetName)")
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

    func copyCommand(_ command: String) {
        deliverCommand(command, autoSubmit: false)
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
        case "needs_action": return Color(red: 0.90, green: 0.34, blue: 0.98)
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
        let ctxPct = Int(round(snapshot.contextPct))
        let verb = currentVerb.isEmpty ? SpinnerVerbs.nextVerb(for: snapshot.state, avoiding: "") : currentVerb
        switch snapshot.state {
        case "prefilling":
            if let p = snapshot.prefillProgress, p > 0 && p < 1.0 {
                return "\(verb) \(Int(round(p * 100)))%"
            }
            return "\(verb) · \(ctxPct)%"
        case "thinking", "generating", "tool", "sleeping":
            return "\(verb) · \(ctxPct)%"
        case "loop_caught":
            return "\(verb.isEmpty ? "Untangling!" : verb) \(ctxPct)%"
        case "plan_blocked":
            return "\(verb.isEmpty ? "Shielded!" : verb) \(ctxPct)%"
        case "needs_action":
            return "\(verb.isEmpty ? "Action!" : verb) · \(ctxPct)%"
        default:
            return "\(ctxPct)%"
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
