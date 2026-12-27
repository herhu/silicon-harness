import SwiftUI

/// Top-center MacBook Notch island ("Dynamic Island") with smooth spring hover expansion.
struct NotchIslandView: View {
    @ObservedObject var model: HudModel

    static let expandedWidth: CGFloat = 476
    static let expandedHeight: CGFloat = 198
    static let panelWidth: CGFloat = 500
    static let panelHeight: CGFloat = 216

    private var collapsedWidth: CGFloat {
        model.hasHardwareNotch ? model.notchWidth + 146 : 210
    }

    private var collapsedHeight: CGFloat {
        model.hasHardwareNotch ? max(model.notchHeight, 34) : 30
    }

    private var currentWidth: CGFloat {
        model.isExpanded ? Self.expandedWidth : collapsedWidth
    }

    private var currentHeight: CGFloat {
        model.isExpanded ? Self.expandedHeight : collapsedHeight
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
                        .padding(.top, model.hasHardwareNotch ? model.notchHeight + 6 : 14)
                        .padding(.horizontal, 18)
                        .padding(.bottom, 14)
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
                } else {
                    collapsedWings
                        .frame(width: currentWidth, height: currentHeight)
                        .transition(.opacity)
                }
            }
            .frame(width: currentWidth, height: currentHeight, alignment: .top)
            .padding(.top, model.hasHardwareNotch ? 0 : 6)
            .animation(.spring(response: 0.28, dampingFraction: 0.80), value: model.isExpanded)
        }
        .frame(width: Self.panelWidth, height: Self.panelHeight, alignment: .top)
    }

    private var collapsedWings: some View {
        HStack(spacing: 0) {
            // Left wing: live pixel Silicon Pet + pulsing status dot
            HStack(spacing: 6) {
                SiliconPetView(state: model.snapshot.state, size: 22)
                Circle()
                    .fill(model.modeAccentColor)
                    .frame(width: 6, height: 6)
            }
            .frame(width: model.hasHardwareNotch ? 68 : 60, alignment: .leading)
            .padding(.leading, 12)

            // Center cutout behind physical MacBook camera notch
            Spacer(minLength: model.hasHardwareNotch ? model.notchWidth : 12)

            // Right wing: compact monospaced live readout (ctx% / tok/s / zzz)
            Text(model.wingReadoutText)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundColor(
                    model.snapshot.state == "idle" ? model.contextBarColor : model.modeAccentColor
                )
                .lineLimit(1)
                .frame(width: model.hasHardwareNotch ? 72 : 66, alignment: .trailing)
                .padding(.trailing, 12)
        }
    }

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 11) {
            // Row 1: Pet + Workspace + Mode badge + Session stats + Detach button
            HStack(spacing: 10) {
                SiliconPetView(state: model.snapshot.state, size: 34)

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
                    }

                    Text(model.snapshot.statusLine)
                        .font(.system(size: 10.5))
                        .foregroundColor(.white.opacity(0.55))
                        .lineLimit(1)
                }

                Spacer(minLength: 8)

                VStack(alignment: .trailing, spacing: 2) {
                    Text("\(model.elapsedLabel) · \(model.snapshot.promptCount)p")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundColor(.white.opacity(0.55))
                    Text(model.snapshot.engine == "rust" ? "RUST DAEMON" : "TS FALLBACK")
                        .font(.system(size: 8.5, weight: .bold, design: .monospaced))
                        .foregroundColor(.white.opacity(0.32))
                }

                Button(action: {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                        model.isPetDetached.toggle()
                    }
                }) {
                    Image(systemName: model.isPetDetached ? "pin.fill" : "pin")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(model.isPetDetached ? model.modeAccentColor : .white.opacity(0.7))
                        .frame(width: 26, height: 26)
                        .background(Color.white.opacity(0.08))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .help(model.isPetDetached ? "Dock Silicon Pet back into Notch" : "Detach floating Silicon Pet")
            }

            // Row 2: Codex-style smooth Context bar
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

            // Row 3: Telemetry & Sleep Memory strip
            HStack(spacing: 10) {
                telemetryPill(
                    "KV",
                    model.snapshot.kvKeepPct.map { "~\(Int(round($0)))%" } ?? "—"
                )
                telemetryPill(
                    "TTFT",
                    model.snapshot.ttftSec.map { $0 < 10 ? String(format: "%.1fs", $0) : "\(Int(round($0)))s" } ?? "—"
                )
                telemetryPill(
                    "SPD",
                    model.snapshot.tokensPerSec.flatMap { $0 > 0 ? String(format: "%.1ft/s", $0) : nil } ?? "—"
                )
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    Image(systemName: "brain.head.profile")
                        .font(.system(size: 10))
                        .foregroundColor(Color(red: 0.68, green: 0.56, blue: 1.0))
                    Text("\(model.snapshot.memoriesConsolidated) mem · \(model.snapshot.memoriesPending) pend")
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundColor(.white.opacity(0.75))
                }
                if model.snapshot.planStatus != "none" {
                    Text(model.snapshot.planStatus == "approved" ? "PLAN OK" : "PLAN RO")
                        .font(.system(size: 9, weight: .bold, design: .monospaced))
                        .foregroundColor(
                            model.snapshot.planStatus == "approved"
                                ? Color(red: 0.30, green: 0.90, blue: 0.62)
                                : Color(red: 0.98, green: 0.72, blue: 0.24)
                        )
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(Color.white.opacity(0.08))
                        .clipShape(Capsule())
                }
            }

            // Row 4: Quick Command Pills (or copy toast confirmation)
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
                } else {
                    quickCmdButton("/sleep", icon: "moon.stars")
                    quickCmdButton("/plan", icon: "lock.shield")
                    quickCmdButton("/explore", icon: "sparkles")
                    quickCmdButton("/compact", icon: "arrow.down.right.and.arrow.up.left")
                    quickCmdButton("/rescue", icon: "lifepreserver")
                    Spacer()
                }
            }
        }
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

    private func quickCmdButton(_ cmd: String, icon: String) -> some View {
        Button(action: { model.copyCommand(cmd) }) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.system(size: 9.5, weight: .semibold))
                Text(cmd)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
            }
            .foregroundColor(.white.opacity(0.86))
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color.white.opacity(0.08))
            .overlay(
                Capsule()
                    .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
            )
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

/// Detachable floating pixel Silicon Pet desktop companion (inspired by the Codex/NULL bot).
struct FloatingPetView: View {
    @ObservedObject var model: HudModel
    @State private var isHovered = false

    var body: some View {
        VStack(spacing: 5) {
            if isHovered || model.toastMessage != nil {
                Text(model.toastMessage ?? "\(model.wingReadoutText) · \(model.snapshot.workspaceName)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(.white)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color(red: 0.07, green: 0.07, blue: 0.09).opacity(0.94))
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.12), lineWidth: 1))
                    .clipShape(Capsule())
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            SiliconPetView(state: model.snapshot.state, size: 58)
                .shadow(color: model.modeAccentColor.opacity(0.32), radius: 10, x: 0, y: 2)

            // Compact action pill below pet
            HStack(spacing: 2) {
                petIconButton("sparkles", help: "Copy /explore") {
                    model.copyCommand("/explore ")
                }
                Divider()
                    .frame(height: 12)
                    .overlay(Color.white.opacity(0.15))
                petIconButton("moon.stars", help: "Copy /sleep") {
                    model.copyCommand("/sleep")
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
