import SwiftUI

/// Retro 16×16 pixel-art CRT Silicon Pet rendered via SwiftUI `Canvas` at 4 fps (~0% CPU).
/// Reacts live to Silicon Harness states: idle, prefilling, thinking, generating, tool,
/// loop_caught, plan_blocked, and sleeping.
struct SiliconPetView: View {
    let state: String
    var size: CGFloat = 24

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { timeline in
            let tick = Int(timeline.date.timeIntervalSinceReferenceDate * 4.0)
            Canvas { ctx, canvasSize in
                let px = canvasSize.width / 16.0
                let py = canvasSize.height / 16.0

                func rect(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ color: Color) {
                    let r = CGRect(
                        x: CGFloat(x) * px,
                        y: CGFloat(y) * py,
                        width: CGFloat(w) * px,
                        height: CGFloat(h) * py
                    )
                    ctx.fill(Path(r), with: .color(color))
                }

                let bodyDark = Color(red: 0.14, green: 0.15, blue: 0.19)
                let bodyMid = Color(red: 0.23, green: 0.25, blue: 0.30)
                let bodyLight = Color(red: 0.36, green: 0.39, blue: 0.46)
                let visorBg = Color(red: 0.05, green: 0.06, blue: 0.08)

                let accent: Color = {
                    switch state {
                    case "prefilling": return Color(red: 0.25, green: 0.78, blue: 1.0)
                    case "thinking": return Color(red: 0.72, green: 0.50, blue: 1.0)
                    case "generating": return Color(red: 0.24, green: 0.92, blue: 0.72)
                    case "tool": return Color(red: 1.0, green: 0.72, blue: 0.22)
                    case "loop_caught": return Color(red: 1.0, green: 0.52, blue: 0.14)
                    case "plan_blocked": return Color(red: 1.0, green: 0.28, blue: 0.32)
                    case "sleeping": return Color(red: 0.64, green: 0.54, blue: 1.0)
                    case "needs_action": return Color(red: 0.90, green: 0.34, blue: 0.98)
                    default: return Color(red: 0.45, green: 0.82, blue: 1.0)
                    }
                }()

                let bob = (state == "generating" || state == "tool" || state == "needs_action") ? (tick % 2 == 0 ? 0 : 1) : 0
                let antShift = (tick % 6 == 0) ? 1 : 0

                // Curved retro antenna
                rect(7, 1 + (bob == 1 ? 0 : 0), 2, 1, bodyLight)
                rect(8 + (antShift == 1 && state != "sleeping" ? 1 : 0), 0, 1, 1, accent)
                rect(7, 2, 1, 2, bodyMid)

                // CRT Head shell
                rect(3, 4, 10, 7, bodyDark)
                rect(4, 3, 8, 1, bodyLight)
                rect(2, 5, 1, 5, bodyMid)
                rect(13, 5, 1, 5, bodyMid)
                rect(4, 11, 8, 1, bodyDark)

                // Inner CRT bezel + screen
                rect(4, 5, 8, 5, visorBg)

                // State-reactive CRT visor face
                switch state {
                case "prefilling":
                    let scanX = 4 + (tick % 7)
                    rect(scanX, 5, 2, 5, accent.opacity(0.45))
                    rect(scanX, 7, 1, 1, accent)
                    rect(5, 7, 1, 1, accent.opacity(0.25))
                    rect(10, 7, 1, 1, accent.opacity(0.25))

                case "thinking":
                    let phase = tick % 3
                    rect(5, 7, 1, 1, phase == 0 ? accent : accent.opacity(0.3))
                    rect(7, 7, 2, 1, phase == 1 ? accent : accent.opacity(0.3))
                    rect(10, 7, 1, 1, phase == 2 ? accent : accent.opacity(0.3))

                case "generating":
                    rect(5, 6, 2, 2, accent)
                    rect(9, 6, 2, 2, accent)
                    rect(6, 9, 4, 1, accent.opacity(0.75))
                    if tick % 2 == 0 {
                        rect(1, 3, 1, 1, accent)
                        rect(14, 4, 1, 1, accent)
                    } else {
                        rect(1, 6, 1, 1, accent.opacity(0.7))
                        rect(14, 2, 1, 1, accent)
                    }

                case "tool":
                    // Amber terminal chevron >_
                    rect(5, 6, 1, 1, accent)
                    rect(6, 7, 1, 1, accent)
                    rect(5, 8, 1, 1, accent)
                    if tick % 2 == 0 {
                        rect(8, 8, 3, 1, accent)
                    }

                case "loop_caught":
                    // Flashing orange lightning bolt
                    let bright = tick % 2 == 0 ? accent : Color.white
                    rect(8, 5, 2, 1, bright)
                    rect(7, 6, 2, 1, bright)
                    rect(6, 7, 4, 1, bright)
                    rect(7, 8, 2, 1, bright)
                    rect(6, 9, 2, 1, bright)

                case "plan_blocked":
                    // Red shield lock
                    rect(6, 6, 4, 3, accent)
                    rect(7, 5, 2, 1, accent)
                    rect(7, 7, 2, 1, visorBg)

                case "sleeping":
                    // Closed cozy eyes + floating dream z / sparkle
                    rect(5, 7, 2, 1, accent.opacity(0.9))
                    rect(9, 7, 2, 1, accent.opacity(0.9))
                    let zStep = tick % 4
                    rect(13, 3 - min(zStep, 2), 2, 1, accent.opacity(0.85))
                    rect(14, 2 - min(zStep, 2), 1, 1, accent.opacity(0.55))
                    if zStep >= 2 {
                        rect(1, 2, 1, 1, Color.white.opacity(0.7))
                    }

                case "needs_action":
                    // Pulsing bright exclamation mark ! + alternating side alert pixels
                    let bright = tick % 2 == 0 ? Color.white : accent
                    rect(7, 5, 2, 3, bright)
                    rect(7, 9, 2, 1, bright)
                    if tick % 2 == 0 {
                        rect(1, 3, 1, 1, accent)
                        rect(14, 3, 1, 1, accent)
                    } else {
                        rect(1, 5, 1, 1, accent.opacity(0.65))
                        rect(14, 5, 1, 1, accent.opacity(0.65))
                    }

                default:
                    // Idle calm blink every ~4s
                    let blinking = (tick % 16 == 0)
                    if blinking {
                        rect(5, 7, 2, 1, accent.opacity(0.85))
                        rect(9, 7, 2, 1, accent.opacity(0.85))
                    } else {
                        rect(5, 6, 2, 2, accent)
                        rect(9, 6, 2, 2, accent)
                        rect(5, 6, 1, 1, Color.white.opacity(0.85))
                        rect(9, 6, 1, 1, Color.white.opacity(0.85))
                    }
                }

                // Torso + chest core dot
                rect(5, 12, 6, 2, bodyMid)
                rect(7, 12, 2, 1, accent.opacity(0.85))
                // Arms
                rect(3, 12 + (bob == 1 ? 1 : 0), 2, 2, bodyDark)
                rect(11, 12 + (bob == 1 ? 0 : 1), 2, 2, bodyDark)
                // Feet
                rect(5, 14, 2, 2, bodyDark)
                rect(9, 14, 2, 2, bodyDark)
            }
            .frame(width: size, height: size)
        }
    }
}
