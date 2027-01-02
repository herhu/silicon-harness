import AppKit
import Combine
import SwiftUI

final class NonActivatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let model = HudModel()
    private var notchPanel: NonActivatingPanel!
    private var petPanel: NonActivatingPanel!
    private var statusItem: NSStatusItem!
    private var autoSendMenuItem: NSMenuItem!
    private var followLmStudioMenuItem: NSMenuItem!
    private var followLmStudio: Bool = true
    private var globalMouseMonitor: Any?
    private var localMouseMonitor: Any?
    private var hoverWorkItem: DispatchWorkItem?
    private var cancellables = Set<AnyCancellable>()
    private var activeScreenFrame: NSRect = .zero

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Single-instance guard so repeated launches never stack duplicate notches
        let myPid = ProcessInfo.processInfo.processIdentifier
        let existing = NSRunningApplication.runningApplications(withBundleIdentifier: "ai.siliconharness.colo")
            .filter { $0.processIdentifier != myPid }
        if !existing.isEmpty {
            NSApp.terminate(nil)
            return
        }

        let defaults = UserDefaults.standard
        if defaults.object(forKey: "colo.followHosts") == nil {
            let legacy = defaults.object(forKey: "siliconNotch.followLmStudio") as? Bool
            defaults.set(legacy ?? true, forKey: "colo.followHosts")
        }
        followLmStudio = defaults.bool(forKey: "colo.followHosts")
        if CommandLine.arguments.contains("--follow-lms") {
            followLmStudio = true
        }

        NSApp.setActivationPolicy(.accessory)
        if FileManager.default.fileExists(atPath: FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".lmstudio/apps/bionic").path) {
            _ = installBundledBionicSkills(overwrite: false)
        }
        setupMenuBarItem()
        setupNotchPanel()
        setupFloatingPetPanel()
        setupMouseHoverMonitoring()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screenConfigChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )

        let wsCenter = NSWorkspace.shared.notificationCenter
        wsCenter.addObserver(
            self,
            selector: #selector(handleWorkspaceAppTerminated(_:)),
            name: NSWorkspace.didTerminateApplicationNotification,
            object: nil
        )
        wsCenter.addObserver(
            self,
            selector: #selector(handleWorkspaceAppLaunched(_:)),
            name: NSWorkspace.didLaunchApplicationNotification,
            object: nil
        )

        // Pick initial host ONCE (never flip automatically on alt-tab/focus)
        if isHostRunning("ai.elementlabs.bionic") && !isHostRunning("ai.elementlabs.lmstudio") {
            model.setActiveHostApp(.bionic)
        } else {
            model.setActiveHostApp(.lmstudio)
        }

        model.$isPetDetached
            .receive(on: DispatchQueue.main)
            .sink { [weak self] detached in
                self?.updateFloatingPetVisibility(detached)
            }
            .store(in: &cancellables)

        model.$autoSendEnabled
            .receive(on: DispatchQueue.main)
            .sink { [weak self] enabled in
                self?.autoSendMenuItem?.state = enabled ? .on : .off
            }
            .store(in: &cancellables)
    }

    private func targetScreen() -> NSScreen {
        NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 })
            ?? NSScreen.main
            ?? NSScreen.screens[0]
    }

    private func measureNotch(on screen: NSScreen) -> (width: CGFloat, height: CGFloat, hardware: Bool) {
        let topInset = screen.safeAreaInsets.top
        if topInset > 0 {
            if let left = screen.auxiliaryTopLeftArea,
               let right = screen.auxiliaryTopRightArea {
                let gap = max(140, screen.frame.width - left.width - right.width)
                return (gap, topInset, true)
            }
            return (184, topInset, true)
        }
        return (160, 28, false)
    }

    private func setupMenuBarItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "cpu", accessibilityDescription: "Colo")
            button.image?.isTemplate = true
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "Toggle Colo Expand", action: #selector(toggleExpand), keyEquivalent: "")
        menu.addItem(withTitle: "Add Project Folder...", action: #selector(addProjectFromMenu), keyEquivalent: "")
        menu.addItem(withTitle: "Detach / Dock Colo Pet", action: #selector(toggleDetachPet), keyEquivalent: "")
        autoSendMenuItem = NSMenuItem(title: "Auto-Send to LM Studio", action: #selector(toggleAutoSendMenu), keyEquivalent: "")
        autoSendMenuItem.state = model.autoSendEnabled ? .on : .off
        menu.addItem(autoSendMenuItem)
        menu.addItem(withTitle: "Open Accessibility Settings...", action: #selector(openAccessibilitySettingsMenu), keyEquivalent: "")
        menu.addItem(withTitle: "Install / Refresh Bionic Skills", action: #selector(refreshBionicSkillsMenu), keyEquivalent: "")
        menu.addItem(withTitle: "Reset Position", action: #selector(resetPositions), keyEquivalent: "")
        menu.addItem(withTitle: "Switch Host (LM Studio / Bionic)", action: #selector(toggleHostMenu), keyEquivalent: "")
        followLmStudioMenuItem = NSMenuItem(
            title: "Follow LM Studio & Bionic (Auto-Quit)",
            action: #selector(toggleFollowLmStudio),
            keyEquivalent: ""
        )
        followLmStudioMenuItem.state = followLmStudio ? .on : .off
        menu.addItem(followLmStudioMenuItem)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Colo", action: #selector(quitApp), keyEquivalent: "q")
        statusItem.menu = menu
    }

    private func setupNotchPanel() {
        let rect = NSRect(x: 0, y: 0, width: NotchIslandView.panelWidth, height: NotchIslandView.panelHeight)
        notchPanel = NonActivatingPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        notchPanel.isOpaque = false
        notchPanel.backgroundColor = .clear
        notchPanel.hasShadow = false
        notchPanel.hidesOnDeactivate = false
        notchPanel.isFloatingPanel = true
        notchPanel.level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 3)
        notchPanel.collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .stationary,
            .ignoresCycle,
        ]
        notchPanel.ignoresMouseEvents = true
        notchPanel.contentView = NSHostingView(rootView: NotchIslandView(model: model))
        positionNotchPanel()
        notchPanel.orderFrontRegardless()
    }

    private func positionNotchPanel() {
        let screen = targetScreen()
        activeScreenFrame = screen.frame
        let geom = measureNotch(on: screen)
        model.updateNotchGeometry(width: geom.width, height: geom.height, hardwareNotch: geom.hardware)

        let x = screen.frame.midX - NotchIslandView.panelWidth / 2.0
        let y = screen.frame.maxY - NotchIslandView.panelHeight
        notchPanel.setFrame(
            NSRect(x: x, y: y, width: NotchIslandView.panelWidth, height: NotchIslandView.panelHeight),
            display: true
        )
    }

    private func setupFloatingPetPanel() {
        let rect = NSRect(x: 0, y: 0, width: 150, height: 132)
        petPanel = NonActivatingPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        petPanel.isOpaque = false
        petPanel.backgroundColor = .clear
        petPanel.hasShadow = false
        petPanel.isMovableByWindowBackground = true
        petPanel.hidesOnDeactivate = false
        petPanel.isFloatingPanel = true
        petPanel.level = .floating
        petPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        petPanel.contentView = NSHostingView(rootView: FloatingPetView(model: model))
        positionDefaultPetPanel()
    }

    private func positionDefaultPetPanel() {
        let screen = targetScreen().visibleFrame
        let x = screen.maxX - 180
        let y = screen.minY + 120
        petPanel.setFrameOrigin(NSPoint(x: x, y: y))
    }

    private func updateFloatingPetVisibility(_ detached: Bool) {
        if detached {
            petPanel.orderFrontRegardless()
        } else {
            petPanel.orderOut(nil)
        }
    }

    private func setupMouseHoverMonitoring() {
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] _ in
            Task { @MainActor in
                self?.evaluateHover(at: NSEvent.mouseLocation)
            }
        }
        localMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved]) { [weak self] event in
            Task { @MainActor in
                self?.evaluateHover(at: NSEvent.mouseLocation)
            }
            return event
        }
    }

    private func currentHitRect() -> NSRect {
        let midX = activeScreenFrame.midX
        let maxY = activeScreenFrame.maxY
        if model.isExpanded {
            let halfW = NotchIslandView.expandedWidth / 2.0 + 10
            let h = model.activeExpandedHeight + (model.hasHardwareNotch ? 12 : 18)
            return NSRect(x: midX - halfW, y: maxY - h, width: halfW * 2, height: h)
        } else {
            let halfW = model.hasHardwareNotch
                ? (model.notchWidth / 2.0 + model.collapsedWingWidth + 8)
                : (model.isActiveAnimationState ? 146 : 115)
            let h = max(model.notchHeight, 38)
            return NSRect(x: midX - halfW, y: maxY - h, width: halfW * 2, height: h)
        }
    }

    private func evaluateHover(at point: NSPoint) {
        if model.isModalOpen { return }
        let inside = currentHitRect().contains(point)
        if notchPanel.ignoresMouseEvents == inside {
            notchPanel.ignoresMouseEvents = !inside
        }

        if inside && !model.isExpanded {
            scheduleExpand(true, delay: 0.02)
        } else if !inside && model.isExpanded {
            scheduleExpand(false, delay: 0.18)
        } else {
            hoverWorkItem?.cancel()
            hoverWorkItem = nil
        }
    }

    private func scheduleExpand(_ expand: Bool, delay: TimeInterval) {
        hoverWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                let stillInside = self.currentHitRect().contains(NSEvent.mouseLocation)
                if expand && stillInside && !self.model.isExpanded {
                    self.model.isExpanded = true
                    self.notchPanel.ignoresMouseEvents = false
                } else if !expand && !stillInside && self.model.isExpanded {
                    self.model.isExpanded = false
                    self.notchPanel.ignoresMouseEvents = !self.currentHitRect().contains(NSEvent.mouseLocation)
                }
            }
        }
        hoverWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    @objc private func screenConfigChanged() {
        positionNotchPanel()
    }

    @objc private func toggleExpand() {
        model.isExpanded.toggle()
        notchPanel.ignoresMouseEvents = !model.isExpanded
    }

    @objc private func toggleDetachPet() {
        model.isPetDetached.toggle()
    }

    @objc private func addProjectFromMenu() {
        model.pickAndAddProject()
    }

    @objc private func toggleAutoSendMenu() {
        model.toggleAutoSend()
    }

    @objc private func openAccessibilitySettingsMenu() {
        model.openAccessibilitySettings()
    }

    @objc private func refreshBionicSkillsMenu() {
        let count = installBundledBionicSkills(overwrite: true)
        model.showToast(count > 0 ? "Installed \(count) Bionic skills" : "No bundled skills found")
    }

    private func installBundledBionicSkills(overwrite: Bool) -> Int {
        guard let skillsDir = Bundle.main.resourceURL?.appendingPathComponent("skills", isDirectory: true) else {
            return 0
        }
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: skillsDir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) else {
            return 0
        }
        let destRoot = fm.homeDirectoryForCurrentUser.appendingPathComponent(".lmstudio/skills", isDirectory: true)
        var installed = 0
        for item in items {
            let srcFile = item.appendingPathComponent("SKILL.md")
            guard fm.fileExists(atPath: srcFile.path) else { continue }
            let destDir = destRoot.appendingPathComponent(item.lastPathComponent, isDirectory: true)
            let destFile = destDir.appendingPathComponent("SKILL.md")
            if !overwrite && fm.fileExists(atPath: destFile.path) {
                continue
            }
            do {
                try fm.createDirectory(at: destDir, withIntermediateDirectories: true)
                if fm.fileExists(atPath: destFile.path) {
                    try fm.removeItem(at: destFile)
                }
                try fm.copyItem(at: srcFile, to: destFile)
                installed += 1
            } catch {
                // Non-fatal: continue installing remaining skills
            }
        }
        return installed
    }

    @objc private func resetPositions() {
        positionNotchPanel()
        positionDefaultPetPanel()
    }

    @objc private func toggleHostMenu() {
        model.toggleActiveHost()
    }

    @objc private func toggleFollowLmStudio() {
        followLmStudio.toggle()
        UserDefaults.standard.set(followLmStudio, forKey: "colo.followHosts")
        followLmStudioMenuItem?.state = followLmStudio ? .on : .off
    }

    private func hostKind(for app: NSRunningApplication?) -> HostApp? {
        guard let app else { return nil }
        if app.bundleIdentifier == "ai.elementlabs.bionic" || app.localizedName == "Bionic" {
            return .bionic
        }
        if app.bundleIdentifier == "ai.elementlabs.lmstudio" || app.localizedName == "LM Studio" {
            return .lmstudio
        }
        return nil
    }

    private func isHostRunning(_ bundleId: String) -> Bool {
        !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty
    }

    @objc private func handleWorkspaceAppTerminated(_ note: Notification) {
        let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        guard followLmStudio, hostKind(for: app) != nil else { return }
        // Only auto-quit when NEITHER LM Studio NOR Bionic remains running
        let lmsAlive = isHostRunning("ai.elementlabs.lmstudio")
        let bionicAlive = isHostRunning("ai.elementlabs.bionic")
        if !lmsAlive && !bionicAlive {
            NSApp.terminate(nil)
        } else if bionicAlive {
            model.setActiveHostApp(.bionic)
        } else if lmsAlive {
            model.setActiveHostApp(.lmstudio)
        }
        model.refreshHostAvailability()
    }

    @objc private func handleWorkspaceAppLaunched(_ note: Notification) {
        model.refreshHostAvailability()
        let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        guard let host = hostKind(for: app) else { return }
        let currentBundle = model.activeHost == .bionic ? "ai.elementlabs.bionic" : "ai.elementlabs.lmstudio"
        // Do NOT hijack the active host if it is already running — user switches manually
        guard !isHostRunning(currentBundle) || model.activeHost == host else { return }
        model.setActiveHostApp(host)
        model.refreshLoadedModelContext(force: true)
        if host == .lmstudio {
            model.refreshActiveLmsConversation(force: true, preferSelectedConfig: true)
        } else {
            model.refreshBionicTelemetry(force: true)
        }
    }

    @objc private func quitApp() {
        model.remote.shutdown()
        NSApp.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        model.remote.shutdown()
    }
}

@main
struct ColoAppMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}
