# Silicon Harness `v4.1.0` (`hernanhumana/silicon-harness`)

**Fast, lean, KV-cache-preserving agent harness for LM Studio Desktop**, powered by a persistent Pure Rust Tokio daemon ([`herhu/harness-compact`](https://github.com/herhu/harness-compact)).

> Built for **accuracy, low latency, and zero friction** — no bloat, no fake compliance checklists, 1 runtime dependency (`@lmstudio/sdk`).

---

## What It Solves

1. **Zero-Overhead Hot Path (< 1 ms before GPU prefill):**
   - Compaction runs inside the warm persistent **Rust Tokio daemon** (`op: "compact"`, ~0.15 ms) — zero OS process spawns per turn.
   - `< 0.1 ms` in-memory scope resolution — zero `.conversation.json` disk scans.
   - Zero pre-turn duplicate tokenization IPC calls; reads exact `llama.cpp` `promptTokensCount` on completion.
   - **~99–100% KV Prefix Reuse:** Never mutates user messages with ephemeral tags across turns.
2. **Thinking-Loop Breaker & Clean Recovery:**
   - Catches phrase repetition, dithering spirals, and runaway `<think>` token ceilings (`FAST` 384 tok / `DEEP` configurable).
   - Recovers cleanly with strict `user → assistant → user` message alternation so Qwen/local models emit real tool calls instead of raw `<tool_call>` XML text.
3. **7 Fast Native Rust Workspace Tools:**
   - `sh_exec` (process-group isolated, auto-backgrounds past 20s so LM Studio never hits 60s `-32001` MCP timeouts)
   - `sh_job` (`list` / `status` / `tail` / `kill` by PGID)
   - `sh_read` (streaming line-range reader, safe on multi-GB files)
   - `sh_grep` (multi-core `.gitignore`-aware regex search)
   - `sh_edit` (9-stage FuzzyCascade code editor + atomic writes)
   - `sh_fs` (`mkdir` / `move` / `copy` / `delete` with root safety)
   - `sh_skill` (on-demand 16 KB bounded skill loader)
4. **Inline KV Protection & MCP Resilience:**
   - Automatically bounds huge single tool dumps (> 16 KB, head + tail preserved) before they pollute the next round's KV cache.
   - Redacts accidental secrets (API keys, PATs, PEMs, DB URIs) from tool outputs before model context.
   - Catches MCP `-32001` timeouts and identical tool-call loops cleanly without crashing the turn.
5. **Sleep-Phase Memory Consolidation (`/sleep` & `/memory`):**
   - Records compact episode deltas asynchronously after each turn (`0 ms` hot-path tax, secret-redacted) into local SQLite WAL + FTS5 (`~/.silicon-harness/memory.sqlite`).
   - During deep idle (`≥ 10 min`, configurable, instant `< 1 ms` cancel on new user message) or on `/sleep`, distills episodes on your already-loaded model into `[FACT]`, `[DECISION]`, and `[DEAD-END]` memories.
   - Fresh sessions recall top ~350 tokens **once** and pin the frozen snapshot for 100% KV-prefix stability across Turns 1..N — with live file-`mtime` auto-invalidation so edited files never serve stale memories.
6. **Simple `/plan`, `/learn`, `/explore`, `/compact`, `/rescue`:**
   - `/plan <goal>`: Read-only planning mode (blocks mutating tools, `sh_job kill`, `.env`/`.ssh`, and workspace escapes). Allow extra read-only MCP tools (like `radare2`) by plain name in plugin settings.
   - `/learn <rule>`: Instant scoped or `--global` rules + reusable `skills/*.md`.
   - `/compact [--deep]` & `/rescue [--deep]`: Unstick 100%-full LM Studio sessions in one command.

---

## Native Rust Workspace & Terminal Tools

Enabled by default (`Native Rust Workspace Tools = true`). Built from the ground up in Pure Rust for Silicon Harness — no standalone shell MCP plugin needed, saving ~1,500 duplicate tool-schema tokens and eliminating 60s `-32001` MCP timeouts.

All tools run over **one warm persistent Rust Tokio daemon** (`silicon-harness --daemon`, ~0.15 ms RPC, true parallel execution with ~4.9× measured wall-clock speedup over sequential runs, 16 KB inline head+tail KV cap, automatic secret redaction):

| Tool | Key Parameters | What It Does |
| :--- | :--- | :--- |
| **`sh_exec`** | `command`, `cwd?`, `wait_ms?` (default `20000`, max `45000`), `login_shell?` | Runs shell commands in an isolated process group (PGID) with a 12-pattern destructive-command safety floor. Any command running longer than `wait_ms` automatically promotes to a background **`job_id`** instead of hitting LM Studio's 60s timeout. |
| **`sh_job`** | `action` (`list` \| `status` \| `tail` \| `kill`), `job_id?`, `tail_chars?` | Inspects, tails logs, lists, or cleanly kills (entire PGID) background jobs started by `sh_exec`. `list`/`status`/`tail` are allowed in read-only `/plan` mode; `kill` is blocked. |
| **`sh_read`** | `path`, `cwd?`, `offset?`, `limit?` (default `200`, max `800`), `list_dir?`, `show_hidden?` | Streaming line-range file reader (safe on multi-GB logs/dumps) and directory lister. Allowed in `/plan` mode. |
| **`sh_grep`** | `pattern`, `path?`, `cwd?`, `max_results?` (default `50`, max `200`) | Multi-core `.gitignore`-aware regex search across the workspace (replaces slow `grep -rn`). Allowed in `/plan` mode. |
| **`sh_edit`** | `path`, `cwd?`, `old_string?`, `new_string?`, `write_content?` | 9-stage **FuzzyCascade** code editor (handles indentation/whitespace drift) or atomic full-file write. |
| **`sh_fs`** | `action` (`mkdir` \| `move` \| `copy` \| `delete`), `source`, `destination?`, `overwrite?`, `recursive?` | Safe filesystem operations with root-path hardline protection. |
| **`sh_skill`** | `action` (`list` \| `read`), `name?` | Lists or loads bounded (16 KB) learned skill procedures from `~/.silicon-harness/`. Allowed in `/plan` mode. |

### How Auto-Backgrounding Works
1. Model calls `sh_exec(command: "cargo build --release")`.
2. If it finishes within `20s`, output returns inline immediately.
3. If it runs longer than `20s`, `sh_exec` returns `{ status: "running", job_id: "job-..." }` right away — **zero `-32001` timeout**.
4. Model polls `sh_job(action: "tail", job_id: "job-...")` or terminates the entire process group via `sh_job(action: "kill", job_id: "job-...")`.

### Rust Daemon Setup (Optional Turbo Engine)
Build [`herhu/harness-compact`](https://github.com/herhu/harness-compact) once — Silicon Harness auto-discovers it immediately (no manual hash pinning required):

```bash
git clone https://github.com/herhu/harness-compact ~/projects/harness-compact
cd ~/projects/harness-compact && cargo build --release --bin silicon-harness
```

To point to a custom binary path, set `SILICON_HARNESS_BIN=/path/to/silicon-harness`. Without the Rust binary, compaction, `/plan`, `/learn`, `/rescue`, loop-breaking, and `sh_read` still work via the built-in TypeScript fallback.

---

## Slash Commands

| Command | Description |
| :--- | :--- |
| `/plan <goal>` | Start read-only planning mode (blocks mutating tools). |
| `/plan approve` / `/approve` | Unlock execution tools and pin the plan in KV prefix. |
| `/plan show \| clear` | View or clear the current chat's plan. |
| `/explore <topic>` | Latent Synthesis: auto-applies `T=0.92 · Min-P 0.04 · XTC 0.35` (no preset switch), bans clichés, bridges distant fields, and kills weak toys. |
| `/explore --deep <topic>` | True 2-pass split sampling on shared KV prefix: Pass 1 high-entropy retrieval (`T=1.0 · XTC 0.50`) → Pass 2 ruthless critique & collision (`T=0.30 · XTC off`). |
| `/explore fuse 1+2` | Convergent collision (`T=0.45 · XTC off`) merging two prior winners into one concrete prototype spec ready for `/plan`. |
| `/sleep` | Distill pending episodes into durable `[FACT]`, `[DECISION]`, and `[DEAD-END]` memories right now (auto-runs at 10m idle by default). |
| `/memory [list \| forget <id> \| clear]` | Inspect, delete, or clear sleep-consolidated long-term memories. |
| `/scope [name \| unpin]` | Inspect or pin an explicit scope ID across restarts. |
| `/learn [--global] <rule>` | Save a rule immediately (0 LLM calls). |
| `/learn` | Auto-extract rules & skills for review (`/learn save`). |
| `/learn list \| remove \| clear \| mute-global \| unmute-global` | Manage scoped and global memory. |
| `/skill <name \| list>` | Load a learned skill body into the turn. |
| `/compact [--deep]` | Compact context (0-LLM prune or deep summary). |
| `/rescue [--deep]` | Write a fresh low-context LM Studio session file. |
| `/fast <prompt>` / `/deep <prompt>` | Force fast (384 tok) or deep reasoning ceiling for this turn. |
| `/status` / `/help` | Show live engine/context status or command list. |

---

## LM Studio Model Presets (`presets/`)

Silicon Harness ships 3 tuned LM Studio presets in [`presets/`](presets/) (64K context, Flash Attention, `q8_0` KV quantization):

| Preset | When to Use | Key Sampling & Thinking Settings |
| :--- | :--- | :--- |
| **`Silicon-Qwen-FastNoThink`** | Fast execution, tool loops, quick commands (lowest TTFT) | `Temp 0.35`, `Min-P 0.05`, `Thinking OFF` |
| **`Silicon-Qwen-AntiLoop`** | Everyday coding, `/plan`, debugging & reverse engineering | `Temp 0.60`, `Min-P 0.05`, `Presence 1.2`, `Thinking 1536 tok` |
| **`Silicon-Qwen-Diverge`** | Optional preset for long freeform brainstorming (note: `/explore` auto-applies `T=0.92 · Min-P 0.04 · XTC 0.35` automatically even while staying on `FastNoThink` / `AntiLoop`) | `Temp 0.92`, `Min-P 0.04`, `Presence 0.65`, `Thinking 4096 tok` |

**How to import in LM Studio:**
1. Open the right-hand **Model Parameters** tab (`⚙️` slider icon) → click the **Preset** dropdown → **Import Preset**.
2. Select any `.preset.json` from `presets/` (e.g., `Silicon-Qwen-AntiLoop.preset.json` or `Silicon-Qwen-FastNoThink.preset.json`).
3. **Zero-Friction Diverge → Converge Workflow:** Stay on **`Silicon-Qwen-FastNoThink`** or **`Silicon-Qwen-AntiLoop`** and run `/explore <topic>` (or `/explore --deep <topic>`) to automatically engage XTC logit-level cliché exclusion, collide winners with `/explore fuse 1+2`, then hand the winner straight into `/plan`. Normal turns never override your preset sampling.

---

## Development

```bash
npm ci
npm run typecheck
npm test
```

Build the optional Rust turbo daemon once (auto-discovered immediately — zero pinning step):

```bash
cd ~/projects/harness-compact && cargo build --release --bin silicon-harness
```

License: [MIT](LICENSE)
