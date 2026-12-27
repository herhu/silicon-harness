# Silicon Harness `v3.1.0` (`hernanhumana/silicon-harness`)

> **LM Studio agents loop, forget corrections, leak secrets, mutate files during planning, and stall at 100% context.**
> Silicon Harness `v3.1.0` implements **Proof-Carrying Plan Execution (PCPE v1.0)**: unforgeable capability branding + MCP schema-hash gating, any-scheme/control-char URL evasion blocking, pre-context secret-content redaction, tamper-evident hash-chained policy audit receipts, collision-free turn-stable UUIDv4 scoping with per-rule global provenance & individual revocation, full ancestor-symlink & quota skill confinement, and a fail-closed SHA-256-pinned Rust Tokio daemon.

> Want *only* lightweight context compaction? See our focused sibling plugin: [`hernanhumana/silicon-compact`](https://lmstudio.ai/hernanhumana/silicon-compact).

---

## Architecture & Verifiable Guarantees (`v3.1.0`)

1. **Proof-Carrying Plan Execution & Unforgeable Capability + Schema-Hash Gating (`src/capabilities.ts`, `src/plan.ts`, `spec/SILICON_HARNESS_SPEC_v1.md`)**
   - **Unforgeable Native Branding:** Genuine Silicon Harness native tools (`sh_read`, `sh_grep`, `sh_skill`, `sh_job`) carry a module-private runtime `Symbol` brand. An external MCP tool spoofing `sh_read` is classified as `unknown` and denied fail-closed. External MCP tools can ONLY be opted into `/plan` via **`<toolName>@<sha256>`** pinned to `pluginIdentifier + description + parametersJsonSchema` (`/plan hashes`).
   - **Any-Scheme / Control-Char Fixpoint URL Guard & Universal Fail-Closed `workspaceRoot`:** Repeatedly decodes percent-encoding, HTML entities, and backslashes to fixpoint and strips ASCII control chars (`\x00-\x1F`, `\x7F` incl. `\t`, `\r`, `\n`) and zero-width/bidi characters (`\u200B-\u200F`, `\uFEFF`, `\u00AD`), blocking **any-length** RFC 3986 URI schemes (`1..∞` chars, with or without `//`, including embedded `x=mailto:...`) and dotless protocol-relative hosts (`//localhost/admin`, `x=//localhost`) under *any* argument key. Verified against 66-case public bypass corpus + 396+ TS property/fuzz assertions + Rust `proptest`. All path/external tools (including schema-pinned MCP tools; only `sh_skill` and `sh_job` exempt) fail closed when `workspaceRoot` is absent.
   - **OS-Level Sandbox (`herhu/harness-compact/crates/core/src/sandbox.rs`):** macOS Seatbelt (`/usr/bin/sandbox-exec`) and Linux Bubblewrap (`/usr/bin/bwrap`) kernel-enforced read-only, no-network profiles.
2. **Pre-Context Secret-Content Redaction (`src/redact.ts`, `crates/core/src/redact.rs`)**
   - Scans actual tool output content in BOTH Rust and TypeScript for PEM private keys, AWS keys, GitHub PATs, API tokens (`sk-...`), JWTs, credentialed DB URIs, and secret assignments — replacing them with deterministic `[REDACTED:<kind>:sha256:<8hex>]` before entering LLM context.
3. **Tamper-Evident Hash-Chained Policy Audit Log (`src/audit.ts`, `crates/core/src/audit.rs`)**
   - Every `/plan` decision (`ALLOW`/`DENY`), secret redaction, and policy change appends a hash-chained JSONL entry (`prevHash -> entryHash`) under `~/.silicon-harness/audit/<scopeId>.audit.jsonl`. Run `/audit verify` anytime to detect even a single-byte tamper.
4. **State Integrity: Collision-Free Turn-Stable UUIDv4 Scoping, Real Global Provenance & Full Skill Confinement (`src/scope.ts`, `src/learn.ts`)**
   - Resolves scope via: (1) explicit `/scope <name>` persisted on disk across restarts (`~/.silicon-harness/scopes/pins.json`), (2) full-turn-sequence LM Studio `.conversation.json` match (`lms-<id>`), (3) **persistent UUIDv4 Session Lineage Registry** (`sess-<uuid>`) guaranteeing identical scope ID from Turn 1 to Turn N and distinct UUIDs whenever two identical-opener chats diverge.
   - Global rules are stored in a structured ledger (`~/.silicon-harness/memory/global-rules.json`) with **128-bit UUIDv4 IDs (`g-<uuid>`)**, originating scope, chat, loaded model, and full ISO-8601 timestamps. Identical rule text from different origins keeps distinct UUIDs; revoking one rule via `/learn revoke-global <id|N>` never affects another origin's rule.
   - Skills enforce full ancestor-to-target `lstat` symlink refusal (`stateRoot`, `skillsDir`, `.quarantine`, target, backup), clamped descriptions (`<= 300 chars`), body/count quotas (`16 KB` / `50` skills), bounded `.quarantine/` (`<= 32 files / 128 KB`) and backup (`<= 32 files / 256 KB`) quotas, and prompt-injection quarantine.
5. **Honest Model-Tokenizer Compaction Accounting (`src/fallback.ts`, `src/handler.ts`)**
   - `measureCompactionTokens` counts identical complete before/after sets (including system messages and active tool schemas) and sets `exact: true` **strictly** when the loaded model's native tokenizer (`applyPromptTemplate` + `countTokens`) succeeds on both sets. Offline CI reference BPE (`cl100k_base`) and heuristic fallback are explicitly marked `exact: false`.
6. **Supply Chain & Least-Privilege Rust Tokio Daemon (`src/rustBridge.ts`, `rust-engine.lock.json`, `.github/workflows/`)**
   - Fail-closed SHA-256 verification against dual-OS SLSA release digests (`darwin-arm64` + `linux-x64` in `rust-engine.lock.json`), least-privilege env scrubbing, awaited `stdin` backpressure drain on writes, compacts, and `op: "cancel"` frames, and non-vacuous live daemon cancel E2E proving OS child PID termination.
   - All GitHub Actions are **40-char commit-SHA pinned** on dual-OS (`ubuntu-24.04` + `macos-15`) with exact pinned Node (`22.14.0`) and Rust (`1.92.0`), CycloneDX SBOM (`npm run sbom`), SLSA build provenance releases on both `herhu/harness-compact` and `herhu/silicon-harness`, PCPE v1.0 conformance (`npm run conformance`), and `>= 70%` coverage gate (`npm run test:coverage`).

---

## Benchmarks, Conformance & Open Spec

- **Open Specification & Conformance Suite:** [`spec/SILICON_HARNESS_SPEC_v1.md`](spec/SILICON_HARNESS_SPEC_v1.md) — run `npm run conformance`.
- **Public Bypass Corpus:** [`security/bypass-corpus.json`](security/bypass-corpus.json) (64 adversarial + 6 safe cases + live symlink probes).
- **Held-Out Regression & Daemon Benchmarks:** [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) + [`benchmarks/results.json`](benchmarks/results.json) + [`benchmarks/held_out_traces.json`](benchmarks/held_out_traces.json).
- **External Local Apple M5 Hardware Study (non-CI):** [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).

---

## Slash Commands

| Command | Mode / Cost | Description |
| :--- | :--- | :--- |
| `/help` | `0` tok | Show full command palette, scope ID, and scope source. |
| `/scope [name\|unpin]` | `0` tok | Inspect active scope/workspace, persist an explicit scope pin across restarts, or unpin. |
| `/plan <goal>` | Read-Only (`DRAFT`) | Capability + schema-pinned blueprint (requires `workspaceRoot`, fail-closed). |
| `/plan show\|scope\|hashes` | `0` tok | Show plan, list scopes, or print `<tool>@<sha256>` digests for connected MCP tools. |
| `/plan approve` / `/approve` | `0` tok | Unlock execution tools for this chat while keeping the plan pinned. |
| `/plan clear` | `0` tok | Clear this chat's plan and return to normal mode. |
| `/audit [verify]` | `0` tok | Cryptographically verify the hash-chained policy audit log for this chat. |
| `/learn` | 1 LLM call | Extract a reviewable scoped Rules & Skills proposal. |
| `/learn [--global] <rule>` | `0` LLM calls | Save a rule immediately (scoped by default; `--global` records UUID + full provenance). |
| `/learn save [--global]` | `0` tok | Persist pending rules & skills (injection-quarantined & quota-checked). |
| `/learn revoke-global\|restore-global <id\|N>` | `0` tok | Revoke or restore an individual global rule UUID for this chat without affecting other origins. |
| `/learn mute-global\|unmute-global` | `0` tok | Revoke or restore all global rules & skills for this chat. |
| `/learn list\|remove\|clear` | `0` tok | Inspect or prune scoped or `--global` rules & skills. |
| `/skill <name\|list>` | `0` tok | Load a 16 KB bounded skill body (also via `sh_skill` tool). |
| `/compact [--deep]` | `0` or 1 LLM call | Prune old tool bloat (or summarize deeply) with consistent full-set token accounting. |
| `/rescue [--deep]` | `0` or 1 LLM call | Write a content-matched `.conversation.json` session to reset a 100% UI context ring. |
| `/fast <prompt>` / `/deep <prompt>` | Per-turn | Force `FAST_EXEC` or `DEEP_REASON` thinking cap for this turn. |
| `/status` | `0` tok | Show scope, workspace, OS sandbox, audit chain head, plan, memory & loop guard status. |

---

## Development & Verification

```bash
npm ci
npm run verify-versions
npm run typecheck
npm run sbom
npm run test:coverage
npm run conformance
npm run trust-rust   # pin locally built Rust binary
npm run bench
```

License: [MIT](LICENSE)
