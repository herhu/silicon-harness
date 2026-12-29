import SwiftUI

/// Top-center MacBook Notch island ("Dynamic Island") with smooth spring hover expansion,
/// 3-tab hub (`HUD` | `Plans` | `Project`), clickable native Markdown opens, and Auto-Send.
struct NotchIslandView: View {
    @ObservedObject var model: HudModel

    static let expandedWidth: CGFloat = 492
    static let panelWidth: CGFloat = 524
    static let panelHeight: CGFloat = 326

    private var collapsedWidth: CGFloat {
        model.hasHardwareNotch
            ? (model.notchWidth + model.collapsedWingWidth * 2)
            : (model.isActiveAnimationState ? 276 : 210)
    }

    private var collapsedHeight: CGFloat {
        model.hasHardwareNotch ? max(model.notchHeight, 34) : 30
    }

    private var currentWidth: CGFloat {
        model.isExpanded ? Self.expandedWidth : collapsedWidth
    }

    private var currentHeight: CGFloat {
        model.isExpanded ? model.activeExpandedHeight : collapsedHeight
    }

    private var bottomCornerRadius: CGFloat {
        model.isExpanded ? 22 : (model.hasHardwareNotch ? 14 : 15)
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.clear
                .frame(width: Self.panelWidth, height: Self.panelHeight)

            ZStack(alignment: .top) {
                UnevenRoundedRectangle(
                    topLeadingRadius: model.hasHardwareNotch ? 0 : bottomCornerRadius,
                    bottomLeadingRadius: bottomCornerRadius,
                    bottomTrailingRadius: bottomCornerRadius,
                    topTrailingRadius: model.hasHardwareNotch ? 0 : bottomCornerRadius,
                    style: .continuous
                )
                .fill(Color(red: 0.035, green: 0.035, blue: 0.045))
                .overlay(
                    UnevenRoundedRectangle(
                        topLeadingRadius: model.hasHardwareNotch ? 0 : bottomCornerRadius,
                        bottomLeadingRadius: bottomCornerRadius,
                        bottomTrailingRadius: bottomCornerRadius,
                        topTrailingRadius: model.hasHardwareNotch ? 0 : bottomCornerRadius,
                        style: .continuous
                    )
                    .strokeBorder(Color.white.opacity(model.isExpanded ? 0.13 : 0.07), lineWidth: 1)
                )
                .shadow(
                    color: .black.opacity(model.isExpanded ? 0.55 : 0.25),
                    radius: model.isExpanded ? 20 : 6,
                    x: 0,
                    y: model.isExpanded ? 8 : 2
                )

                if model.isExpanded {
                    expandedContent
                        .padding(.top, model.hasHardwareNotch ? model.notchHeight + 6 : 12)
                        .padding(.horizontal, 16)
                        .padding(.bottom, 13)
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
                } else {
                    collapsedWings
                        .frame(width: currentWidth, height: currentHeight)
                        .transition(.opacity)
                }
            }
            .frame(width: currentWidth, height: currentHeight, alignment: .top)
            .padding(.top, model.hasHardwareNotch ? 0 : 6)
            .animation(.spring(response: 0.26, dampingFraction: 0.82), value: model.isExpanded)
            .animation(.spring(response: 0.24, dampingFraction: 0.84), value: model.activeTab)
            .animation(.spring(response: 0.34, dampingFraction: 0.80), value: model.isActiveAnimationState)
        }
        .frame(width: Self.panelWidth, height: Self.panelHeight, alignment: .top)
    }

    private var collapsedWings: some View {
        HStack(spacing: 0) {
            // Left wing: Silicon Pet + magic bubble stream launching toward the camera notch
            HStack(spacing: 6) {
                SiliconPetView(state: model.snapshot.state, size: 22)
                if model.isActiveAnimationState {
                    MagicBubbleStreamView(
                        color: model.modeAccentColor,
                        isOutgoing: true,
                        active: true
                    )
                    .frame(maxWidth: .infinity, maxHeight: 22)
                    .transition(.opacity)
                } else {
                    Circle()
                        .fill(model.modeAccentColor)
                        .frame(width: 6, height: 6)
                }
            }
            .padding(.leading, 14)
            .padding(.trailing, 4)
            .frame(width: model.hasHardwareNotch ? model.collapsedWingWidth : 108, alignment: .leading)

            // Center spacer locked dead-center over the physical MacBook camera notch
            Spacer(minLength: model.hasHardwareNotch ? model.notchWidth : 10)

            // Right wing: emerging magic sparkles + shimmering rotating verb with generous right margin
            HStack(spacing: 4) {
                if model.isActiveAnimationState {
                    MagicBubbleStreamView(
                        color: model.modeAccentColor,
                        isOutgoing: false,
                        active: true
                    )
                    .frame(width: 24, height: 22)
                    .transition(.opacity)
                }
                if model.remote.isPaired {
                    HStack(spacing: 3) {
                        Circle()
                            .fill(Color(red: 0.18, green: 0.91, blue: 0.71))
                            .frame(width: 5, height: 5)
                        Text("1:1")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundColor(Color(red: 0.18, green: 0.91, blue: 0.71))
                    }
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(Color(red: 0.18, green: 0.91, blue: 0.71).opacity(0.16))
                    .clipShape(Capsule())
                }
                Text(model.wingReadoutText)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundColor(
                        model.isActiveAnimationState ? model.modeAccentColor : model.contextBarColor
                    )
                    .shadow(
                        color: model.isActiveAnimationState ? model.modeAccentColor.opacity(0.45) : .clear,
                        radius: 5,
                        x: 0,
                        y: 0
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.80)
                    .contentTransition(.numericText())
                    .animation(.easeInOut(duration: 0.25), value: model.currentVerb)
            }
            .padding(.leading, 4)
            .padding(.trailing, 18)
            .frame(width: model.hasHardwareNotch ? model.collapsedWingWidth : 154, alignment: .trailing)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            if model.snapshot.state == "needs_action" {
                model.focusActiveHostApp()
            }
        }
    }

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            tabSwitcherHeader

            switch model.activeTab {
            case .hud:
                hudTabBody
            case .plans:
                plansTabBody
            case .project:
                projectTabBody
            case .remote:
                RemoteTabView(remote: model.remote)
            }
        }
    }

    private var tabSwitcherHeader: some View {
        HStack(spacing: 6) {
            tabPill(.hud, label: "HUD", icon: "gauge.medium")
            tabPill(.plans, label: "Plans (\(model.plans.count))", icon: "doc.text")
            tabPill(.project, label: "Project", icon: "folder")
            tabPill(.remote, label: model.remote.isPaired ? "1:1" : "Remote", icon: "iphone")

            Spacer(minLength: 8)

            // Auto-Send toggle (bolt icon with live Accessibility warning)
            Button(action: { model.toggleAutoSend() }) {
                let needsAccess = model.autoSendEnabled && !model.hasAccessibilityPermission
                Image(
                    systemName: needsAccess
                        ? "bolt.trianglebadge.exclamationmark.fill"
                        : (model.autoSendEnabled ? "bolt.fill" : "bolt")
                )
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundColor(
                        needsAccess
                            ? Color(red: 1.0, green: 0.56, blue: 0.16)
                            : model.autoSendEnabled
                                ? Color(red: 0.98, green: 0.78, blue: 0.22)
                                : .white.opacity(0.45)
                    )
                    .frame(width: 24, height: 22)
                    .background(
                        needsAccess
                            ? Color(red: 1.0, green: 0.56, blue: 0.16).opacity(0.20)
                            : Color.white.opacity(model.autoSendEnabled ? 0.14 : 0.06)
                    )
                    .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .help(
                model.autoSendEnabled && !model.hasAccessibilityPermission
                    ? "Auto-Send needs Accessibility — click to enable Colo in System Settings"
                    : model.autoSendEnabled
                        ? "Auto-Send: ON"
                        : "Auto-Send: OFF (copy mode)"
            )

            // Detach / Dock Pixel Silicon Pet
            Button(action: {
                withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                    model.isPetDetached.toggle()
                }
            }) {
                Image(systemName: model.isPetDetached ? "pin.fill" : "pin")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundColor(model.isPetDetached ? model.modeAccentColor : .white.opacity(0.65))
                    .frame(width: 24, height: 22)
                    .background(Color.white.opacity(0.08))
                    .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .help(model.isPetDetached ? "Dock Colo Pet back into Notch" : "Detach floating Colo Pet")
        }
    }

    private func tabPill(_ tab: NotchTab, label: String, icon: String) -> some View {
        let active = model.activeTab == tab
        return Button(action: {
            model.activeTab = tab
            if tab != .hud {
                model.refreshPlansAndProjects()
            }
        }) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.system(size: 9.5, weight: .semibold))
                Text(label)
                    .font(.system(size: 10.5, weight: .semibold))
            }
            .foregroundColor(active ? .white : .white.opacity(0.55))
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(active ? Color.white.opacity(0.15) : Color.white.opacity(0.04))
            .overlay(
                Capsule()
                    .strokeBorder(Color.white.opacity(active ? 0.16 : 0.05), lineWidth: 1)
            )
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    // === TAB 1: HUD ===
    private var hudTabBody: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                SiliconPetView(state: model.snapshot.state, size: 32)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(model.snapshot.workspaceName)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white)
                            .lineLimit(1)

                        Text(model.modeBadgeText)
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundColor(model.modeAccentColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(model.modeAccentColor.opacity(0.16))
                            .clipShape(Capsule())

                        Button(action: { model.toggleActiveHost() }) {
                            HStack(spacing: 3) {
                                Text(model.activeHost.rawValue)
                                    .font(.system(size: 9, weight: .bold, design: .monospaced))
                                if model.otherHostRunning {
                                    Image(systemName: "arrow.left.arrow.right")
                                        .font(.system(size: 7.5, weight: .bold))
                                }
                            }
                            .foregroundColor(
                                model.activeHost == .bionic
                                    ? Color(red: 0.35, green: 0.86, blue: 0.96)
                                    : .white.opacity(0.68)
                            )
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                model.activeHost == .bionic
                                    ? Color(red: 0.35, green: 0.86, blue: 0.96).opacity(0.16)
                                    : Color.white.opacity(0.08)
                            )
                            .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .help(
                            model.otherHostRunning
                                ? "Click to switch HUD manually between LM Studio and Bionic"
                                : "Only \(model.activeHost == .bionic ? "Bionic" : "LM Studio") is currently open"
                        )
                    }
                    Text(model.displaySubtitle)
                        .font(.system(size: 10.5))
                        .foregroundColor(.white.opacity(0.55))
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                VStack(alignment: .trailing, spacing: 2) {
                    Text("\(model.elapsedLabel) · \(model.snapshot.promptCount)p")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundColor(.white.opacity(0.55))
                    Text(model.snapshot.engine == "rust" ? "RUST DAEMON" : "TS FALLBACK")
                        .font(.system(size: 8.5, weight: .bold, design: .monospaced))
                        .foregroundColor(.white.opacity(0.32))
                }
            }

            HStack(spacing: 10) {
                Text("Context")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(.white.opacity(0.72))
                    .frame(width: 48, alignment: .leading)

                GeometryReader { geo in
                    let pct = max(0, min(1, model.snapshot.contextPct / 100.0))
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.white.opacity(0.10))
                            .frame(height: 7)
                        Capsule()
                            .fill(model.contextBarColor)
                            .frame(width: max(pct > 0 ? 6 : 0, geo.size.width * pct), height: 7)
                    }
                }
                .frame(height: 7)

                Text("\(Int(round(model.snapshot.contextPct)))%")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundColor(.white)
                    .frame(width: 32, alignment: .trailing)

                Text("\(HudModel.compactTokens(model.snapshot.contextTokens)) / \(HudModel.compactTokens(model.snapshot.contextLength))")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundColor(.white.opacity(0.55))
                    .frame(width: 88, alignment: .trailing)
            }

            HStack(spacing: 10) {
                telemetryPill("KV", model.snapshot.kvKeepPct.map { "~\(Int(round($0)))%" } ?? "—")
                telemetryPill("TTFT", model.snapshot.ttftSec.map { $0 < 10 ? String(format: "%.1fs", $0) : "\(Int(round($0)))s" } ?? "—")
                telemetryPill("SPD", model.snapshot.tokensPerSec.flatMap { $0 > 0 ? String(format: "%.1ft/s", $0) : nil } ?? "—")
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    Image(systemName: "brain.head.profile")
                        .font(.system(size: 10))
                        .foregroundColor(Color(red: 0.68, green: 0.56, blue: 1.0))
                    Text("\(model.snapshot.memoriesConsolidated) mem · \(model.snapshot.memoriesPending) pend")
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundColor(.white.opacity(0.75))
                }
            }

            if model.snapshot.state == "needs_action" {
                Button(action: { model.focusActiveHostApp() }) {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.bubble.fill")
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundColor(model.modeAccentColor)
                        Text("NEEDS ACTION")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundColor(model.modeAccentColor)
                        Text(model.pendingActionReason ?? "Waiting for your approval")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundColor(.white)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text("Open \(model.activeHost == .bionic ? "Bionic" : "LM Studio") ↗")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundColor(.black)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3.5)
                            .background(model.modeAccentColor)
                            .clipShape(Capsule())
                    }
                    .padding(.horizontal, 10)
                    .frame(height: 32)
                    .background(model.modeAccentColor.opacity(0.16))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10)
                            .strokeBorder(model.modeAccentColor.opacity(0.45), lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
            }

            quickCommandRow
        }
    }

    // === TAB 2: PLANS (Latest | All Scrollable · Newest ↓ | Oldest ↑ · Native .md Open) ===
    private var plansTabBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                miniToggle("Latest", active: model.planViewMode == .latest) {
                    model.planViewMode = .latest
                }
                miniToggle("All", active: model.planViewMode == .all) {
                    model.planViewMode = .all
                }

                Spacer()

                Button(action: { model.planSortNewestFirst.toggle() }) {
                    HStack(spacing: 3) {
                        Image(systemName: model.planSortNewestFirst ? "arrow.down" : "arrow.up")
                            .font(.system(size: 9, weight: .bold))
                        Text(model.planSortNewestFirst ? "Newest" : "Oldest")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundColor(.white.opacity(0.78))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(Color.white.opacity(0.08))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }

            let list = model.sortedPlans
            if list.isEmpty {
                VStack(spacing: 8) {
                    Spacer()
                    Text("No saved plans yet")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(.white.opacity(0.55))
                    quickCmdButton("/plan ", display: "Start /plan", icon: "lock.shield", autoSubmit: false)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if model.planViewMode == .latest, let latest = list.first {
                Button(action: { model.openInNativeApp(latest.filePath) }) {
                    VStack(alignment: .leading, spacing: 7) {
                        HStack(spacing: 6) {
                            planStatusBadge(latest.status)
                            Text(latest.scopeLabel)
                                .font(.system(size: 9.5, design: .monospaced))
                                .foregroundColor(.white.opacity(0.45))
                            Spacer()
                            Text(latest.relativeTime)
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundColor(.white.opacity(0.45))
                        }

                        Text(latest.title)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundColor(.white)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)

                        Text(latest.preview)
                            .font(.system(size: 10.5))
                            .foregroundColor(.white.opacity(0.60))
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)

                        HStack(spacing: 8) {
                            Label("Open .md", systemImage: "arrow.up.right.square")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundColor(Color(red: 0.42, green: 0.72, blue: 1.0))
                            Spacer()
                            Button(action: { model.revealInFinder(latest.filePath) }) {
                                Image(systemName: "folder")
                                    .font(.system(size: 11))
                                    .foregroundColor(.white.opacity(0.65))
                            }
                            .buttonStyle(.plain)
                            .help("Reveal in Finder")
                        }
                        .padding(.top, 2)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.white.opacity(0.06))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.white.opacity(0.10), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .buttonStyle(.plain)
                Spacer(minLength: 0)
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    LazyVStack(spacing: 5) {
                        ForEach(list) { plan in
                            HStack(spacing: 8) {
                                Button(action: { model.openInNativeApp(plan.filePath) }) {
                                    HStack(spacing: 8) {
                                        planStatusBadge(plan.status)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(plan.title)
                                                .font(.system(size: 11.5, weight: .semibold))
                                                .foregroundColor(.white)
                                                .lineLimit(1)
                                            Text("\(plan.scopeLabel) · \(plan.relativeTime)")
                                                .font(.system(size: 9.5, design: .monospaced))
                                                .foregroundColor(.white.opacity(0.45))
                                        }
                                        Spacer()
                                        Image(systemName: "arrow.up.right")
                                            .font(.system(size: 9.5, weight: .semibold))
                                            .foregroundColor(.white.opacity(0.45))
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button(action: { model.revealInFinder(plan.filePath) }) {
                                    Image(systemName: "folder")
                                        .font(.system(size: 10.5))
                                        .foregroundColor(.white.opacity(0.55))
                                }
                                .buttonStyle(.plain)
                                .help("Reveal in Finder")
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(Color.white.opacity(0.05))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                .frame(maxHeight: .infinity)
            }
        }
    }

    // === TAB 3: PROJECT (+ Add Project Picker · Auto-Sorted List · AGENTS.md & Skills) ===
    private var projectTabBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Button(action: { model.pickAndAddProject() }) {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 9.5, weight: .bold))
                        Text("Add Project")
                            .font(.system(size: 10.5, weight: .semibold))
                    }
                    .foregroundColor(.black)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(Color(red: 0.42, green: 0.78, blue: 1.0))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                if let activePath = model.activeProjectPath {
                    if let agents = model.activeProjectArtifacts.agentsPath {
                        Button(action: { model.openInNativeApp(agents) }) {
                            HStack(spacing: 3) {
                                Image(systemName: "doc.plaintext")
                                    .font(.system(size: 9))
                                Text("AGENTS.md")
                                    .font(.system(size: 10, weight: .semibold))
                            }
                            .foregroundColor(.white.opacity(0.85))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.white.opacity(0.09))
                            .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button(action: { model.initKitForActiveProject() }) {
                            Text("Init Kit")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundColor(Color(red: 0.98, green: 0.76, blue: 0.28))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Color(red: 0.98, green: 0.76, blue: 0.28).opacity(0.15))
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .help("Scaffold AGENTS.md, .silicon/skills, .silicon/plans & git init in \(activePath)")
                    }
                }

                Spacer()

                Button(action: { model.projectSortMode = model.projectSortMode.next }) {
                    Text(model.projectSortMode.label)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.white.opacity(0.78))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3.5)
                        .background(Color.white.opacity(0.08))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }

            let projs = model.sortedProjects
            if projs.isEmpty {
                VStack(spacing: 6) {
                    Spacer()
                    Text("No project folders bound yet")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(.white.opacity(0.55))
                    Text("Click + Add Project to sandbox coding edits & auto-load AGENTS.md")
                        .font(.system(size: 10))
                        .foregroundColor(.white.opacity(0.38))
                        .multilineTextAlignment(.center)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    LazyVStack(spacing: 5) {
                        ForEach(projs) { proj in
                            let isActive = proj.rootPath == model.activeProjectPath
                            HStack(spacing: 8) {
                                Button(action: { model.selectProject(proj) }) {
                                    HStack(spacing: 7) {
                                        Image(systemName: isActive ? "checkmark.shield.fill" : "folder.fill")
                                            .font(.system(size: 11))
                                            .foregroundColor(
                                                isActive
                                                    ? Color(red: 0.28, green: 0.90, blue: 0.62)
                                                    : Color(red: 0.48, green: 0.72, blue: 1.0)
                                            )
                                        VStack(alignment: .leading, spacing: 1) {
                                            HStack(spacing: 5) {
                                                Text(proj.name)
                                                    .font(.system(size: 11.5, weight: .semibold))
                                                    .foregroundColor(.white)
                                                    .lineLimit(1)
                                                if isActive {
                                                    Text("SANDBOX")
                                                        .font(.system(size: 8, weight: .bold, design: .monospaced))
                                                        .foregroundColor(Color(red: 0.28, green: 0.90, blue: 0.62))
                                                        .padding(.horizontal, 4)
                                                        .padding(.vertical, 1)
                                                        .background(Color(red: 0.28, green: 0.90, blue: 0.62).opacity(0.16))
                                                        .clipShape(Capsule())
                                                }
                                            }
                                            Text(proj.rootPath.replacingOccurrences(of: FileManager.default.homeDirectoryForCurrentUser.path, with: "~"))
                                                .font(.system(size: 9.5, design: .monospaced))
                                                .foregroundColor(.white.opacity(0.42))
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button(action: { model.revealInFinder(proj.rootPath) }) {
                                    Image(systemName: "folder")
                                        .font(.system(size: 10.5))
                                        .foregroundColor(.white.opacity(0.6))
                                }
                                .buttonStyle(.plain)
                                .help("Open in Finder")

                                Button(action: { model.openInTerminal(proj.rootPath) }) {
                                    Image(systemName: "terminal")
                                        .font(.system(size: 10.5))
                                        .foregroundColor(.white.opacity(0.6))
                                }
                                .buttonStyle(.plain)
                                .help("Open in Terminal")

                                if isActive {
                                    Button(action: { model.unbindActiveProject() }) {
                                        Image(systemName: "xmark.circle")
                                            .font(.system(size: 10.5))
                                            .foregroundColor(.white.opacity(0.55))
                                    }
                                    .buttonStyle(.plain)
                                    .help("Unbind project from this chat")
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(Color.white.opacity(isActive ? 0.10 : 0.05))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8)
                                    .strokeBorder(Color.white.opacity(isActive ? 0.16 : 0.04), lineWidth: 1)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                .frame(maxHeight: .infinity)
            }

            if !model.activeProjectArtifacts.skillFiles.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 5) {
                        Text("Skills:")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundColor(.white.opacity(0.45))
                        ForEach(model.activeProjectArtifacts.skillFiles, id: \.path) { url in
                            Button(action: { model.openInNativeApp(url.path) }) {
                                Text(url.deletingPathExtension().lastPathComponent)
                                    .font(.system(size: 9.5, design: .monospaced))
                                    .foregroundColor(.white.opacity(0.8))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Color.white.opacity(0.08))
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
    }

    private var quickCommandRow: some View {
        HStack(spacing: 6) {
            if let toast = model.toastMessage {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundColor(Color(red: 0.28, green: 0.90, blue: 0.62))
                    Text(toast)
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundColor(.white)
                }
                Spacer()
            } else if model.activeHost == .bionic {
                quickCmdButton("@sleep", display: "@sleep", icon: "moon.stars", autoSubmit: true)
                quickCmdButton("@plan ", display: "@plan", icon: "lock.shield", autoSubmit: false)
                quickCmdButton("@explore ", display: "@explore", icon: "sparkles", autoSubmit: false)
                quickCmdButton("@learn ", display: "@learn", icon: "brain.head.profile", autoSubmit: false)
                Button(action: { model.focusActiveHostApp() }) {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text("Open")
                            .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    }
                    .foregroundColor(.white.opacity(0.86))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Color.white.opacity(0.08))
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.10), lineWidth: 1))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                Spacer()
            } else {
                quickCmdButton("/sleep", display: "/sleep", icon: "moon.stars", autoSubmit: true)
                quickCmdButton("/plan ", display: "/plan", icon: "lock.shield", autoSubmit: false)
                quickCmdButton("/explore ", display: "/explore", icon: "sparkles", autoSubmit: false)
                quickCmdButton("/compact", display: "/compact", icon: "arrow.down.right.and.arrow.up.left", autoSubmit: true)
                quickCmdButton("/rescue", display: "/rescue", icon: "lifepreserver", autoSubmit: true)
                Spacer()
            }
        }
    }

    private func planStatusBadge(_ status: String) -> some View {
        let color: Color = status == "approved"
            ? Color(red: 0.28, green: 0.90, blue: 0.62)
            : status == "draft"
                ? Color(red: 0.98, green: 0.72, blue: 0.24)
                : Color.white.opacity(0.55)
        return Text(status.uppercased())
            .font(.system(size: 8.5, weight: .bold, design: .monospaced))
            .foregroundColor(color)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(color.opacity(0.15))
            .clipShape(Capsule())
    }

    private func miniToggle(_ label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 10, weight: .semibold))
                .foregroundColor(active ? .white : .white.opacity(0.55))
                .padding(.horizontal, 8)
                .padding(.vertical, 3.5)
                .background(active ? Color.white.opacity(0.16) : Color.white.opacity(0.05))
                .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private func telemetryPill(_ label: String, _ value: String) -> some View {
        HStack(spacing: 3) {
            Text(label)
                .font(.system(size: 9, weight: .bold, design: .monospaced))
                .foregroundColor(.white.opacity(0.40))
            Text(value)
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundColor(.white.opacity(0.88))
        }
    }

    private func quickCmdButton(_ cmd: String, display: String, icon: String, autoSubmit: Bool) -> some View {
        Button(action: { model.deliverCommand(cmd, autoSubmit: autoSubmit) }) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.system(size: 9.5, weight: .semibold))
                Text(display)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
            }
            .foregroundColor(.white.opacity(0.86))
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color.white.opacity(0.08))
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.10), lineWidth: 1))
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

