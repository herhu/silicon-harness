#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$ROOT/build/SiliconNotch.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR"

swiftc -O -swift-version 5 -target arm64-apple-macosx14.0 \
  -framework SwiftUI -framework AppKit -framework ApplicationServices \
  "$ROOT/Sources/SpinnerVerbs.swift" \
  "$ROOT/Sources/PlansAndProjectsStore.swift" \
  "$ROOT/Sources/HudModel.swift" \
  "$ROOT/Sources/SiliconPetView.swift" \
  "$ROOT/Sources/NotchViews.swift" \
  "$ROOT/Sources/AppMain.swift" \
  -o "$MACOS_DIR/SiliconNotch"

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>SiliconNotch</string>
  <key>CFBundleIdentifier</key>
  <string>ai.siliconharness.notch</string>
  <key>CFBundleName</key>
  <string>SiliconNotch</string>
  <key>CFBundleDisplayName</key>
  <string>Silicon Notch</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$APP_DIR"
echo "Built $APP_DIR"
