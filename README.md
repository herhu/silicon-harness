# Silicon Harness `v2.1.1` (`hernanhumana/silicon-harness`)

> **LM Studio agents loop, forget corrections, mutate files during planning, and stall at 100% context.**
> Silicon Harness adds strict capability-allowlisted & workspace-confined `/plan` mode, multi-signal `/scope` isolation, scoped + bounded `sh_skill` loading, a bounded thinking-loop circuit breaker, MCP timeout recovery, objective-preserving `/compact` + content-matched `/rescue`, and a fail-closed SHA-256-pinned Rust Tokio daemon.

> Want *only* lightweight context compaction? See our focused sibling plugin: [`hernanhumana/silicon-compact`](https://lmstudio.ai/hernanhumana/silicon-compact).

---

## Architecture & Verifiable Guarantees (`v2.1.1`)

1. **Strict Capability-Allowlisted & Workspace-Confined `/plan` Mode (`src/plan.ts`, `src/handler.ts`)**
   - **Layer 1 (Static Capability Allowlist):** By default, ONLY our 4 audited native read-only tools (`sh_read`, `sh_grep`, `sh_skill`, and `sh_job`) are enabled in `/plan` — eliminating regex guessing against arbitrary external MCP tools (`getHTTPData`, `searchWebpage`, `view_page`, `read_feed`, `list_remote_files`, etc.). Power users can explicitly opt in specific external tools via `planAllowedMcpTools`, which still pass an acronym-aware network/mutating denylist.
   - **Layer 2 (Runtime Argument + Realpath Isolation + Secret-Skipping `sh_grep`):** Enforced via `guardToolCall` on both primary and recovery turns — blocks non-read-only actions on *any* `*job*` tool and compound mutating `action`/`op`/`method` parameters (`kill_all`, `deleteItem`) on any tool; decodes up to 2 percent-encoding layers to block all URL schemes (`http(s)`, `ftp(s)`, `ws(s)`, `ssh`, `file`, `data`, `gopher`), `%253A%252F%252F`, and network keys (`url`/`uri`/`endpoint`/`host`/`proxy`); resolves symlinks via `realpathSync` / `fs::canonicalize` to block sensitive credential paths (`.env*`, `~/.ssh`, `~/.aws`, `~/.kube/config`, `~/.git-credentials`, `*.pem`/`*.key`, `/etc/shadow`), skips sensitive files & symlinks inside `sh_grep`, and confines reads strictly inside LM Studio's active `ctl.getWorkingDirectory()` workspace root.
2. **Multi-Signal `/scope` Isolation + Explicit Global Opt-In (`src/scope.ts`, `src/learn.ts`)**
   - Resolves scope in strict priority order: (1) latest explicit `/scope <name>` command in chat history (immune to message edits/compaction), (2) `ctl.getWorkingDirectory()` + first substantive non-slash user prompt (skipping trivial greetings like `"hi"`/`"continue"`), (3) `chat-ephemeral` with a visible UI warning.
   - Plans, pending `/learn` proposals, project rules, and skills all default to per-scope storage under `~/.silicon-harness/scopes/<scopeId>/`; global rules/skills require explicit `--global`.
   - Atomic `fsync` + rename (+ best-effort parent-dir `fsync`) writes; manual notes in `rules.md` are preserved; overwritten skills create `.bak.md` backups; visible UI warning fires if injected memory exceeds the 6,000-char KV budget.
3. **Scoped, Bounded, Symlink-Safe Skill Loading (`sh_skill` + `/skill`)**
   - Skills resolve scoped-first then global fallback, enforce canonical `realpath` confinement inside `skills/`, and cap reads strictly at **16 KB** (`MAX_SKILL_BYTES = 16_384`) in both Rust and TypeScript (including bounding daemon responses).
4. **Fail-Closed Rust Binary Trust & Commit-Pinned Cross-Repo CI (`src/rustBridge.ts`, `rust-engine.lock.json`, `.github/workflows/ci.yml`)**
   - Unified single state root (`~/.silicon-harness/`, including `lineage.sqlite`, with idempotent per-file legacy migration).
   - **Fail-closed by default:** Requires an exact SHA-256 match from `SILICON_HARNESS_SHA256` or `~/.silicon-harness/trusted-binary.sha256` (created in one command via `npm run trust-rust`), unless `SILICON_HARNESS_ALLOW_UNPINNED=1` is explicitly set for local development.
   - Verifies canonical `realpath`, regular executable file, POSIX owner UID (`self` or `root`), non-group/world-writable binary (`0o022`), and safe parent directories up to `$HOME`/`/`; caches async streaming SHA-256 by `(realpath, dev, ino, mtimeMs, size)`.
   - Zero synchronous RPC calls (`callRustRpcSync` removed); validates both `protocol === 2` AND `version === "2.1.1"` on daemon `ping`; uses `StringDecoder("utf8")` chunk-safe framing, continuously drains `stderr` into a bounded 4 KB ring buffer, caps in-flight requests (`64`) & `stdin` backpressure, sends `op: "cancel"` to abort timed-out Tokio tasks, and cleanly recycles the daemon on framing overflow or repeated timeouts.
   - CI checks out [`herhu/harness-compact`](https://github.com/herhu/harness-compact) at the **exact 40-char commit SHA pinned in `rust-engine.lock.json`**, verifies cross-repo version/protocol lock, runs `cargo clippy -D warnings` + `cargo test`, pins the compiled SHA-256, and executes the full TypeScript E2E + benchmark suite.
5. **Bounded Thinking-Loop Breaker, Objective-Preserving Compaction & Content-Matched `/rescue`**
   - Live `<think>` watchdog detects phrase repetition, dithering spirals, and configurable token caps; recovers with a `head + tail` excerpt, tools enabled, runtime `guardToolCall`, and a secondary 768-tok recovery watchdog.
   - Compaction tracks exact `pruned_messages`, `summarized_messages`, and `dropped_messages` across every branch, caps oversized single tail messages, and preserves the original user objective under emergency overflow.
   - `/rescue` matches existing `.conversation.json` files by actual user-message overlap before inheriting a chat title (never borrowing an unrelated chat's title or plugin config).

---

## Reproducible Benchmarks

- **Part A (CI-Reproducible Regression & Daemon Benchmarks):** Reproduce anytime via `npm run bench` — see [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) and [`benchmarks/results.json`](benchmarks/results.json). Sequential vs. parallel `5 × sleep 0.20` speedup is measured live (zero assumed baselines), and offline compaction explicitly documents its `chars/4` heuristic estimator.
- **Part B (External Local Hardware Study, non-CI):** Live Apple M5 32 GB `llama.cpp` KV-cache ablations live separately in [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).

---

## Slash Commands

| Command | Mode / Cost | Description |
| :--- | :--- | :--- |
| `/help` | `0` tok | Show full command palette, active scope ID, and scope source. |
| `/scope [name]` | `0` tok | Inspect active scope/workspace or pin an explicit scope ID for this chat. |
| `/plan <goal>` | Read-Only (`DRAFT`) | Strict capability-allowlisted, workspace-confined blueprint mode. |
| `/plan show` / `/plan scope` | `0` tok | Show this chat's plan or list all chat scopes with plans. |
| `/plan approve` / `/approve` | `0` tok | Unlock execution tools for this chat while keeping the plan pinned. |
| `/plan clear` | `0` tok | Clear this chat's plan and return to normal mode. |
| `/learn` | 1 LLM call | Extract a reviewable scoped Rules & Skills proposal. |
| `/learn [--global] <rule>` | `0` LLM calls | Save a rule immediately (scoped by default; `--global` for all chats). |
| `/learn save [--global]` | `0` tok | Persist pending rules & skills (scoped by default; `--global` opt-in). |
| `/learn list` / `remove` / `clear` | `0` tok | Inspect or prune scoped or `--global` rules & skills. |
| `/skill <name\|list>` | `0` tok | List scoped/global skills or load a 16 KB bounded skill body (also via `sh_skill`). |
| `/compact [--deep]` | `0` or 1 LLM call | Prune old tool bloat (or summarize deeply) with exact message accounting. |
| `/rescue [--deep]` | `0` or 1 LLM call | Write a content-matched `.conversation.json` session to reset a 100% UI context ring. |
| `/fast <prompt>` / `/deep <prompt>` | Per-turn | Force `FAST_EXEC` or `DEEP_REASON` thinking cap for this turn. |
| `/status` | `0` tok | Show scope, workspace root, tokenizer count, plan, memory, engine mode, and loop guard status. |

---

## Installation, Threat Model & Known Limitations

- **Install:** [lmstudio.ai/hernanhumana/silicon-harness](https://lmstudio.ai/hernanhumana/silicon-harness) → **Run in LM Studio** (or `lms get hernanhumana/silicon-harness`).
- **Optional Rust Turbo Engine:** Build [`herhu/harness-compact`](https://github.com/herhu/harness-compact) at the commit pinned in `rust-engine.lock.json` and run `npm run trust-rust` (writes `~/.silicon-harness/trusted-binary.sha256` with `0o600` permissions).
- **Local Threat Model:** Binary SHA-256 pinning and permission checks protect against accidental/unverified binary execution and group/world-writable tampering; a same-UID attacker who can modify files owned by the current user already has full control over the Node plugin process itself (so same-UID filesystem TOCTOU is outside the local threat model).
- **Known Limitations:**
  - LM Studio's bottom-right UI ring tracks the visible transcript and cannot be mutated in place; use `/rescue` to open a clean session.
  - Without an explicit `/scope <name>` or LM Studio Working Directory, scope falls back to the first substantive user prompt (or `chat-ephemeral` with a warning on trivial greetings).
  - Live `KV ~%` and `~tok/s` during prefill are parsed from today's latest rotated LM Studio server log and are approximate under concurrent workloads.

---

## Development & Verification

```bash
npm ci
npm run verify-versions
npm run typecheck
npm test
npm run trust-rust   # optional: pin your locally built Rust binary
npm run bench
```

License: [MIT](LICENSE)
