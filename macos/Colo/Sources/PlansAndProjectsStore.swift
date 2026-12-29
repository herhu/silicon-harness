import Foundation

enum NotchTab: String, CaseIterable {
    case hud
    case plans
    case project
    case remote
}

enum PlanViewMode: String {
    case latest
    case all
}

enum ProjectSortMode: String {
    case recent
    case oldest
    case alpha

    var label: String {
        switch self {
        case .recent: return "Recent ↓"
        case .oldest: return "Oldest ↑"
        case .alpha: return "A–Z"
        }
    }

    var next: ProjectSortMode {
        switch self {
        case .recent: return .oldest
        case .oldest: return .alpha
        case .alpha: return .recent
        }
    }
}

struct PlanEntry: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let status: String // "approved" | "draft" | "saved"
    let preview: String
    let scopeLabel: String
    let filePath: String
    let createdAtMs: Double
    let modifiedAtMs: Double
    let isProjectCopy: Bool

    var relativeTime: String {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let sec = max(0, Int((nowMs - modifiedAtMs) / 1000.0))
        if sec < 60 { return "\(sec)s" }
        let mins = sec / 60
        if mins < 60 { return "\(mins)m" }
        let hrs = mins / 60
        if hrs < 24 { return "\(hrs)h" }
        return "\(hrs / 24)d"
    }
}

struct ProjectEntry: Codable, Identifiable, Equatable, Sendable {
    var id: String { rootPath }
    let name: String
    let rootPath: String
    let addedAtMs: Double
    let lastUsedAtMs: Double
    let sandboxed: Bool?
    let boundScopeId: String?
}

struct ProjectArtifacts: Equatable, Sendable {
    let hasAgentsMd: Bool
    let agentsPath: String?
    let skillFiles: [URL]
}

private struct ActivePlanMetaFile: Decodable {
    let id: String?
    let goal: String?
    let status: String?
    let createdAt: String?
    let filePath: String?
}

enum PlansAndProjectsStore {
    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoFallbackFormatter = ISO8601DateFormatter()

    static func parseIsoMs(_ raw: String?) -> Double? {
        guard let raw, !raw.isEmpty else { return nil }
        if let d = isoFormatter.date(from: raw) {
            return d.timeIntervalSince1970 * 1000.0
        }
        if let d = isoFallbackFormatter.date(from: raw) {
            return d.timeIntervalSince1970 * 1000.0
        }
        return nil
    }

    static func loadRegisteredProjects(stateDir: URL) -> [ProjectEntry] {
        let url = stateDir.appendingPathComponent("projects.json")
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([ProjectEntry].self, from: data)
        else { return [] }
        return decoded.filter { FileManager.default.fileExists(atPath: $0.rootPath) }
    }

    static func loadActiveProject(stateDir: URL) -> ProjectEntry? {
        let url = stateDir.appendingPathComponent("active-project.json")
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(ProjectEntry.self, from: data),
              FileManager.default.fileExists(atPath: decoded.rootPath)
        else { return nil }
        return decoded
    }

    private static func writeAtomicJSON<T: Encodable>(_ value: T, to url: URL) {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(value) else { return }
        let tmp = dir.appendingPathComponent(".tmp-\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString.prefix(6))")
        try? data.write(to: tmp, options: .atomic)
        _ = try? fm.replaceItemAt(url, withItemAt: tmp)
    }

    @discardableResult
    static func bindProjectFromNotch(rootPath: String, activeScopeId: String, stateDir: URL) -> ProjectEntry {
        let resolved = URL(fileURLWithPath: rootPath).standardizedFileURL.path
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        var existing = loadRegisteredProjects(stateDir: stateDir)
        let prev = existing.first(where: { $0.rootPath == resolved })
        let cleanScope = activeScopeId.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
        let hasRealScope = !cleanScope.isEmpty && cleanScope != "default" && cleanScope != "local-dev"
        let entry = ProjectEntry(
            name: URL(fileURLWithPath: resolved).lastPathComponent,
            rootPath: resolved,
            addedAtMs: prev?.addedAtMs ?? nowMs,
            lastUsedAtMs: nowMs,
            sandboxed: true,
            boundScopeId: hasRealScope ? cleanScope : "pending"
        )
        existing.removeAll(where: { $0.rootPath == resolved })
        existing.insert(entry, at: 0)
        existing.sort { $0.lastUsedAtMs > $1.lastUsedAtMs }

        writeAtomicJSON(existing, to: stateDir.appendingPathComponent("projects.json"))
        writeAtomicJSON(entry, to: stateDir.appendingPathComponent("active-project.json"))

        if hasRealScope {
            let scopeURL = stateDir
                .appendingPathComponent("scopes", isDirectory: true)
                .appendingPathComponent(cleanScope, isDirectory: true)
                .appendingPathComponent("project.json")
            writeAtomicJSON(entry, to: scopeURL)
        }
        return entry
    }

