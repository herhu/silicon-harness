#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

find_rust_bin() {
  local candidates=(
    "${SILICON_HARNESS_BIN:-}"
    "$HOME/projects/harness-compact/target/release/silicon-harness"
    "$HOME/.silicon-harness/bin/silicon-harness"
  )
  for c in "${candidates[@]}"; do
    if [[ -n "$c" && -x "$c" ]]; then
      echo "$c"
      return 0
    fi
  done
  if command -v silicon-harness >/dev/null 2>&1; then
    command -v silicon-harness
    return 0
  fi
  return 1
}

BIN="$(find_rust_bin || true)"
if [[ -z "$BIN" ]]; then
  echo "silicon-harness Rust binary not found. Build harness-compact with: cargo build --release --bin silicon-harness" >&2
  exit 1
fi

BIONIC_MCP_DIR="$HOME/.lmstudio/apps/bionic/extensions/plugins/mcp/silicon-harness"
mkdir -p "$BIONIC_MCP_DIR"

cat > "$BIONIC_MCP_DIR/manifest.json" <<'JSON'
{
  "type": "plugin",
  "runner": "mcpBridge",
  "owner": "mcp",
  "name": "silicon-harness"
}
JSON

NOW_MS="$(node -e 'console.log(Date.now())' 2>/dev/null || echo "$(date +%s)000")"
cat > "$BIONIC_MCP_DIR/mcp-bridge-config.json" <<JSON
{
  "command": "$BIN",
  "args": ["--mcp"],
  "env": {
    "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  }
}
JSON

cat > "$BIONIC_MCP_DIR/install-state.json" <<JSON
{
  "by": "silicon-harness-installer",
  "at": $NOW_MS
}
JSON

# Install universal Agent Skill cleanly (never touch Bionic's .internal/skills folder)
SKILL_SRC="$REPO_ROOT/skills/silicon-harness-bionic/SKILL.md"
if [[ -f "$SKILL_SRC" ]]; then
  mkdir -p "$HOME/.agents/skills/silicon-harness"
  cp "$SKILL_SRC" "$HOME/.agents/skills/silicon-harness/SKILL.md"
  mkdir -p "$HOME/.silicon-harness/skills"
  cp "$SKILL_SRC" "$HOME/.silicon-harness/skills/silicon-harness.md"
fi

echo "Registered Bionic MCP server -> $BIONIC_MCP_DIR"
echo "  Binary: $BIN --mcp"
echo "  Skill:  $HOME/.agents/skills/silicon-harness/SKILL.md"
