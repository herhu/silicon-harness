# Silicon Harness (`hernanhumana/silicon-harness`)

> **LM Studio agents loop, forget corrections, mutate files during planning, and stall at 100% context.**
> Silicon Harness adds read-only `/plan` mode, persistent `/learn` rules, a thinking-loop circuit breaker, MCP timeout recovery, native Rust workspace tools, and KV-friendly `/compact` + `/rescue`.

> Want *only* lightweight context compaction? See our focused sibling plugin: [`hernanhumana/silicon-compact`](https://lmstudio.ai/hernanhumana/silicon-compact).

---

## Key Capabilities

1. **Read-Only `/plan` Mode (`src/plan.ts`)**
   - Uses a fail-closed tool filter (`filterReadOnlyTools`) to strip mutating, shell, network-fetch, and unrecognized tools before calling `source.act(...)`.
   - Saves Markdown blueprints to `~/.silicon-harness/plans/` (or `~/.harness-compact/plans/` when Rust is installed) and re-injects the active plan into `messages[0]` so it persists across `/compact` and `/rescue` until `/plan approve` or `/plan clear`.
2. **Persistent `/learn` Memory (`src/learn.ts`)**
   - Bare `/learn` extracts a reviewable Rules & Skills proposal (nothing is persisted until you run `/learn save`).
   - `/learn <rule>` saves a permanent rule with `0` LLM calls into `rules.md`.
3. **Thinking-Loop Circuit Breaker & Recovery (`src/loopGuard.ts`)**
   - Monitors live `<think>` fragments for repeated phrases, dithering spirals, and a configurable reasoning token ceiling (default `3,000` tok).
   - Cancels runaway reasoning and runs a recovery pass with tools enabled (`head + tail` reasoning excerpt) to emit the next tool call or final answer.
4. **Resilient MCP Tool Wrapper & Native Rust Workspace Tools (`src/nativeTools.ts`)**
   - Catches MCP `-32001` 60s timeout errors thrown through wrapped tool implementations and returns a structured recoverable JSON response instead of aborting the turn.
   - Blocks `>= 3` identical consecutive tool calls in the same turn.
   - Includes 6 Pure-Rust-backed native tools (`sh_exec` with process-group isolation & auto-backgrounding past `20s`, `sh_job`, streaming `sh_read`, parallel `.gitignore`-aware `sh_grep`, `FuzzyCascade` `sh_edit`, and `sh_fs`) so you can disable external `mcp/terminal`.
5. **Adaptive 2-Phase Router (`/fast` & `/deep`, `src/adaptiveMode.ts`)**
   - Selects `FAST_EXEC` (`384`-tok thinking cap) vs `DEEP_REASON` (full cap) via a tail directive without overriding your LM Studio preset's `temperature` / `repeatPenalty` or mutating `messages[0]`.
   - Override anytime with `/fast <prompt>` or `/deep <prompt>`.
6. **Tokenizer-Aware `/compact` & `/rescue` (`src/fallback.ts`)**
   - Strips `<think>` history and LM Studio synthetic reasoning markers, prunes oversized old tool outputs, and reports `llama.cpp` `stats.promptTokensCount` when returned by the engine.
   - `/rescue` writes a fresh `.conversation.json` in `~/.lmstudio/conversations/` so you can open a clean session with a reset UI context ring.

---

## Installation & Compatibility

- **1-Click LM Studio Hub Install:** Open [lmstudio.ai/hernanhumana/silicon-harness](https://lmstudio.ai/hernanhumana/silicon-harness) and click **Run in LM Studio** (or run `lms get hernanhumana/silicon-harness`).
- **Requirements:** LM Studio Desktop (`@lmstudio/sdk ^1.5.0`, Node runner). Core compaction, `/plan`, `/learn`, and loop guard run in TypeScript out of the box.
- **Optional Pure Rust Engine:** Build [`harness-compact`](https://github.com/herhu/harness-compact) (`cargo build --release --workspace`) or set `SILICON_HARNESS_BIN=/path/to/silicon-harness` to enable SQLite FTS5 lineage archiving, `1 ms` in-process Rust compaction (`~10–12 ms` via `--harness-rpc`), and native `sh_*` process-group workspace tools.

---

## Slash Commands

| Command | Mode / Cost | Description |
| :--- | :--- | :--- |
| `/help` | `0` tok | Show all commands in chat. |
| `/plan <goal>` | Read-Only (`DRAFT`) | Block mutating/network/unknown tools and draft a Markdown blueprint. |
| `/plan show` | `0` tok | Show the active pinned plan and file path. |
| `/plan approve` / `/approve` | `0` tok | Unlock execution tools while keeping the plan pinned. |
| `/plan clear` | `0` tok | Clear the active plan and return to normal mode. |
| `/learn` | 1 LLM call | Extract a reviewable Rules & Skills proposal (not saved until `/learn save`). |
| `/learn <rule>` | `0` LLM calls | Persist a permanent rule immediately. |
| `/learn save` / `list` / `remove <N>` / `clear` | `0` tok | Manage persisted Rules & Skills. |
| `/compact [--deep]` | `0` or 1 LLM call | Prune old tool bloat (or summarize deeply) while preserving KV prefix stability. |
| `/rescue [--deep]` | `0` or 1 LLM call | Write a clean `.conversation.json` session to reset a 100% UI context ring. |
| `/fast <prompt>` / `/deep <prompt>` | Per-turn | Force `FAST_EXEC` or `DEEP_REASON` thinking budget for the current turn. |
| `/status` | `0` tok | Show tokenizer prompt count, active plan, learned memory, and loop guard status. |

---

## Data Locations, Privacy & Known Limitations

- **Local State Only:** All plans, learned rules/skills, job logs, and rescued conversations stay strictly on your machine under `~/.silicon-harness/` (TS fallback), `~/.harness-compact/` (Rust engine), and `~/.lmstudio/conversations/`. Nothing is sent to external servers.
- **Global Scope:** Active plans and learned rules are currently global across LM Studio chats on your machine (because `@lmstudio/sdk`'s `PredictionLoopHandlerController` does not expose a stable conversation ID). Run `/plan clear` when switching projects.
- **UI Context Ring:** LM Studio's bottom-right context ring reflects the visible chat transcript and cannot be mutated in-place by plugins; use `/rescue` to open a clean session with a reset ring.
- **Log-Derived Telemetry:** Live `KV reuse %` and `tok/s` during prefill are parsed from today's LM Studio server log (`.1.log`) and are approximate if multiple models/chats run concurrently.

---

## Development & Tests

```bash
npm install
npm run typecheck
npm test
lms dev
```

License: [MIT](LICENSE) · Ecosystem: [github.com/herhu/harness-compact](https://github.com/herhu/harness-compact)
