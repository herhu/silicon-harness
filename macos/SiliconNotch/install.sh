#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Silicon Notch is macOS-only (macOS 14+)." >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Xcode Command Line Tools (swiftc) are required." >&2
  echo "Run: xcode-select --install" >&2
  exit 1
fi

DEST_DIR="$HOME/Applications"
LAUNCH=1
for arg in "$@"; do
  case "$arg" in
    --system) DEST_DIR="/Applications" ;;
    --no-launch) LAUNCH=0 ;;
    *) echo "Unknown flag: $arg" >&2; exit 1 ;;
  esac
done

SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
fi

TMP_CLONE=""
cleanup() {
  if [[ -n "$TMP_CLONE" && -d "$TMP_CLONE" ]]; then
    rm -rf "$TMP_CLONE"
  fi
}
trap cleanup EXIT

if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/Sources/AppMain.swift" && -f "$SCRIPT_DIR/build.sh" ]]; then
  SRC_DIR="$SCRIPT_DIR"
else
  TMP_CLONE="$(mktemp -d)"
  echo "Cloning SiliconNotch sources..."
  git clone --depth 1 https://github.com/herhu/silicon-harness.git "$TMP_CLONE/repo"
  SRC_DIR="$TMP_CLONE/repo/macos/SiliconNotch"
fi

bash "$SRC_DIR/build.sh"

BUILT_APP="$SRC_DIR/build/SiliconNotch.app"
DEST_APP="$DEST_DIR/SiliconNotch.app"
mkdir -p "$DEST_DIR"

# Stop any running instance so we don't keep an old build alive
pkill -x SiliconNotch 2>/dev/null || true
sleep 0.5

rm -rf "$DEST_APP"
cp -R "$BUILT_APP" "$DEST_APP"
codesign --force --deep --sign - "$DEST_APP"

echo "Installed SiliconNotch.app -> $DEST_APP"

if [[ "$LAUNCH" -eq 1 ]]; then
  open -g -a "$DEST_APP" --args --follow-lms
  echo "Launched SiliconNotch (Follow LM Studio enabled)"
fi