/// Detachable floating pixel Silicon Pet desktop companion.
struct FloatingPetView: View {
    @ObservedObject var model: HudModel
    @State private var isHovered = false

    var body: some View {
        let needsAction = model.snapshot.state == "needs_action"
        let hostName = model.activeHost == .bionic ? "Bionic" : "LM Studio"
        VStack(spacing: 5) {
            if needsAction || isHovered || model.toastMessage != nil {
                Button(action: {
                    if needsAction {
                        model.focusActiveHostApp()
                    }
                }) {
                    Text(
                        needsAction
                            ? "⚡ Action! · Tap to open \(hostName)"
                            : (model.toastMessage ?? "\(model.wingReadoutText) · \(model.snapshot.workspaceName)")
                    )
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(.white)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        needsAction
                            ? model.modeAccentColor.opacity(0.28)
                            : Color(red: 0.07, green: 0.07, blue: 0.09).opacity(0.94)
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(
                                needsAction ? model.modeAccentColor.opacity(0.75) : Color.white.opacity(0.12),
                                lineWidth: 1
                            )
                    )
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            SiliconPetView(state: model.snapshot.state, size: 58)
                .shadow(color: model.modeAccentColor.opacity(0.32), radius: 10, x: 0, y: 2)
                .onTapGesture {
                    if needsAction {
                        model.focusActiveHostApp()
                    }
                }

            HStack(spacing: 2) {
                let exploreCmd = model.activeHost == .bionic ? "@explore " : "/explore "
                let sleepCmd = model.activeHost == .bionic ? "@sleep" : "/sleep"
                petIconButton("sparkles", help: "Send \(exploreCmd.trimmingCharacters(in: .whitespaces))") {
                    model.deliverCommand(exploreCmd, autoSubmit: false)
                }
                Divider()
                    .frame(height: 12)
                    .overlay(Color.white.opacity(0.15))
                petIconButton("moon.stars", help: "Send \(sleepCmd)") {
                    model.deliverCommand(sleepCmd, autoSubmit: true)
                }
                Divider()
                    .frame(height: 12)
                    .overlay(Color.white.opacity(0.15))
                petIconButton("arrow.up.to.line", help: "Dock back in Notch") {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                        model.isPetDetached = false
                    }
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(Color(red: 0.08, green: 0.08, blue: 0.10).opacity(0.95))
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.14), lineWidth: 1))
            .clipShape(Capsule())
            .shadow(color: .black.opacity(0.4), radius: 6, x: 0, y: 2)
        }
        .padding(8)
        .frame(width: 150, height: 132)
        .onHover { inside in
            withAnimation(.easeInOut(duration: 0.15)) {
                isHovered = inside
            }
        }
    }

    private func petIconButton(_ sfSymbol: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: sfSymbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(.white.opacity(0.85))
                .frame(width: 24, height: 22)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
    }
}
