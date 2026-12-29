#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$ROOT/build/Colo.app"
UNIVERSAL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --universal) UNIVERSAL=1; shift ;;
    --out) APP_DIR="$2"; shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

MACOS_DIR="$APP_DIR/Contents/MacOS"
RES_DIR="$APP_DIR/Contents/Resources"
BIN_PATH="$MACOS_DIR/Colo"

VERSION="${NOTCH_VERSION:-}"
if [[ -z "$VERSION" && -f "$ROOT/../../package.json" ]]; then
  VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/../../package.json" | head -n 1)"
fi
VERSION="${VERSION:-4.4.0}"

SOURCES=(
  "$ROOT/Sources/SpinnerVerbs.swift"
  "$ROOT/Sources/PlansAndProjectsStore.swift"
  "$ROOT/Sources/RemoteController.swift"
  "$ROOT/Sources/HudModel.swift"
  "$ROOT/Sources/SiliconPetView.swift"
  "$ROOT/Sources/RemoteTabView.swift"
  "$ROOT/Sources/NotchViews.swift"
  "$ROOT/Sources/AppMain.swift"
)

TMP_BUILD="$(mktemp -d)"
trap 'rm -rf "$TMP_BUILD"' EXIT

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RES_DIR"

compile_slice() {
  local arch="$1"
  local out="$2"
  swiftc -O -swift-version 5 -target "${arch}-apple-macosx14.0" \
    -framework SwiftUI -framework AppKit -framework ApplicationServices -framework CoreImage \
    "${SOURCES[@]}" \
    -o "$out"
}

if [[ "$UNIVERSAL" -eq 1 ]]; then
  compile_slice "arm64" "$TMP_BUILD/Colo-arm64"
  compile_slice "x86_64" "$TMP_BUILD/Colo-x86_64"
  lipo -create "$TMP_BUILD/Colo-arm64" "$TMP_BUILD/Colo-x86_64" -output "$BIN_PATH"
else
  HOST_ARCH="$(uname -m)"
  if [[ "$HOST_ARCH" != "arm64" && "$HOST_ARCH" != "x86_64" ]]; then
    HOST_ARCH="arm64"
  fi
  compile_slice "$HOST_ARCH" "$BIN_PATH"
fi

chmod +x "$BIN_PATH"

# Generate native macOS AppIcon.icns with zero external dependencies
if [[ -f "$ROOT/generate_icon.swift" ]] && command -v iconutil >/dev/null 2>&1 && command -v sips >/dev/null 2>&1; then
  ICON_PNG="$TMP_BUILD/icon_1024.png"
  ICONSET="$TMP_BUILD/AppIcon.iconset"
  mkdir -p "$ICONSET"
  swift "$ROOT/generate_icon.swift" "$ICON_PNG" >/dev/null
  sips -z 16 16     "$ICON_PNG" --out "$ICONSET/icon_16x16.png"      >/dev/null
  sips -z 32 32     "$ICON_PNG" --out "$ICONSET/icon_16x16@2x.png"   >/dev/null
  sips -z 32 32     "$ICON_PNG" --out "$ICONSET/icon_32x32.png"      >/dev/null
  sips -z 64 64     "$ICON_PNG" --out "$ICONSET/icon_32x32@2x.png"   >/dev/null
  sips -z 128 128   "$ICON_PNG" --out "$ICONSET/icon_128x128.png"    >/dev/null
  sips -z 256 256   "$ICON_PNG" --out "$ICONSET/icon_128x128@2x.png" >/dev/null
  sips -z 256 256   "$ICON_PNG" --out "$ICONSET/icon_256x256.png"    >/dev/null
  sips -z 512 512   "$ICON_PNG" --out "$ICONSET/icon_256x256@2x.png" >/dev/null
  sips -z 512 512   "$ICON_PNG" --out "$ICONSET/icon_512x512.png"    >/dev/null
  cp "$ICON_PNG" "$ICONSET/icon_512x512@2x.png"
  iconutil -c icns "$ICONSET" -o "$RES_DIR/AppIcon.icns"
fi

# Bundle all 5 Bionic companion skills inside Colo.app/Contents/Resources/skills/
# so Colo-macOS.zip, /colo install, and install.sh all install them on clean Macs.
SKILLS_ROOT="$ROOT/../../skills"
bundle_skill() {
  local src="$1"
  local name="$2"
  if [[ -f "$src" ]]; then
    mkdir -p "$RES_DIR/skills/$name"
    cp "$src" "$RES_DIR/skills/$name/SKILL.md"
  fi
}
if [[ -d "$SKILLS_ROOT" ]]; then
  bundle_skill "$SKILLS_ROOT/silicon-harness-bionic/SKILL.md" "silicon-harness"
  bundle_skill "$SKILLS_ROOT/explore/SKILL.md" "explore"
  bundle_skill "$SKILLS_ROOT/plan/SKILL.md" "plan"
  bundle_skill "$SKILLS_ROOT/learn/SKILL.md" "learn"
  bundle_skill "$SKILLS_ROOT/sleep/SKILL.md" "sleep"
fi

cat > "$APP_DIR/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>Colo</string>
  <key>CFBundleIdentifier</key>
  <string>ai.siliconharness.colo</string>
  <key>CFBundleName</key>
  <string>Colo</string>
  <key>CFBundleDisplayName</key>
  <string>Colo</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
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

pick_codesign_identity() {
  if [[ -n "${COLO_CODESIGN_ID:-}" ]]; then
    echo "$COLO_CODESIGN_ID"
    return 0
  fi
  if [[ -z "${CI:-}" ]] && command -v security >/dev/null 2>&1; then
    local id_line hash
    id_line="$(security find-identity -v -p codesigning 2>/dev/null | grep -E 'Developer ID Application|Apple Development' | head -n 1 || true)"
    hash="$(echo "$id_line" | awk '{print $2}')"
    if [[ -n "$hash" && ${#hash} -eq 40 ]]; then
      echo "$hash"
      return 0
    fi
  fi
  echo "-"
}

SIGN_ID="$(pick_codesign_identity)"
if ! codesign --force --deep --sign "$SIGN_ID" "$APP_DIR" 2>/dev/null; then
  SIGN_ID="-"
  codesign --force --deep --sign - "$APP_DIR"
fi
echo "Built $APP_DIR (v${VERSION}$([[ "$UNIVERSAL" -eq 1 ]] && echo ", universal" || echo ", $(uname -m)"), sign=$([[ "$SIGN_ID" == "-" ]] && echo "ad-hoc" || echo "${SIGN_ID:0:8}"))"
