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

# Clean up any legacy migrated MCP plugin dir so Bionic never runs a duplicate server
LEGACY_BIONIC_MCP_DIR="$HOME/.lmstudio/apps/bionic/extensions/plugins/mcp/silicon-harness"
if [[ -d "$LEGACY_BIONIC_MCP_DIR" ]]; then
  rm -rf "$LEGACY_BIONIC_MCP_DIR"
  echo "Removed stale legacy folder: $LEGACY_BIONIC_MCP_DIR"
fi

# Install universal Agent Skill cleanly (never touch Bionic's .internal/skills folder)
SKILL_SRC="$REPO_ROOT/skills/silicon-harness-bionic/SKILL.md"
if [[ -f "$SKILL_SRC" ]]; then
  mkdir -p "$HOME/.agents/skills/silicon-harness"
  cp "$SKILL_SRC" "$HOME/.agents/skills/silicon-harness/SKILL.md"
  mkdir -p "$HOME/.silicon-harness/skills"
  cp "$SKILL_SRC" "$HOME/.silicon-harness/skills/silicon-harness.md"
  echo "Installed skill -> $HOME/.agents/skills/silicon-harness/SKILL.md"
fi

cat <<EOF

Connect Silicon Harness to LM Studio Bionic (zero duplicate tools):
  1. Open Bionic -> Settings -> MCP -> "+ Add custom MCP"
       Name:      silicon-harness
       Command:   $BIN
       Arguments: --mcp --memory-only

     (Or paste this into any Bionic chat to add it via mcp-management:)
       Install a local MCP server named "silicon-harness" using command $BIN with arg --mcp --arg --memory-only

  2. Optional: Open Bionic -> Settings -> Skills -> enable ~/.agents/skills
     (Then trigger anytime with @silicon-harness in Bionic's composer.)

Note: --memory-only exposes only the 3 shared SQLite FTS5 memory tools
      (sh_memory_recall, sh_memory_record, sh_memory_list) so Bionic uses its
      own built-in file/shell tools with zero overlap or duplicate launches.
      Omit --memory-only only for bare MCP clients that lack workspace tools.
EOF
