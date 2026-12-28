# Silicon Harness `v4.3.1` (`hernanhumana/silicon-harness`)

**Fast, KV-cache-friendly agent harness for LM Studio Desktop & LM Studio Bionic**, powered by a persistent Pure Rust Tokio daemon ([`herhu/harness-compact`](https://github.com/herhu/harness-compact)) and the native macOS **Colo** Dynamic Island HUD.

> Built for **accuracy, low latency, and zero friction** — 1 runtime dependency (`@lmstudio/sdk`), zero external Swift packages, zero telemetry, zero cloud calls.

```mermaid
flowchart LR
    LMS["LM Studio Desktop"] -->|"predictionLoopHandler"| Plugin["silicon-harness plugin\n(/plan /project /explore /sleep /colo)"]
    Bionic["LM Studio Bionic"] -->|"stdio MCP (--mcp)"| Rust["Rust Engine\nharness-compact"]
    Plugin -->|"warm NDJSON (--daemon)"| Rust
    Rust --> State[("Shared Local State\n~/.silicon-harness/\nmemory.sqlite · live-hud*.json · plans/")]
    State --> Colo["Colo.app\n(macOS 14+ Dynamic Island)"]
    LMS -. "conversations + server-logs" .-> Colo
    Bionic -. "ng-sessions.sqlite + server-logs" .-> Colo
```

---

## Measured Local Benchmarks (`qwen/qwen4-35b-a3b` Q4_K_M · Apple Silicon Metal)

Head-to-head comparison of an **unharnessed local loop** vs **Silicon Harness** on LM Studio (`127.0.0.1:1234`):

| Benchmark | Baseline (Unharnessed Local Loop) | Silicon Harness | Measured Delta | Winner |
| :--- | ---: | ---: | :--- | :---: |
| **L1: Routine coding turn** (`parsePort`) | `63` tok · `326` think tok · `35.1s` (PASS) | **`63` tok** · **`325` think tok** · **`26.4s`** (PASS, 0 false trips) | **0 overhead · parity** *(warm KV TTFT `0.38s` vs `3.5s`)* | **Parity (PASS)** |
| **L2: 15-round bloated context** (3 giant logs) | `28,100` tok · TTFT `213.0s` · Total `226.5s` | **`2,332` tok** · TTFT **`13.9s`** · Total **`37.3s`** | **91.7% fewer tokens · 15.3× faster TTFT · 6.1× faster total** (exact line 84 fix preserved) | **Silicon Harness** |
| **L3: Loop-prone constraint trap** | `90.7s` · `1,724` think tok | **`20.7s`** · **`352` think tok** | **4.4× faster · 79.6% fewer thinking tokens** (broke & recovered accurately) | **Silicon Harness** |
| **B1: Compaction engine** (155 KB → 6.3 KB) | `155,334` chars (`38,977` est. tok) | **`6,326` chars** (`1,726` est. tok) | **95.6% smaller** (warm Rust `op:compact` `p50 20.6 ms` / `p95 22.1 ms`) | **Silicon Harness** |
| **B2: Thinking-loop watchdog** (10k-tok loop) | `10,000` tok | **Tripped at `90` tok** (`phrase_repetition`) | **99.1% tokens saved** (`0.88 ms` CPU overhead) | **Silicon Harness** |
| **B3: Hippocampal Sleep Memory** (8 episodes) | `10,660` chars | **`451` chars** (`8/8` recall) | **23.6× compression** (warm SQLite FTS5 `p50 1.4 ms` / `p95 3.7 ms`) | **Silicon Harness** |

### Bionic Companion MCP Benchmark (`silicon-harness --mcp --memory-only`)

| Metric | Measured Result | Notes |
| :--- | :--- | :--- |
| **Cold boot & discovery** | **`13.35 ms`** `initialize` · **`0.19 ms`** `tools/list` | Measured over stdio JSON-RPC 2.0 |
| **Schema overhead (`--memory-only`)** | **`5` zero-overlap tools** | `sh_memory_recall`, `sh_memory_record`, `sh_memory_list`, `sh_memory_sleep`, `sh_plan_save` — zero overlap with Bionic's built-in file/shell tools |
| **Shared SQLite FTS5 recall (25 calls)** | **`0.83 ms` p50 · `0.96 ms` p95 · `6/6` (100%)** | Shared `~/.silicon-harness/memory.sqlite` (WAL + `busy_timeout = 3000 ms`) |
| **Dual-app HUD isolation** | **`live-hud-bionic.json` only** | `live-hud.json` untouched — zero contention when LM Studio & Bionic are both open |

*Measured against an unharnessed local LM Studio API loop on `qwen/qwen4-35b-a3b` (not Bionic's closed-source UI). Pairing Bionic with `silicon-harness --mcp --memory-only` adds `0.83 ms` shared SQLite FTS5 memory and the `Colo` HUD without duplicating Bionic's built-in tools. Compaction latency reflects a 52 KB capped transcript (`p50 20.6 ms`). Warm KV prefix reuse depends on LM Studio / `llama.cpp` slot retention.*

---

## Quick Start (LM Studio Desktop)

### 1. Install the Plugin
Search **`hernanhumana/silicon-harness`** in LM Studio Plugins (or run `lms get hernanhumana/silicon-harness`), enable it, and start chatting.

Without the optional Rust binary, compaction, `/plan`, `/project`, `/learn`, `/explore`, `/rescue`, loop-breaking, and `sh_read` work via the built-in TypeScript fallback.

### 2. Build the Optional Rust Turbo Engine (Recommended)
Gives you parallel Tokio tool execution, auto-backgrounding past 20s, FuzzyCascade editing, SQLite FTS5 Sleep Memory, and the `--mcp` server for LM Studio Bionic:

```bash
git clone https://github.com/herhu/harness-compact ~/projects/harness-compact
cd ~/projects/harness-compact && cargo build --release --bin silicon-harness
```

Auto-discovered immediately (or override with `SILICON_HARNESS_BIN=/path/to/silicon-harness`).

### 3. Install Colo on macOS 14+ (Optional)
Inside any LM Studio chat, run:

```text
/colo install
```

Or from Terminal (zero `sudo`, compiles & ad-hoc signs locally in ~4s with zero Gatekeeper quarantine popup):

```bash
bash macos/Colo/install.sh
```

*(Pass `--system` to install to `/Applications/Colo.app` instead of `~/Applications/Colo.app`. Upgrading from older builds automatically removes & unregisters `SiliconNotch.app` so Spotlight shows only `Colo`.)*

---

## Colo (macOS 14+ Dynamic Island HUD & Pet)

A lightweight native SwiftUI accessory app (`0` external dependencies) that lives cleanly in the MacBook camera notch (or top-center pill on non-notched displays) and works across **both LM Studio and Bionic**:

- **Dual-host lifecycle (`Follow LM Studio & Bionic`):**
  - Automatically launches in the background (`open -g`) when LM Studio loads `silicon-harness` (configurable via `autoLaunchNotch`, default `true`). Never installs silently — first install is always explicit via `/colo install` or `install.sh`.
  - Watches both `ai.elementlabs.lmstudio` and `ai.elementlabs.bionic` — only auto-quits when **both** apps are closed. Toggle anytime from the menu-bar CPU icon.
  - Built-in single-instance guard so repeated launches never stack duplicate notches.
- **Live telemetry & rotating status verbs:**
  - Displays active host pill (**`LMS`** or **`BIONIC`**), mode badge (`FAST`, `DEEP`, `EXPLORE`, `PLAN`, `SLEEP`), context bar (`%` and tokens), KV reuse (`f_keep`), TTFT, `tok/s`, consolidated/pending memory count, and animated pixel pet with state-colored rotating verbs and particle stream.
- **Live Bionic `Needs Action` CTA (`<= 1s`, zero extra processes while idle):**
  - Reads Bionic's SQLite `elicitationRequest` / `elicitationResponse` stream to detect permission prompts, shell approvals, and agent questions immediately.
  - Animates a magenta-violet **`!`** alert with rotating CTA verbs (`Action!`, `Approve?`, `Your turn!`), plays a one-shot audio cue when Bionic isn't frontmost, and shows a clickable **`Open Bionic ↗`** banner (plus collapsed notch / detached pet tap) to jump straight back to Bionic.
- **3-tab Dynamic Island hub (hover to expand):**
  - **`HUD`:** Live metrics + host-adaptive quick actions — Desktop (`/sleep`, `/plan`, `/explore`, `/compact`, `/rescue`) or Bionic (`@sleep`, `@plan`, `@explore`, `@learn`, `Open ↗`) — with optional Accessibility **Auto-Send** (`⌘V` + `Return` targeting whichever host is active).
  - **`Plans`:** Scrollable list of saved plans (Latest / All, newest/oldest sort) that open natively in your default Markdown app.
  - **`Project`:** `+ Add Project` folder picker, auto-sorted recent list, sandbox badge, `AGENTS.md` / skills indicator, and 1-click open in Finder/Terminal.

---

## LM Studio Bionic Integration

> **Companion, not replacement:** Bionic always runs its own built-in agent loop, system prompt, context manager, and file/terminal tools (`predictionLoopHandler` plugins are LM Studio Desktop only). Use Silicon Harness with Bionic for the **zero-overlap wins** — and pass **`--memory-only`** so you don't expose duplicate shell/file tools or trigger duplicate MCP servers.

| Capability | **LM Studio Desktop** (`silicon-harness` plugin) | **LM Studio Bionic** (`--mcp --memory-only` + Colo) |
| :--- | :---: | :---: |
| **Compaction (`15.3×` TTFT / `6.1×` total)** | Full control | Bionic manages its own context |
| **Thinking-Loop Breaker (`4.4×` faster)** | Full control | Bionic owns the stream |
| **Slash commands (`/plan`, `/explore`, `/rescue`, `/sleep`)** | Full control | Bionic owns slash UI |
| **Shared SQLite FTS5 Memory (`0.83 ms` recall)** | Automatic + `/sleep` | Via `sh_memory_*` MCP |
| **`Colo` Dynamic Island HUD & Pet** | Full telemetry | Live `BIONIC` mode + manual `LMS ↔ BIONIC` switch |
| **`AGENTS.md` + `.agents/skills/`** | Shared | Shared (`@silicon-harness`) |

1. **Shared Rust MCP Companion (`silicon-harness --mcp --memory-only`):**
   - Exposes **5 zero-overlap companion tools** (`sh_memory_recall`, `sh_memory_record`, `sh_memory_list`, `sh_memory_sleep`, `sh_plan_save`) over stdio JSON-RPC 2.0 (`p50 0.83 ms` recall). Decisions and dead-ends saved in LM Studio appear in Bionic and vice versa via `~/.silicon-harness/memory.sqlite` (SQLite WAL, `busy_timeout = 3000 ms`), and plans saved with `@plan` appear live in **Colo's `Plans` tab**.
   - **Auto Episode Sync (`--sync-bionic-sleep`):** Colo periodically runs the pure-Rust read-only SQLite ingester when Bionic is idle (`>= 60s` throttle, 0 GPU VRAM) to record completed Bionic turns into the shared `episodes` buffer and light up live **`X mem · Y pend`** counts.
   - *(Omit `--memory-only` only for bare MCP clients that don't have built-in shell/file tools — full `--mcp` exposes all 10 tools including `sh_exec`, `sh_job`, `sh_read`, `sh_grep`, and `sh_edit`.)*
   - Emits live tool telemetry strictly to `~/.silicon-harness/live-hud-bionic.json` so `Colo` animates during Bionic tool calls without touching LM Studio's `live-hud.json`.
2. **Global Bionic Agent Skills (`~/.lmstudio/skills/`):**
   Installs 5 Bionic-native global skills (**`@silicon-harness`**, **`@explore`** incl. `fuse 1+2`, **`@plan`** synced live to Colo, **`@learn`**, and **`@sleep`**) into `~/.lmstudio/skills/<name>/SKILL.md` (available across every Bionic project with zero extra Settings toggles — type `@` in Bionic to trigger), plus mirrors into `~/.agents/skills/` for cross-harness compatibility.
3. **Dual-Host `Colo` Monitoring (Zero Contention):**
   LM Studio writes to `~/.silicon-harness/live-hud.json` and Bionic's `--mcp` server writes to `~/.silicon-harness/live-hud-bionic.json` — so even with both apps open, they never overwrite each other or trigger resync jitter. Click the **`LMS ↔ BIONIC`** pill in the Colo header (or menu bar → **Switch Host**) to switch manually with zero-spawn `mtime`-gated idle polling. In Bionic mode, Colo also detects unanswered `elicitationRequest` rows (`<= 1s`) to fire a live **`Needs Action`** alert and 1-click **`Open Bionic ↗`** CTA.

### Bionic Setup (2 Steps — Zero Duplicate Servers)
1. **Install the companion skill & remove any legacy MCP folder:**
   ```bash
   bash scripts/install-bionic-mcp.sh
   ```
   Copies the skill to `~/.agents/skills/silicon-harness/SKILL.md` (never touches Bionic's managed `.internal/` directory) and removes any stale `~/.lmstudio/apps/bionic/extensions/plugins/mcp/silicon-harness/` folder.
2. **Connect in Bionic's UI (`Settings → MCP → + Add custom MCP`):**
   - **Name:** `silicon-harness`
   - **Command:** `~/projects/harness-compact/target/release/silicon-harness` (use full path printed by `install-bionic-mcp.sh`)
   - **Arguments:** `--mcp --memory-only`
   *(Optional: under **Settings → Skills**, enable `~/.agents/skills` to trigger **`@silicon-harness`** anytime.)*

---

## Sandboxed `/project` Coding Workspaces

Bind a real project folder via **Colo → `Project` → `+ Add Project`** or `/project`:

- **Overrides LM Studio's default temp dir:** When a project is bound, all native tools default to your project root instead of `~/.lmstudio/working-directories/<id>`.
- **Write confinement:** `sh_edit` and `sh_fs` realpath-check every write against the project root (blocks `../` and symlink escapes).
- **Project kit (`/project init` or `/project new <name>`):** Scaffolds `AGENTS.md`, `.silicon/skills/`, `.silicon/plans/`, and `.git/` (if absent).
- **Plan mirroring & git undo:** Every `/plan` mirrors into `<project>/.silicon/plans/`; `/project undo` reverts uncommitted edits cleanly via git.
- **Unbound-project nudge:** If no project is bound when coding or writing files, Silicon Harness surfaces a concise proactive tip pointing to `+ Add Project` or `/project new <name>`.

---

## Key Capabilities

1. **Adaptive Thinking Budget & Loop Breaker:**
   - Routes short mechanical steps (`continue`, `yes`, `/fast`, approved-plan steps) to `FAST` (`384` tok cap) while giving code-authoring (`write`, `implement`, `fix`, `function`, …) and deep-analysis prompts the full configured budget.
   - Cumulative character-based fallback token tracking prevents short-chunk overcounting.
   - Breaks phrase repetition, dithering spirals, and runaway `<think>` caps mid-stream and recovers with strict `user → assistant → user` alternation.
2. **Inline KV Protection & MCP Resilience:**
   - Caps oversized single tool dumps at **16 KB** (head + tail preserved) before they bloat the next round's KV cache.
   - Redacts accidental secrets (API keys, PATs, PEMs, DB URIs) from tool outputs before model context.
   - Catches MCP `-32001` timeouts and identical tool-call loops cleanly so turns remain recoverable.
3. **Sleep-Phase Memory Consolidation (`/sleep` & `/memory`):**
   - Records compact episode deltas asynchronously after each turn into `~/.silicon-harness/memory.sqlite`.
   - Distills `[FACT]`, `[DECISION]`, and `[DEAD-END]` items during idle (`≥ 10 min`, instant cancel on new user message) or on `/sleep`, with live file-`mtime` auto-invalidation.
4. **Honest `/status` Context Breakdown:**
   - Reports exact message tokens + estimated active tool JSON-schema overhead, and shows LM Studio's saved UI ring `%` (including stripped `<think>` tokens) alongside when they differ by `>= 3%` — without overwriting `Colo`'s full-context gauge.

---

## Native Rust Workspace Tools

Enabled by default (`Native Rust Workspace Tools = true`). Runs over one warm persistent Tokio daemon (`silicon-harness --daemon`, or `silicon-harness --mcp` in Bionic) with 16 KB inline head+tail cap and secret redaction:

| Tool | LM Studio | Bionic `--mcp` | What It Does |
| :--- | :---: | :---: | :--- |
| **`sh_exec`** | ✓ | ✓ | Process-group isolated shell execution (12-pattern safety floor; auto-backgrounds past `20s` into a `job_id` to prevent 60s `-32001` timeouts). |
| **`sh_job`** | ✓ | ✓ | `list` / `status` / `tail` / `kill` (entire PGID) for background jobs. `kill` blocked in read-only `/plan`. |
| **`sh_read`** | ✓ | ✓ | Streaming line-range file reader (safe on multi-GB files) & directory lister. |
| **`sh_grep`** | ✓ | ✓ | Multi-core `.gitignore`-aware regex search. |
| **`sh_edit`** | ✓ | ✓ | 9-stage **FuzzyCascade** code editor or atomic file write (sandboxed when `/project` is bound). |
| **`sh_fs`** | ✓ | — | Safe `mkdir` / `move` / `copy` / `delete` with root protection (sandboxed when `/project` is bound). |
| **`sh_skill`** | ✓ | — | On-demand bounded (16 KB) loader for `.silicon/skills/` and `.agents/skills/*/SKILL.md`. |
| **`sh_memory_recall`** | auto | ✓ | Fast SQLite FTS5 cross-session recall (`p50 ~0.83 ms` over MCP). |
| **`sh_memory_record`** | auto (`/sleep`) | ✓ | Saves a durable `fact` / `decision` / `dead_end` (with optional `file_path` for `mtime` invalidation). |
| **`sh_memory_list`** | `/memory` | ✓ | Lists active consolidated memories for a scope/workspace. |

*Note: For Bionic, pass `--mcp --memory-only` so only the 3 `sh_memory_*` tools are exposed (zero duplicate shell/file tools). Omit `--memory-only` only for bare MCP clients lacking workspace tools.*

---

## Slash Commands

| Command | Description |
| :--- | :--- |
| `/plan <goal>` | Read-only planning mode (blocks mutating tools, `sh_job kill`, `.env`/`.ssh`, and workspace escapes). |
| `/plan approve` / `/approve` | Unlock execution tools and pin the plan. |
| `/plan show \| clear` | View or clear the current chat's plan. |
| `/project [path \| new name \| init \| undo \| clear]` | Bind, scaffold (`AGENTS.md`, `.silicon/`, `.git/`), undo, or clear a sandboxed coding project. |
| `/colo [open \| install \| quit \| status]` | Open, compile & install, stop, or inspect the macOS `Colo` Dynamic Island HUD (`/notch` alias). |
| `/explore <topic>` | Latent Synthesis: auto-applies `T=0.92 · Min-P 0.04 · XTC 0.35` (no preset switch). |
| `/explore --deep <topic>` | 2-pass Diverge (`T=1.0 · XTC 0.50`) → Converge (`T=0.30 · XTC off`) on shared KV prefix. |
| `/explore fuse 1+2` | Collide two prior winners into one concrete prototype spec ready for `/plan`. |
| `/sleep` | Consolidate pending episodes into durable memories right now (auto at 10m idle by default). |
| `/memory [list \| forget <id> \| clear]` | Inspect, delete, or clear consolidated memories. |
| `/scope [name \| unpin]` | Inspect or pin an explicit scope ID across restarts. |
| `/learn [--global] <rule>` | Save a rule immediately (0 LLM calls). |
| `/learn` | Auto-extract rules & skills for review (`/learn save`). |
| `/learn list \| remove \| clear \| mute-global \| unmute-global` | Manage scoped and global memory. |
| `/skill <name \| list>` | Load a learned skill body into the turn. |
| `/compact [--deep]` | Compact context (0-LLM prune or deep summary). |
| `/rescue [--deep]` | Write a fresh low-context LM Studio session file. |
| `/fast <prompt>` / `/deep <prompt>` | Force `384`-tok fast cap or full thinking ceiling for this turn. |
| `/status` / `/help` | Show live engine, workspace/project, context breakdown (+ LM Studio ring comparison), or command list. |

---

## LM Studio Model Presets (`presets/`)

Three tuned presets in [`presets/`](presets/) (64K context, Flash Attention, `q8_0` KV quantization):

| Preset | When to Use | Key Sampling & Thinking Settings |
| :--- | :--- | :--- |
| **`Silicon-Qwen-FastNoThink`** | Fast execution, tool loops, quick commands (lowest TTFT) | `Temp 0.35`, `Min-P 0.05`, `Thinking OFF` |
| **`Silicon-Qwen-AntiLoop`** | Everyday coding, `/plan`, debugging & reverse engineering | `Temp 0.60`, `Min-P 0.05`, `Presence 1.2`, `Thinking 1536 tok` |
| **`Silicon-Qwen-Diverge`** | Optional preset for long freeform brainstorming | `Temp 0.92`, `Min-P 0.04`, `Presence 0.65`, `Thinking 4096 tok` |

Import via **Model Parameters (`⚙️`) → Preset → Import Preset**. Normal turns never override your chosen sampling preset.

---

## Privacy, Data Locations & Known Limitations

- **All local, zero telemetry:** Everything stays under `~/.silicon-harness/` (`memory.sqlite`, `live-hud.json`, `hud-sessions.json`, `plans/`, `rules/`, `skills/`, `active-project.json`, `projects.json`).
- **Known limitations:**
  - `sh_edit` and `sh_fs` enforce realpath write sandboxing; `sh_exec` defaults `cwd` to your project root but is **not** an OS-level shell sandbox.
  - `/plan` read-only filtering is allowlist/name + argument guarded; external MCP tools with arbitrary side effects should be audited before allowlisting in `planAllowedMcpTools`.
  - Log-derived KV `f_keep` and `tok/s` values are approximate when multiple chats/models run concurrently.
  - On **macOS**, `Colo` requires macOS 14+ and Xcode Command Line Tools (`swiftc`) for local `/colo install` compilation. On Windows/Linux, use the built-in **Bottom HUD Footer Card** (`showBottomHudCard = true`).
  - **Uninstall:** Disable/remove the plugin in LM Studio, quit & remove `~/Applications/Colo.app`, remove the custom MCP server in Bionic if configured, and optionally delete `~/.silicon-harness/`.

---

## Development & Release

```bash
npm ci
npm run typecheck
npm test
```

- **Local macOS Colo build:** `bash macos/Colo/build.sh` (add `--universal` for `arm64` + `x86_64`).
- **CI:** Every push/PR to `main` builds the Rust daemon, runs `typecheck` + TS/daemon tests on `ubuntu-24.04` & `macos-15`, and verifies `Colo.app` compiles on `macos-15`.
- **Releases:** Pushing a `v*` tag triggers `.github/workflows/release.yml` to build and attach universal `Colo-macOS.zip` + `SHA256SUMS.txt`.

License: [MIT](LICENSE)
