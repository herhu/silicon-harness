#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

find_rust_bin() {
  local candidates=(
    "${SILICON_HARNESS_BIN:-}"
    "$HOME/.silicon-harness/bin/silicon-harness"
    "$REPO_ROOT/rust/target/release/silicon-harness"
    "$HOME/projects/silicon-harness/rust/target/release/silicon-harness"
    "$HOME/projects/harness-compact/target/release/silicon-harness"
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
  echo "silicon-harness Rust binary not found — installing prebuilt binary (no Cargo needed)..."
  bash "$REPO_ROOT/scripts/install-rust-engine.sh"
  BIN="$(find_rust_bin || true)"
fi
if [[ -z "$BIN" ]]; then
  echo "Failed to install silicon-harness Rust binary. Run: bash scripts/install-rust-engine.sh --from-source" >&2
  exit 1
fi

# Clean up any legacy migrated MCP plugin dir so Bionic never runs a duplicate server
LEGACY_BIONIC_MCP_DIR="$HOME/.lmstudio/apps/bionic/extensions/plugins/mcp/silicon-harness"
if [[ -d "$LEGACY_BIONIC_MCP_DIR" ]]; then
  rm -rf "$LEGACY_BIONIC_MCP_DIR"
  echo "Removed stale legacy folder: $LEGACY_BIONIC_MCP_DIR"
fi

# Install all 5 skills into Bionic's native global skills dir (~/.lmstudio/skills/<name>/SKILL.md)
# plus ~/.agents/skills and ~/.silicon-harness/skills for cross-harness compatibility.
install_skill() {
  local src="$1"
  local name="$2"
  if [[ -f "$src" ]]; then
    mkdir -p "$HOME/.lmstudio/skills/$name"
    cp "$src" "$HOME/.lmstudio/skills/$name/SKILL.md"
    mkdir -p "$HOME/.agents/skills/$name"
    cp "$src" "$HOME/.agents/skills/$name/SKILL.md"
    mkdir -p "$HOME/.silicon-harness/skills"
    cp "$src" "$HOME/.silicon-harness/skills/$name.md"
    echo "Installed global skill -> $HOME/.lmstudio/skills/$name/SKILL.md"
  fi
}

install_skill "$REPO_ROOT/skills/silicon-harness-bionic/SKILL.md" "silicon-harness"
install_skill "$REPO_ROOT/skills/explore/SKILL.md" "explore"
install_skill "$REPO_ROOT/skills/plan/SKILL.md" "plan"
install_skill "$REPO_ROOT/skills/learn/SKILL.md" "learn"
install_skill "$REPO_ROOT/skills/sleep/SKILL.md" "sleep"

cat <<EOF

Connect Silicon Harness to LM Studio Bionic (zero duplicate tools):
  1. Open Bionic -> Settings -> MCP -> "+ Add custom MCP"
       Name:      silicon-harness
       Command:   $BIN
       Arguments: --mcp --memory-only

     (Or paste this into any Bionic chat to add it via mcp-management:)
       Install a local MCP server named "silicon-harness" using command $BIN with arg --mcp --arg --memory-only

  2. All 5 companion skills are installed globally in ~/.lmstudio/skills/
     (active across every Bionic project with zero extra Settings toggles — type @ to trigger):
       @silicon-harness  — shared cross-app memory guidance
       @explore          — 4-stage Latent Synthesis (+ fuse 1+2)
       @plan             — read-only plan saved live to Colo's Plans tab
       @learn            — save durable rules/dead-ends across Desktop & Bionic
       @sleep            — consolidate pending Bionic episodes (0 extra VRAM)

Note: --memory-only exposes only 5 zero-overlap companion tools
      (sh_memory_recall, sh_memory_record, sh_memory_list, sh_memory_sleep, sh_plan_save)
      so Bionic uses its own built-in file/shell tools with zero overlap or duplicate launches.
      Omit --memory-only only for bare MCP clients that lack workspace tools.
EOF