    static func clearActiveProjectFromNotch(activeScopeId: String, stateDir: URL) {
        let fm = FileManager.default
        let globalURL = stateDir.appendingPathComponent("active-project.json")
        try? fm.removeItem(at: globalURL)
        let cleanScope = activeScopeId.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
        if !cleanScope.isEmpty && cleanScope != "default" && cleanScope != "local-dev" {
            let scopeURL = stateDir
                .appendingPathComponent("scopes", isDirectory: true)
                .appendingPathComponent(cleanScope, isDirectory: true)
                .appendingPathComponent("project.json")
            try? fm.removeItem(at: scopeURL)
        }
    }

    static func scaffoldProjectKitFromNotch(rootPath: String) -> [String] {
        let fm = FileManager.default
        let rootURL = URL(fileURLWithPath: rootPath, isDirectory: true)
        try? fm.createDirectory(at: rootURL, withIntermediateDirectories: true)
        var created: [String] = []

        let agentsURL = rootURL.appendingPathComponent("AGENTS.md")
        if !fm.fileExists(atPath: agentsURL.path) {
            let name = rootURL.lastPathComponent
            let body = "# \(name) — Agent Guidelines\n\n## Stack & Build\n- Add build & test commands here.\n\n## Rules\n- Keep edits focused and run tests after changes.\n"
            try? body.write(to: agentsURL, atomically: true, encoding: .utf8)
            created.append("AGENTS.md")
        }

        for rel in [".silicon/skills", ".silicon/plans"] {
            let dir = rootURL.appendingPathComponent(rel, isDirectory: true)
            if !fm.fileExists(atPath: dir.path) {
                try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
                created.append("\(rel)/")
            }
        }

        let gitDir = rootURL.appendingPathComponent(".git", isDirectory: true)
        if !fm.fileExists(atPath: gitDir.path) && fm.isExecutableFile(atPath: "/usr/bin/git") {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
            proc.arguments = ["init"]
            proc.currentDirectoryURL = rootURL
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            try? proc.run()
            proc.waitUntilExit()
            if proc.terminationStatus == 0 {
                created.append(".git/")
            }
        }
        return created
    }

    static func listProjectArtifacts(rootPath: String?) -> ProjectArtifacts {
        guard let rootPath, !rootPath.isEmpty else {
            return ProjectArtifacts(hasAgentsMd: false, agentsPath: nil, skillFiles: [])
        }
        let fm = FileManager.default
        let rootURL = URL(fileURLWithPath: rootPath, isDirectory: true)
        var agentsPath: String?
        for rel in ["AGENTS.md", ".silicon/AGENTS.md", "CLAUDE.md"] {
            let candidate = rootURL.appendingPathComponent(rel)
            if fm.fileExists(atPath: candidate.path) {
                agentsPath = candidate.path
                break
            }
        }
        let skillsDir = rootURL.appendingPathComponent(".silicon/skills", isDirectory: true)
        let skills = (try? fm.contentsOfDirectory(
            at: skillsDir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ))?.filter { $0.pathExtension.lowercased() == "md" }.sorted { $0.lastPathComponent < $1.lastPathComponent } ?? []

        return ProjectArtifacts(
            hasAgentsMd: agentsPath != nil,
            agentsPath: agentsPath,
            skillFiles: skills
        )
    }

