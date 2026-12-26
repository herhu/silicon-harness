# Silicon Harness (`hernanhumana/silicon-harness`)

A complete **Local AI Agent Harness for LM Studio Desktop** — combining **Read-Only `/plan` Mode**, **Persistent `/learn` Memory**, **KV-Cache `/compact` & `/rescue`**, a **Live Thinking-Loop Circuit Breaker**, and **Crash-Proof MCP Timeout Recovery** in one unified plugin.

> Want *only* lightweight context compaction? Check out our focused sibling plugin: [`hernanhumana/silicon-compact`](https://lmstudio.ai/hernanhumana/silicon-compact).

---

## Core Superpowers

1. **Real Read-Only `/plan` Mode (`src/plan.ts`)**
   - Physically strips mutating & shell tools (`terminal_execute`, `bash`, `write`, `edit`, `delete`, etc.) from `source.act(...)` while keeping read-only inspection tools enabled.
   - Saves structured Markdown blueprints to `~/.silicon-harness/plans/` and pins them into the **BitPerfectStatic Frozen KV Prefix** so plans survive `/compact` and `/rescue` untouched until you type `/plan approve`.
2. **Persistent Cross-Session `/learn` Memory (`src/learn.ts`)**
   - Bare `/learn` extracts reusable Rules & Skills from your chat corrections and waits for `/learn save` before persisting.
   - `/learn <rule>` saves a permanent rule in 1 ms (`0` LLM calls) into `~/.silicon-harness/memory/rules.md` and pins it ahead of plans & history across **all future LM Studio sessions**.
3. **Live Thinking-Loop Circuit Breaker + Auto-Recovery (`src/loopGuard.ts`)**
   - Monitors live `<think>` streams (`fragment.reasoningType === "reasoning"`) for repeated phrases, `"Wait / Actually / Let me double-check"` dithering spirals, and runaway reasoning budgets (default `3,000` tok).
   - Breaks loops automatically and runs a clean recovery pass (`repeatPenalty: 1.15`) to deliver the final answer instead of wasting minutes of GPU compute.
4. **Crash-Proof MCP `-32001` Timeout & Tool-Loop Shield (`src/loopGuard.ts`)**
   - Catches LM Studio's 60-second MCP `-32001` timeouts (and identical tool-call loops ≥ 3×) inside `RemoteTool.implementation` so `source.act(...)` **never crashes the chat or loses long prefills**.
5. **Engine-Verified `/compact` & `/rescue` (`src/fallback.ts`)**
   - Uses the loaded model's own tokenizer (`countTokens`) and `llama.cpp`'s returned `stats.promptTokensCount` + `f_keep` KV reuse % — plus `/rescue` to reset a 100%-stuck UI context ring in a fresh session.
   - Works **1-click out-of-the-box** (zero-dependency TypeScript) and auto-upgrades to Pure Rust [`harness-compact`](https://github.com/herhu/harness-compact) when installed locally.

---

## Slash Commands (Type directly in LM Studio Chat)

| Command | Speed / Mode | What it does |
| :--- | :--- | :--- |
| `/help` | Instant (`0` tok) | Displays the full in-chat command cheat sheet. |
| `/plan <goal>` | Read-Only (`DRAFT`) | Blocks mutating tools, drafts a Markdown blueprint, saves & pins it. |
| `/plan show` | Instant (`0` tok) | Shows the active pinned plan, status, and file path. |
| `/plan approve` (or `/approve`) | Instant (`0` tok) | Unlocks execution tools while keeping the plan pinned across `/compact` & `/rescue`. |
| `/plan clear` | Instant (`0` tok) | Clears the pinned plan and returns to normal mode. |
| `/learn` | 1 native LLM call | Extracts Rules & Skills from this chat as a reviewable proposal. |
| `/learn <rule>` | Instant (`0` LLM calls) | Saves a permanent rule to `~/.silicon-harness/memory/rules.md` immediately. |
| `/learn save` | Instant (`0` tok) | Commits the pending `/learn` proposal to disk. |
| `/learn list` | Instant (`0` tok) | Lists all saved Rules & Skills. |
| `/learn remove <N>` / `/learn clear` | Instant (`0` tok) | Removes rule `#N` or clears all learned rules. |
| `/compact [--deep]` | 1 ms (or 1 LLM call) | Strips `<think>` residue, prunes old tool dumps, preserves KV prefix. |
| `/rescue [--deep]` | 1 ms (or 1 LLM call) | Resets a 100%-full UI context ring in a fresh LM Studio session. |
| `/status` | Instant (`0` tok) | Shows exact model-tokenizer count, plan, learned memory & loop guard state. |

---

## Included Anti-Loop LM Studio Presets (`presets/`)

Drop either preset into `~/.lmstudio/config-presets/` (or import via LM Studio's **Preset → Import Preset** menu):
- `presets/Silicon-Qwen-AntiLoop.preset.json` — `temp=0.6`, `top_p=0.95`, `top_k=20`, `repeat_penalty=1.12`, `presence_penalty=1.2`, `reasoning.budgetTokens=1536`, `65K` context, Flash Attention ON, `Q8_0` KV cache.
- `presets/Silicon-Qwen-FastNoThink.preset.json` — Fast direct coding / MCP tool preset (`enableThinking=false`, `budgetTokens=0`).

---

## Source Code & Ecosystem

- **Silicon Harness (Full Agent Suite):** [https://github.com/herhu/silicon-harness](https://github.com/herhu/silicon-harness) · [LM Studio Hub](https://lmstudio.ai/hernanhumana/silicon-harness)
- **Silicon Compact (Focused Compactor + Rust Benchmarks & Paper):** [https://github.com/herhu/harness-compact](https://github.com/herhu/harness-compact) · [LM Studio Hub](https://lmstudio.ai/hernanhumana/silicon-compact)
