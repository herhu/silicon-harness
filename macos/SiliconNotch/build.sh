#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$ROOT/build/SiliconNotch.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
BIN_PATH="$MACOS_DIR/SiliconNotch"

UNIVERSAL=0
for arg in "$@"; do
  case "$arg" in
    --universal) UNIVERSAL=1 ;;
    *) echo "Unknown flag: $arg" >&2; exit 1 ;;
  esac
done

VERSION="${NOTCH_VERSION:-}"
if [[ -z "$VERSION" && -f "$ROOT/../../package.json" ]]; then
  VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/../../package.json" | head -n 1)"
fi
VERSION="${VERSION:-4.1.0}"

SOURCES=(
  "$ROOT/Sources/SpinnerVerbs.swift"
  "$ROOT/Sources/PlansAndProjectsStore.swift"
  "$ROOT/Sources/HudModel.swift"
  "$ROOT/Sources/SiliconPetView.swift"
  "$ROOT/Sources/NotchViews.swift"
  "$ROOT/Sources/AppMain.swift"
)

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR"

compile_slice() {
  local arch="$1"
  local out="$2"
  swiftc -O -swift-version 5 -target "${arch}-apple-macosx14.0" \
    -framework SwiftUI -framework AppKit -framework ApplicationServices \
    "${SOURCES[@]}" \
    -o "$out"
}

if [[ "$UNIVERSAL" -eq 1 ]]; then
  TMP_BUILD="$(mktemp -d)"
  trap 'rm -rf "$TMP_BUILD"' EXIT
  compile_slice "arm64" "$TMP_BUILD/SiliconNotch-arm64"
  compile_slice "x86_64" "$TMP_BUILD/SiliconNotch-x86_64"
  lipo -create "$TMP_BUILD/SiliconNotch-arm64" "$TMP_BUILD/SiliconNotch-x86_64" -output "$BIN_PATH"
else
  HOST_ARCH="$(uname -m)"
  if [[ "$HOST_ARCH" != "arm64" && "$HOST_ARCH" != "x86_64" ]]; then
    HOST_ARCH="arm64"
  fi
  compile_slice "$HOST_ARCH" "$BIN_PATH"
fi

chmod +x "$BIN_PATH"

cat > "$APP_DIR/Contents/Info.plist" <<PLIST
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
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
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
echo "Built $APP_DIR (v${VERSION}$([[ "$UNIVERSAL" -eq 1 ]] && echo ", universal" || echo ", $(uname -m)"))"
