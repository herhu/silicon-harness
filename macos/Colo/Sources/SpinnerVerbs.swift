import SwiftUI

/// Claude-style rotating whimsical status verbs tailored to every Silicon Harness state.
enum SpinnerVerbs {
    private static let thinking: [String] = [
        "Cogitating",
        "Pondering",
        "Ruminating",
        "Simmering",
        "Percolating",
        "Musing",
        "Mulling",
        "Brewing",
        "Deciphering",
        "Synthesizing",
        "Reticulating",
        "Spelunking",
        "Marinating",
        "Noodling",
        "Concocting",
        "Deliberating",
        "Tinkering",
        "Crystallizing",
        "Scheming",
        "Whisking",
    ]

    private static let generating: [String] = [
        "Weaving",
        "Forging",
        "Sculpting",
        "Crafting",
        "Composing",
        "Streaming",
        "Spinning",
        "Polishing",
        "Sketching",
        "Manifesting",
        "Assembling",
        "Distilling",
    ]

    private static let prefilling: [String] = [
        "Ingesting",
        "Absorbing",
        "Scanning",
        "Indexing",
        "Warming KV",
        "Hydrating",
        "Digesting",
        "Attending",
    ]

    private static let tool: [String] = [
        "Executing",
        "Crunching",
        "Wrenching",
        "Inspecting",
        "Probing",
        "Grepping",
        "Compiling",
        "Bootstrapping",
        "Orchestrating",
    ]

    private static let loopCaught: [String] = [
        "Untangling!",
        "Unlooping!",
        "Rerouting!",
        "Escaping!",
        "Rewiring!",
        "Snapping!",
        "Rescuing!",
        "Detouring!",
    ]

    private static let planBlocked: [String] = [
        "Shielded!",
        "Guarding!",
        "Read-Only!",
        "Sandboxed!",
        "Blocked!",
        "Holding!",
    ]

    private static let sleeping: [String] = [
        "Dreaming",
        "Consolidating",
        "Replaying",
        "Distilling",
        "Stargazing",
        "Archiving",
        "Drifting",
        "Pruning",
    ]

    private static let needsAction: [String] = [
        "Action!",
        "Approve?",
        "Your turn!",
        "Confirm?",
        "Waiting!",
        "Review?",
    ]

    static func verbs(for state: String) -> [String] {
        switch state {
        case "thinking": return thinking
        case "generating": return generating
        case "prefilling": return prefilling
        case "tool": return tool
        case "loop_caught": return loopCaught
        case "plan_blocked": return planBlocked
        case "sleeping": return sleeping
        case "needs_action": return needsAction
        default: return []
        }
    }

    static func nextVerb(for state: String, avoiding previous: String) -> String {
        let bank = verbs(for: state)
        guard !bank.isEmpty else { return "" }
        if bank.count == 1 { return bank[0] }
        let candidates = bank.filter { $0 != previous }
        return candidates.randomElement() ?? bank[0]
    }
}

/// Lightweight glowing magic bubble & sparkle stream rendered via SwiftUI `Canvas` at 15 fps.
/// Zero CPU when `active == false` (`Color.clear`).
struct MagicBubbleStreamView: View {
    let color: Color
    let isOutgoing: Bool
    let active: Bool

    var body: some View {
        if !active {
            Color.clear
        } else {
            TimelineView(.periodic(from: .now, by: 1.0 / 15.0)) { timeline in
                let t = timeline.date.timeIntervalSinceReferenceDate
                Canvas { ctx, size in
                    let w = max(1, size.width)
                    let midY = size.height / 2.0
                    let count = isOutgoing ? 6 : 4
                    let speed = isOutgoing ? 0.85 : 1.15

                    for i in 0..<count {
                        let phaseOffset = Double(i) / Double(count)
                        let p = (t * speed + phaseOffset).truncatingRemainder(dividingBy: 1.0)
                        let x = CGFloat(p) * w
                        let amp = isOutgoing ? 4.8 : 3.6
                        let wave = sin(p * Double.pi * 2.0 + Double(i) * 1.9 + t * 1.4)
                        let y = midY + CGFloat(wave * amp)

                        // Smooth fade in & fade out envelope at stream edges
                        let fadeIn = min(1.0, p / 0.18)
                        let fadeOut = min(1.0, (1.0 - p) / 0.22)
                        let alpha = max(0.0, fadeIn * fadeOut)

                        let isSparkle = (i % 3 == 1)
                        let isHollow = (i % 3 == 2)
                        let baseRadius: CGFloat = isOutgoing
                            ? (i % 2 == 0 ? 2.8 : 1.9)
                            : (i % 2 == 0 ? 2.3 : 1.6)
                        let radius = baseRadius * CGFloat(0.72 + 0.35 * sin(p * Double.pi))

                        if isSparkle {
                            // 4-point glowing magic sparkle ✦
                            var star = Path()
                            let r = radius * 1.45
                            let inner = r * 0.32
                            star.move(to: CGPoint(x: x, y: y - r))
                            star.addLine(to: CGPoint(x: x + inner, y: y - inner))
                            star.addLine(to: CGPoint(x: x + r, y: y))
                            star.addLine(to: CGPoint(x: x + inner, y: y + inner))
                            star.addLine(to: CGPoint(x: x, y: y + r))
                            star.addLine(to: CGPoint(x: x - inner, y: y + inner))
                            star.addLine(to: CGPoint(x: x - r, y: y))
                            star.addLine(to: CGPoint(x: x - inner, y: y - inner))
                            star.closeSubpath()

                            let halo = CGRect(x: x - r * 1.3, y: y - r * 1.3, width: r * 2.6, height: r * 2.6)
                            ctx.fill(Path(ellipseIn: halo), with: .color(color.opacity(alpha * 0.26)))
                            ctx.fill(star, with: .color(Color.white.opacity(alpha * 0.92)))
                            ctx.fill(star, with: .color(color.opacity(alpha * 0.70)))
                        } else if isHollow {
                            // Floating translucent magic bubble ○
                            let halo = CGRect(x: x - radius * 1.9, y: y - radius * 1.9, width: radius * 3.8, height: radius * 3.8)
                            ctx.fill(Path(ellipseIn: halo), with: .color(color.opacity(alpha * 0.20)))
                            let ring = CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2)
                            ctx.stroke(Path(ellipseIn: ring), with: .color(color.opacity(alpha * 0.92)), lineWidth: 1.05)
                            let glint = CGRect(x: x - radius * 0.45, y: y - radius * 0.55, width: max(1.0, radius * 0.42), height: max(1.0, radius * 0.42))
                            ctx.fill(Path(ellipseIn: glint), with: .color(Color.white.opacity(alpha * 0.85)))
                        } else {
                            // Glowing energy orb •
                            let glow = CGRect(x: x - radius * 2.1, y: y - radius * 2.1, width: radius * 4.2, height: radius * 4.2)
                            ctx.fill(Path(ellipseIn: glow), with: .color(color.opacity(alpha * 0.28)))
                            let orb = CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2)
                            ctx.fill(Path(ellipseIn: orb), with: .color(color.opacity(alpha * 0.94)))
                            let core = CGRect(x: x - radius * 0.4, y: y - radius * 0.4, width: radius * 0.8, height: radius * 0.8)
                            ctx.fill(Path(ellipseIn: core), with: .color(Color.white.opacity(alpha * 0.78)))
                        }
                    }
                }
            }
        }
    }
}
