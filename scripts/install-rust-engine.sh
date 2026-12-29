#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO_SLUG="herhu/silicon-harness"
DEST_DIR="$HOME/.silicon-harness/bin"
DEST_BIN="$DEST_DIR/silicon-harness"
FROM_SOURCE=0
REQUESTED_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --version)
      REQUESTED_VERSION="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: bash scripts/install-rust-engine.sh [--version vX.Y.Z] [--from-source]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$DEST_DIR"

if [[ "$FROM_SOURCE" -eq 1 ]]; then
  if [[ ! -f "$REPO_ROOT/rust/Cargo.toml" ]]; then
    echo "rust/Cargo.toml not found in $REPO_ROOT" >&2
    exit 1
  fi
  echo "Building silicon-harness from source in $REPO_ROOT/rust ..."
  (cd "$REPO_ROOT/rust" && cargo build --release --bin silicon-harness)
  TMP_BIN="$DEST_DIR/.tmp-silicon-harness-$$"
  cp "$REPO_ROOT/rust/target/release/silicon-harness" "$TMP_BIN"
  chmod 755 "$TMP_BIN"
  mv "$TMP_BIN" "$DEST_BIN"
  echo "Installed Rust engine -> $DEST_BIN"
  exit 0
fi

OS="$(uname -s)"
ARCH="$(uname -m)"
ASSET=""
case "$OS/$ARCH" in
  Darwin/arm64) ASSET="silicon-harness-macos-arm64.tar.gz" ;;
  Darwin/x86_64) ASSET="silicon-harness-macos-x86_64.tar.gz" ;;
  Linux/x86_64) ASSET="silicon-harness-linux-x86_64.tar.gz" ;;
  *)
    echo "No prebuilt Rust binary for $OS/$ARCH. Run with --from-source if Cargo is installed." >&2
    exit 1
    ;;
esac

if [[ -n "$REQUESTED_VERSION" ]]; then
  TAG="${REQUESTED_VERSION#v}"
  BASE_URL="https://github.com/$REPO_SLUG/releases/download/v$TAG"
else
  BASE_URL="https://github.com/$REPO_SLUG/releases/latest/download"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading $ASSET from $BASE_URL ..."
curl -fsSL "$BASE_URL/SHA256SUMS.txt" -o "$TMP_DIR/SHA256SUMS.txt"
curl -fsSL "$BASE_URL/$ASSET" -o "$TMP_DIR/$ASSET"

EXPECTED_SHA="$(awk -v f="$ASSET" '{ name=$2; sub(/^\*/, "", name); sub(/^.*\//, "", name); if (name == f) { print tolower($1); exit } }' "$TMP_DIR/SHA256SUMS.txt")"
if [[ -z "$EXPECTED_SHA" || ${#EXPECTED_SHA} -ne 64 ]]; then
  echo "SHA256SUMS.txt is missing a valid checksum for $ASSET" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$TMP_DIR/$ASSET" | awk '{ print tolower($1) }')"
else
  ACTUAL_SHA="$(shasum -a 256 "$TMP_DIR/$ASSET" | awk '{ print tolower($1) }')"
fi

if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
  echo "SHA-256 verification failed for $ASSET (expected $EXPECTED_SHA, got $ACTUAL_SHA)" >&2
  exit 1
fi

mkdir -p "$TMP_DIR/extract"
tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR/extract"
EXTRACTED_BIN="$(find "$TMP_DIR/extract" -type f -name silicon-harness | head -n 1)"
if [[ -z "$EXTRACTED_BIN" ]]; then
  echo "Archive $ASSET did not contain silicon-harness binary" >&2
  exit 1
fi

TMP_BIN="$DEST_DIR/.tmp-silicon-harness-$$"
cp "$EXTRACTED_BIN" "$TMP_BIN"
chmod 755 "$TMP_BIN"
mv "$TMP_BIN" "$DEST_BIN"
echo "Verified SHA-256 and installed Rust engine -> $DEST_BIN"
