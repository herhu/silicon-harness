import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift generate_icon.swift <output_1024_png>\n", stderr)
    exit(1)
}
let outputPath = CommandLine.arguments[1]

let canvasSize = 1024
let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: canvasSize,
    pixelsHigh: canvasSize,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
)!

NSGraphicsContext.saveGraphicsState()
let nsCtx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = nsCtx
let ctx = nsCtx.cgContext
let colorSpace = CGColorSpaceCreateDeviceRGB()

// Standard macOS 824x824 continuous squircle centered in 1024x1024 tile
let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
let tilePath = CGPath(roundedRect: tileRect, cornerWidth: 185, cornerHeight: 185, transform: nil)

// Subtle outer drop shadow for native macOS depth
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 32, color: NSColor.black.withAlphaComponent(0.45).cgColor)
ctx.setFillColor(NSColor(red: 0.04, green: 0.05, blue: 0.09, alpha: 1.0).cgColor)
ctx.addPath(tilePath)
ctx.fillPath()
ctx.restoreGState()

// Clip interior of squircle
ctx.saveGState()
ctx.addPath(tilePath)
ctx.clip()

// Deep obsidian-navy vertical gradient (#0A0D15 -> #141B2D)
let bgColors = [
    NSColor(red: 0.078, green: 0.106, blue: 0.176, alpha: 1.0).cgColor,
    NSColor(red: 0.039, green: 0.051, blue: 0.082, alpha: 1.0).cgColor,
] as CFArray
if let bgGrad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
    ctx.drawLinearGradient(
        bgGrad,
        start: CGPoint(x: 512, y: 924),
        end: CGPoint(x: 512, y: 100),
        options: []
    )
}

// Soft radial electric sky-blue aura behind pet
let skyColors = [
    NSColor(red: 0.22, green: 0.714, blue: 1.0, alpha: 0.34).cgColor,
    NSColor(red: 0.22, green: 0.714, blue: 1.0, alpha: 0.0).cgColor,
] as CFArray
if let skyGrad = CGGradient(colorsSpace: colorSpace, colors: skyColors, locations: [0.0, 1.0]) {
    ctx.drawRadialGradient(
        skyGrad,
        startCenter: CGPoint(x: 512, y: 500),
        startRadius: 20,
        endCenter: CGPoint(x: 512, y: 500),
        endRadius: 340,
        options: []
    )
}

// Soft radial violet aura offset slightly upper-right
let violetColors = [
    NSColor(red: 0.608, green: 0.42, blue: 1.0, alpha: 0.20).cgColor,
    NSColor(red: 0.608, green: 0.42, blue: 1.0, alpha: 0.0).cgColor,
] as CFArray
if let violetGrad = CGGradient(colorsSpace: colorSpace, colors: violetColors, locations: [0.0, 1.0]) {
    ctx.drawRadialGradient(
        violetGrad,
        startCenter: CGPoint(x: 610, y: 630),
        startRadius: 10,
        endCenter: CGPoint(x: 610, y: 630),
        endRadius: 290,
        options: []
    )
}

// Subtle top Dynamic Island notch pill anchored to top edge of squircle
let notchRect = CGRect(x: 362, y: 848, width: 300, height: 84)
let notchPath = CGPath(roundedRect: notchRect, cornerWidth: 34, cornerHeight: 34, transform: nil)
ctx.setFillColor(NSColor(red: 0.015, green: 0.018, blue: 0.025, alpha: 0.92).cgColor)
ctx.addPath(notchPath)
ctx.fillPath()
ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.10).cgColor)
ctx.setLineWidth(2.5)
ctx.addPath(notchPath)
ctx.strokePath()

// Two tiny glowing status dots inside the notch pill
ctx.setFillColor(NSColor(red: 0.29, green: 0.78, blue: 1.0, alpha: 0.95).cgColor)
ctx.fillEllipse(in: CGRect(x: 392, y: 874, width: 16, height: 16))
ctx.setFillColor(NSColor(red: 0.24, green: 0.92, blue: 0.72, alpha: 0.95).cgColor)
ctx.fillEllipse(in: CGRect(x: 616, y: 874, width: 16, height: 16))

