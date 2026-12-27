# Silicon Harness `v2.0.0` (`hernanhumana/silicon-harness`)

> **LM Studio agents loop, forget corrections, mutate files during planning, and stall at 100% context.**
> Silicon Harness adds argument-aware read-only `/plan` mode, chat-scoped + global `/learn` rules, on-demand `sh_skill` loading, a bounded thinking-loop circuit breaker, MCP timeout recovery, objective-preserving `/compact` + `/rescue`, and a SHA-256-verifiable Tokio `kqueue` Rust workspace daemon.

> Want *only* lightweight context compaction? See our focused sibling plugin: [`hernanhumana/silicon-compact`](https://lmstudio.ai/hernanhumana/silicon-compact).

---

## Architecture & Verifiable Guarantees (`v2.0.0`)

1. **Dual-Layer Argument-Aware `/plan` Security Gate (`src/plan.ts`, `src/handler.ts`)**
   - **Layer 1 (Static):** Fail-closed tool filter blocks mutating, shell, network-egress (`get_url`, `read_url`, `search_web`, `http_*`, `fetch_*`, `query_*`), and unknown tools before `source.act(...)`.
   - **Layer 2 (Runtime `guardToolCall`):** Inspects every tool call's arguments on both primary and recovery turns — explicitly denying `sh_job(action="kill")`, external `http(s)://` URLs, and sensitive credential paths (`.env`, `~/.ssh/id_rsa`, `~/.aws/credentials`, `.lmstudio/credentials`).
2. **Per-Chat Scoped State + Explicit Global Opt-In (`src/scope.ts`, `src/learn.ts`)**
   - Computes a deterministic `chat-<hash>` scope ID from each conversation's first non-slash user turn — isolating draft/approved plans, pending `/learn` proposals, and project rules under `~/.silicon-harness/scopes/<scopeId>/` so one chat never locks or contaminates another.
   - Universal preferences use explicit `/learn --global <rule>` / `/learn save --global`.
   - Atomic `fsync` + temp-file rename writes; manual notes in `rules.md` are preserved; overwritten skills create timestamped `.bak.md` backups; visible UI warning fires if rules exceed the 6,000-char KV budget.
3. **True Progressive Skill Loading (`sh_skill` + `/skill`)**
   - Learned skill summaries are indexed in `messages[0]`, and full Markdown bodies are loaded on demand via the native read-only **`sh_skill(action="read", name="...")`** tool (permitted even in `/plan` mode) or **`/skill <name>`**.
4. **Bounded Thinking-Loop Circuit Breaker & MCP Timeout Recovery (`src/loopGuard.ts`)**
   - Monitors live `<think>` streams for phrase repetition, dithering spirals, and configurable token caps; recovers with a `head + tail` excerpt, tools enabled, runtime `guardToolCall`, and a secondary 768-tok recovery watchdog.
   - Catches MCP `-32001` 60s timeout errors thrown through wrapped tools and blocks `>= 3` identical consecutive tool calls.
5. **Verifiable Tokio `kqueue` Rust Daemon + Cross-Repo CI (`src/rustBridge.ts`, `.github/workflows/ci.yml`)**
   - Unified single state root (`~/.silicon-harness/`, with one-time non-destructive migration from `~/.harness-compact/`).
   - Rejects world-writable binaries, supports exact SHA-256 pinning (`SILICON_HARNESS_SHA256` or `~/.silicon-harness/trusted-binary.sha256`), and validates a `ping` protocol v2 handshake on boot.
   - CI builds & tests [`herhu/harness-compact`](https://github.com/herhu/harness-compact) from source (`cargo clippy`, `cargo test`, `cargo build --release`) and runs TypeScript E2E tests + benchmarks against the SHA-256-pinned binary on every commit.
6. **Objective-Preserving Compaction & Adaptive `/fast` / `/deep` (`src/fallback.ts`, `src/adaptiveMode.ts`)**
   - Emergency compaction preserves the original user objective and reports exact `dropped_messages`.
   - Adaptive routing respects your LM Studio preset's `temperature` and `repeatPenalty`, with `/fast` and `/deep` per-turn overrides.

---

## Reproducible Benchmarks

All claims are measured and reproducible via `npm run bench` — see [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) and [`benchmarks/results.json`](benchmarks/results.json). Live M5 32 GB `llama.cpp` KV-cache ablation scorecards live in [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).

---

## Slash Commands

| Command | Mode / Cost | Description |
| :--- | :--- | :--- |
| `/help` | `0` tok | Show full command palette and current chat scope ID. |
| `/plan <goal>` | Read-Only (`DRAFT`) | Dual-layer gated blueprint mode scoped to this chat. |
| `/plan show` / `/plan scope` | `0` tok | Show this chat's plan or list all chat scopes with plans. |
| `/plan approve` / `/approve` | `0` tok | Unlock execution tools for this chat while keeping the plan pinned. |
| `/plan clear` | `0` tok | Clear this chat's plan and return to normal mode. |
| `/learn` | 1 LLM call | Extract a reviewable scoped Rules & Skills proposal. |
| `/learn [--global] <rule>` | `0` LLM calls | Save a rule immediately (scoped by default; `--global` for all chats). |
| `/learn save [--global]` | `0` tok | Persist the pending proposal. |
| `/learn list` / `remove` / `clear` | `0` tok | Inspect or prune scoped or `--global` rules. |
| `/skill <name\|list>` | `0` tok | List skills or load a skill body into this turn (also via `sh_skill` tool). |
| `/compact [--deep]` | `0` or 1 LLM call | Prune old tool bloat (or summarize deeply) while preserving objective & KV prefix. |
| `/rescue [--deep]` | `0` or 1 LLM call | Write a clean `.conversation.json` session to reset a 100% UI context ring. |
| `/fast <prompt>` / `/deep <prompt>` | Per-turn | Force `FAST_EXEC` or `DEEP_REASON` thinking cap for this turn. |
| `/status` | `0` tok | Show scope, tokenizer count, plan, memory, engine mode, and loop guard status. |

---

## Installation, Data Privacy & Limitations

- **Install:** [lmstudio.ai/hernanhumana/silicon-harness](https://lmstudio.ai/hernanhumana/silicon-harness) → **Run in LM Studio** (or `lms get hernanhumana/silicon-harness`).
- **Optional Rust Turbo Engine:** Build [`herhu/harness-compact`](https://github.com/herhu/harness-compact) and optionally pin its digest via `SILICON_HARNESS_SHA256` or `~/.silicon-harness/trusted-binary.sha256`.
- **Local Privacy:** All state stays strictly local under `~/.silicon-harness/` and `~/.lmstudio/conversations/`.
- **Known Limitations:**
  - LM Studio's bottom-right UI ring tracks the visible transcript and cannot be mutated in place; use `/rescue` to open a clean session.
  - Chat scope identity is derived from the first non-slash user message (since `@lmstudio/sdk` does not expose a native `conversationId`); two chats starting with the exact same first message will share a scope.
  - Live `KV ~%` and `~tok/s` during prefill are parsed from today's LM Studio `.1.log` and are approximate under concurrent workloads.

---

## Development & Verification

```bash
npm ci
npm run verify-versions
npm run typecheck
npm test
npm run bench
```

License: [MIT](LICENSE)