    static func scanAllPlans(stateDir: URL, projects: [ProjectEntry]) -> [PlanEntry] {
        let fm = FileManager.default
        var byStem: [String: PlanEntry] = [:]

        func scanPlansDir(_ dirURL: URL, scopeLabel: String, isProjectCopy: Bool) {
            guard fm.fileExists(atPath: dirURL.path) else { return }
            let activeMetaURL = dirURL.appendingPathComponent("active-plan.json")
            let activeMeta: ActivePlanMetaFile? = (try? Data(contentsOf: activeMetaURL))
                .flatMap { try? JSONDecoder().decode(ActivePlanMetaFile.self, from: $0) }

            guard let urls = try? fm.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: [.contentModificationDateKey, .creationDateKey],
                options: [.skipsHiddenFiles]
            ) else { return }

            for url in urls where url.pathExtension.lowercased() == "md" {
                let stem = url.deletingPathExtension().lastPathComponent
                let vals = try? url.resourceValues(forKeys: [.contentModificationDateKey, .creationDateKey])
                let modMs = (vals?.contentModificationDate ?? Date()).timeIntervalSince1970 * 1000.0
                let createdFallbackMs = (vals?.creationDate ?? vals?.contentModificationDate ?? Date()).timeIntervalSince1970 * 1000.0

                let isMatch = activeMeta?.id == stem || activeMeta?.filePath == url.path
                let status = isMatch ? (activeMeta?.status ?? "draft") : "saved"
                let createdMs = (isMatch ? parseIsoMs(activeMeta?.createdAt) : nil) ?? createdFallbackMs

                let rawText = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
                let lines = rawText.components(separatedBy: .newlines)
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                let heading = lines.first(where: { $0.hasPrefix("# ") })?
                    .dropFirst(2)
                    .trimmingCharacters(in: .whitespaces)
                let fallbackTitle = stem
                    .replacingOccurrences(of: #"^plan-\d+-?"#, with: "", options: .regularExpression)
                    .replacingOccurrences(of: "-", with: " ")
                    .trimmingCharacters(in: .whitespaces)
                let title = (isMatch ? activeMeta?.goal : nil).flatMap { $0.isEmpty ? nil : $0 }
                    ?? heading.flatMap { $0.isEmpty ? nil : $0 }
                    ?? (fallbackTitle.isEmpty ? stem : fallbackTitle.capitalized)

                let previewLines = lines
                    .filter { !$0.isEmpty && !$0.hasPrefix("#") && !$0.hasPrefix("---") }
                    .prefix(2)
                    .joined(separator: " ")
                let preview = String(previewLines.prefix(140))

                let entry = PlanEntry(
                    id: stem,
                    title: title,
                    status: status,
                    preview: preview.isEmpty ? "Markdown implementation plan" : preview,
                    scopeLabel: scopeLabel,
                    filePath: url.path,
                    createdAtMs: createdMs,
                    modifiedAtMs: modMs,
                    isProjectCopy: isProjectCopy
                )

                if let existing = byStem[stem] {
                    // Prefer active status metadata & project copy when deduplicating mirrored plans
                    let mergedStatus = (existing.status == "approved" || existing.status == "draft")
                        ? existing.status
                        : entry.status
                    let chosen = isProjectCopy ? entry : existing
                    byStem[stem] = PlanEntry(
                        id: chosen.id,
                        title: chosen.title,
                        status: mergedStatus,
                        preview: chosen.preview,
                        scopeLabel: isProjectCopy ? scopeLabel : existing.scopeLabel,
                        filePath: chosen.filePath,
                        createdAtMs: min(existing.createdAtMs, entry.createdAtMs),
                        modifiedAtMs: max(existing.modifiedAtMs, entry.modifiedAtMs),
                        isProjectCopy: existing.isProjectCopy || isProjectCopy
                    )
                } else {
                    byStem[stem] = entry
                }
            }
        }

        // 1. Default global plans dir
        scanPlansDir(stateDir.appendingPathComponent("plans", isDirectory: true), scopeLabel: "global", isProjectCopy: false)

        // 2. Scoped plans dirs
        let scopesDir = stateDir.appendingPathComponent("scopes", isDirectory: true)
        if let scopeURLs = try? fm.contentsOfDirectory(at: scopesDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
            for sURL in scopeURLs {
                let pDir = sURL.appendingPathComponent("plans", isDirectory: true)
                scanPlansDir(pDir, scopeLabel: String(sURL.lastPathComponent.prefix(14)), isProjectCopy: false)
            }
        }

        // 3. Registered project `.silicon/plans` dirs
        for proj in projects {
            let pDir = URL(fileURLWithPath: proj.rootPath, isDirectory: true)
                .appendingPathComponent(".silicon/plans", isDirectory: true)
            scanPlansDir(pDir, scopeLabel: proj.name, isProjectCopy: true)
        }

        return Array(byStem.values).sorted { $0.modifiedAtMs > $1.modifiedAtMs }
    }
}