// Crisp non-antialiased 16x16 CRT Silicon Pet (exact match to SiliconPetView.swift)
ctx.saveGState()
ctx.setShouldAntialias(false)

let gridOriginX: CGFloat = 232
let gridOriginY: CGFloat = 196
let cell: CGFloat = 35 // 16 * 35 = 560x560

func px(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ color: NSColor) {
    // Flip Y since CoreGraphics origin is bottom-left while sprite grid is top-down
    let drawY = gridOriginY + CGFloat(16 - y - h) * cell
    let rect = CGRect(
        x: gridOriginX + CGFloat(x) * cell,
        y: drawY,
        width: CGFloat(w) * cell,
        height: CGFloat(h) * cell
    )
    ctx.setFillColor(color.cgColor)
    ctx.fill(rect)
}

let bodyDark = NSColor(red: 0.14, green: 0.16, blue: 0.22, alpha: 1.0)
let bodyMid = NSColor(red: 0.25, green: 0.28, blue: 0.36, alpha: 1.0)
let bodyLight = NSColor(red: 0.42, green: 0.46, blue: 0.56, alpha: 1.0)
let visorBg = NSColor(red: 0.04, green: 0.05, blue: 0.08, alpha: 1.0)
let accent = NSColor(red: 0.29, green: 0.784, blue: 1.0, alpha: 1.0) // #4AC8FF
let sparkle = NSColor.white.withAlphaComponent(0.92)

// Subtle antenna halo
ctx.setShouldAntialias(true)
let antGlow = [
    accent.withAlphaComponent(0.55).cgColor,
    accent.withAlphaComponent(0.0).cgColor,
] as CFArray
if let ag = CGGradient(colorsSpace: colorSpace, colors: antGlow, locations: [0.0, 1.0]) {
    let tipCenter = CGPoint(x: gridOriginX + 8.5 * cell, y: gridOriginY + 15.5 * cell)
    ctx.drawRadialGradient(ag, startCenter: tipCenter, startRadius: 4, endCenter: tipCenter, endRadius: 85, options: [])
}
ctx.setShouldAntialias(false)

// Antenna
px(7, 1, 2, 1, bodyLight)
px(8, 0, 1, 1, accent)
px(7, 2, 1, 2, bodyMid)

// CRT Head shell
px(3, 4, 10, 7, bodyDark)
px(4, 3, 8, 1, bodyLight)
px(2, 5, 1, 5, bodyMid)
px(13, 5, 1, 5, bodyMid)
px(4, 11, 8, 1, bodyDark)

// Visor bezel + CRT screen
px(4, 5, 8, 5, visorBg)

// Glowing eyes + crisp pixel highlights
px(5, 6, 2, 2, accent)
px(9, 6, 2, 2, accent)
px(5, 6, 1, 1, sparkle)
px(9, 6, 1, 1, sparkle)

// Torso + chest LED
px(5, 12, 6, 2, bodyMid)
px(7, 12, 2, 1, accent.withAlphaComponent(0.92))

// Arms
px(3, 12, 2, 2, bodyDark)
px(11, 12, 2, 2, bodyDark)

// Feet
px(5, 14, 2, 2, bodyDark)
px(9, 14, 2, 2, bodyDark)

// Subtle floating pixel sparkles flanking the pet
px(1, 3, 1, 1, accent.withAlphaComponent(0.75))
px(14, 4, 1, 1, NSColor(red: 0.65, green: 0.48, blue: 1.0, alpha: 0.85))
px(14, 2, 1, 1, accent.withAlphaComponent(0.55))

ctx.restoreGState()
ctx.restoreGState()

// Subtle glass border stroke around squircle
ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.16).cgColor)
ctx.setLineWidth(4.0)
ctx.addPath(tilePath)
ctx.strokePath()

NSGraphicsContext.restoreGraphicsState()

guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
}
let outURL = URL(fileURLWithPath: outputPath)
try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
try pngData.write(to: outURL)
print("Generated icon -> \(outputPath)")
