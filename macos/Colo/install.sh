#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Colo is macOS-only (macOS 14+)." >&2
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

TMP_STAGE="$(mktemp -d)"
cleanup() {
  if [[ -n "$TMP_STAGE" && -d "$TMP_STAGE" ]]; then
    rm -rf "$TMP_STAGE"
  fi
}
trap cleanup EXIT

if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/Sources/AppMain.swift" && -f "$SCRIPT_DIR/build.sh" ]]; then
  SRC_DIR="$SCRIPT_DIR"
else
  echo "Cloning Colo sources..."
  git clone --depth 1 https://github.com/herhu/silicon-harness.git "$TMP_STAGE/repo"
  SRC_DIR="$TMP_STAGE/repo/macos/Colo"
fi

# Build into a temp staging dir so no duplicate .app is left inside the repo
STAGED_APP="$TMP_STAGE/Colo.app"
bash "$SRC_DIR/build.sh" --out "$STAGED_APP"

DEST_APP="$DEST_DIR/Colo.app"
mkdir -p "$DEST_DIR"

# Stop, unregister & remove any old SiliconNotch or repo build duplicates from Spotlight/LaunchServices
LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
pkill -x SiliconNotch 2>/dev/null || true
pkill -x Colo 2>/dev/null || true
sleep 0.5

OLD_BUNDLES=(
  "$HOME/Applications/SiliconNotch.app"
  "/Applications/SiliconNotch.app"
  "$SRC_DIR/build/SiliconNotch.app"
  "$SRC_DIR/../SiliconNotch/build/SiliconNotch.app"
  "$SRC_DIR/build/Colo.app"
)
for old in "${OLD_BUNDLES[@]}"; do
  if [[ -d "$old" ]]; then
    "$LSREG" -u "$old" 2>/dev/null || true
    rm -rf "$old"
  fi
done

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

rm -rf "$DEST_APP"
cp -R "$STAGED_APP" "$DEST_APP"
SIGN_ID="$(pick_codesign_identity)"
if ! codesign --force --deep --sign "$SIGN_ID" "$DEST_APP" 2>/dev/null; then
  SIGN_ID="-"
  codesign --force --deep --sign - "$DEST_APP"
fi
touch "$DEST_APP"
"$LSREG" -f "$DEST_APP" 2>/dev/null || true

# Install bundled Bionic global skills into ~/.lmstudio/skills/<name>/SKILL.md
if [[ -d "$DEST_APP/Contents/Resources/skills" ]]; then
  for skill_dir in "$DEST_APP/Contents/Resources/skills"/*; do
    if [[ -f "$skill_dir/SKILL.md" ]]; then
      skill_name="$(basename "$skill_dir")"
      mkdir -p "$HOME/.lmstudio/skills/$skill_name"
      cp "$skill_dir/SKILL.md" "$HOME/.lmstudio/skills/$skill_name/SKILL.md"
    fi
  done
  echo "Installed bundled Bionic skills -> $HOME/.lmstudio/skills/"
fi

echo "Installed Colo.app -> $DEST_APP (sign=$([[ "$SIGN_ID" == "-" ]] && echo "ad-hoc" || echo "${SIGN_ID:0:8}"))"

if [[ "$LAUNCH" -eq 1 ]]; then
  open -g -a "$DEST_APP" --args --follow-lms
  echo "Launched Colo (Follow LM Studio & Bionic enabled)"
fi
