import SwiftUI

struct RemoteTabView: View {
    @ObservedObject var remote: RemoteController

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            headerCard

            if let err = remote.errorMessage, !err.isEmpty {
                errorBanner(err)
            }

            if remote.blockedAttempts > 0 {
                blockedBanner
            }

            if !remote.isEnabled {
                offStateCard
            } else {
                controlsRow
                if remote.isPaired {
                    connectedCard
                } else {
                    pairingCard
                }
            }
        }
    }

    private var headerCard: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("Remote Control")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundColor(.white)
                    statusPill
                }
                Text(headerSubtitle)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundColor(.white.opacity(0.55))
                    .lineLimit(1)
            }
            Spacer()
            Toggle("", isOn: Binding(
                get: { remote.isEnabled },
                set: { remote.setEnabled($0) }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .controlSize(.mini)
            .tint(Color(red: 0.18, green: 0.91, blue: 0.71))
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.055))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.white.opacity(0.09), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var headerSubtitle: String {
        if !remote.isEnabled { return "Control this session from your phone" }
        if remote.isStarting { return "Starting \(remote.transport.label) server…" }
        if remote.isPaired { return "Phone connected · private session" }
        return "Scan with your phone to connect"
    }

    private var statusPill: some View {
        let label: String
        let color: Color
        if !remote.isEnabled {
            label = "Off"
            color = .white.opacity(0.5)
        } else if remote.isPaired {
            label = "Connected"
            color = Color(red: 0.18, green: 0.91, blue: 0.71)
        } else {
            label = "Pairing"
            color = Color(red: 0.22, green: 0.74, blue: 0.97)
        }
        return Text(label)
            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
            .foregroundColor(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.16))
            .clipShape(Capsule())
    }

    private var controlsRow: some View {
        HStack(spacing: 6) {
            segmentedPair(
                left: "Wi-Fi",
                right: "Anywhere",
                leftSelected: remote.transport == .lan,
                onLeft: { remote.setTransport(.lan) },
                onRight: { remote.setTransport(.cloudflare) }
            )
            segmentedPair(
                left: "Hybrid",
                right: "Direct",
                leftSelected: remote.mode == .hybrid,
                onLeft: { remote.setMode(.hybrid) },
                onRight: { remote.setMode(.direct) }
            )
            Button(action: { remote.setKeepAwake(!remote.keepAwake) }) {
                Text(remote.keepAwake ? "Awake ON" : "Awake")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(
                        remote.keepAwake
                            ? Color(red: 0.98, green: 0.78, blue: 0.22)
                            : .white.opacity(0.55)
                    )
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(
                        remote.keepAwake
                            ? Color(red: 0.98, green: 0.78, blue: 0.22).opacity(0.16)
                            : Color.white.opacity(0.06)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
        }
    }

    private func segmentedPair(
        left: String,
        right: String,
        leftSelected: Bool,
        onLeft: @escaping () -> Void,
        onRight: @escaping () -> Void
    ) -> some View {
        HStack(spacing: 2) {
            segButton(left, selected: leftSelected, action: onLeft)
            segButton(right, selected: !leftSelected, action: onRight)
        }
        .padding(2)
        .background(Color.white.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func segButton(_ title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 10, weight: .medium))
                .foregroundColor(selected ? .white : .white.opacity(0.55))
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(selected ? Color.white.opacity(0.16) : Color.clear)
                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private var offStateCard: some View {
        VStack(spacing: 6) {
            Text("Scan a single-use QR to mirror or drive your session from your phone.")
                .font(.system(size: 11))
                .foregroundColor(.white.opacity(0.62))
                .multilineTextAlignment(.center)
            Text("Wi-Fi LAN (local) · Anywhere (Cloudflare HTTPS) · Mac locked fallback")
                .font(.system(size: 9.5, design: .monospaced))
                .foregroundColor(.white.opacity(0.42))
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 14)
        .background(Color.white.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var pairingCard: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.white)
                    .frame(width: 96, height: 96)
                if let qr = RemoteController.generateQRImage(from: remote.pairingURL, scale: 5.0) {
                    Image(nsImage: qr)
                        .interpolation(.none)
                        .resizable()
                        .frame(width: 84, height: 84)
                } else {
                    ProgressView()
                        .controlSize(.small)
                }
            }

            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Text(remote.isStarting ? "Creating tunnel…" : "Scan with phone")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(.white)
                    if remote.remainingSeconds > 0 {
                        Text("\(remote.remainingSeconds)s")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundColor(Color(red: 0.22, green: 0.74, blue: 0.97))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(Color(red: 0.22, green: 0.74, blue: 0.97).opacity(0.16))
                            .clipShape(Capsule())
                    }
                }
                Text(remote.transport == .lan ? "Wi-Fi LAN · private link" : "Cloudflare HTTPS · private link")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundColor(.white.opacity(0.55))
                    .lineLimit(1)
                if !remote.baseURL.isEmpty {
                    Text(remote.baseURL)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundColor(.white.opacity(0.45))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                HStack(spacing: 6) {
                    Button("Copy Link") { remote.copyPairingURL() }
                        .buttonStyle(RemotePillButtonStyle(tint: .white.opacity(0.12), fg: .white))
                    Button("New QR") { remote.requestNewQR() }
                        .buttonStyle(RemotePillButtonStyle(tint: .white.opacity(0.08), fg: .white.opacity(0.85)))
                }
                .padding(.top, 2)
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(Color.white.opacity(0.045))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.white.opacity(0.08), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var connectedCard: some View {
        let emerald = Color(red: 0.18, green: 0.91, blue: 0.71)
        let sky = Color(red: 0.22, green: 0.74, blue: 0.97)
        let isDirect = remote.effectiveMode == "direct" || remote.screenLocked
        return VStack(spacing: 8) {
            HStack(spacing: 10) {
                Image(systemName: "iphone.radiowaves.left.and.right")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundColor(emerald)
                    .frame(width: 34, height: 34)
                    .background(emerald.opacity(0.16))
                    .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(remote.pairedDevice.isEmpty ? "Phone" : remote.pairedDevice) Connected")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(.white)
                    Text(isDirect ? "Direct Rust → (Remote) chat" : "Live LM Studio Mirror")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundColor(isDirect ? sky : emerald)
                }
                Spacer()
                Text(remote.transport == .lan ? "LAN" : "WAN")
                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                    .foregroundColor(.white.opacity(0.7))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.white.opacity(0.08))
                    .clipShape(Capsule())
            }
            .padding(10)
            .background(emerald.opacity(0.09))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(emerald.opacity(0.28), lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

            HStack(spacing: 8) {
                Button("New QR") { remote.requestNewQR() }
                    .buttonStyle(RemotePillButtonStyle(tint: .white.opacity(0.10), fg: .white, fillWidth: true))
                Button("Disconnect") { remote.shutdown() }
                    .buttonStyle(
                        RemotePillButtonStyle(
                            tint: Color(red: 0.96, green: 0.30, blue: 0.32).opacity(0.22),
                            fg: Color(red: 1.0, green: 0.72, blue: 0.74),
                            fillWidth: true
                        )
                    )
            }
        }
    }

    private var blockedBanner: some View {
        Text("Blocked \(remote.blockedAttempts) other device(s) while connected")
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundColor(Color(red: 1.0, green: 0.72, blue: 0.74))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(red: 0.96, green: 0.30, blue: 0.32).opacity(0.16))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func errorBanner(_ message: String) -> some View {
        Text(message)
            .font(.system(size: 10, design: .monospaced))
            .foregroundColor(Color(red: 1.0, green: 0.65, blue: 0.30))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(red: 1.0, green: 0.56, blue: 0.16).opacity(0.15))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

private struct RemotePillButtonStyle: ButtonStyle {
    let tint: Color
    let fg: Color
    var fillWidth: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundColor(fg)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .background(tint.opacity(configuration.isPressed ? 0.65 : 1.0))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}
