# Silicon Harness `v4.0.0` (`hernanhumana/silicon-harness`)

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
3. **7 Fast Rust Workspace Tools (Replaces Slow `mcp/terminal`):**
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
5. **Simple `/plan`, `/learn`, `/compact`, `/rescue`:**
   - `/plan <goal>`: Read-only planning mode (blocks mutating tools, `sh_job kill`, `.env`/`.ssh`, and workspace escapes). Allow extra read-only MCP tools (like `radare2`) by plain name in plugin settings.
   - `/learn <rule>`: Instant scoped or `--global` rules + reusable `skills/*.md`.
   - `/compact [--deep]` & `/rescue [--deep]`: Unstick 100%-full LM Studio sessions in one command.

---

## Slash Commands

| Command | Description |
| :--- | :--- |
| `/plan <goal>` | Start read-only planning mode (blocks mutating tools). |
| `/plan approve` / `/approve` | Unlock execution tools and pin the plan in KV prefix. |
| `/plan show \| clear` | View or clear the current chat's plan. |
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
