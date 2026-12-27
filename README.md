# Silicon Harness `v3.0.0` (`hernanhumana/silicon-harness`)

> **LM Studio agents loop, forget corrections, leak secrets, mutate files during planning, and stall at 100% context.**
> Silicon Harness `v3.0.0` implements **Proof-Carrying Plan Execution (PCPE v1.0)**: capability + MCP schema-hash gating, OS-level read-only sandboxing, pre-context secret-content redaction, tamper-evident hash-chained policy audit receipts, collision-resistant scoping with per-chat global revocation, prompt-injection skill quarantine, and a fail-closed SHA-256-pinned Rust Tokio daemon.

> Want *only* lightweight context compaction? See our focused sibling plugin: [`hernanhumana/silicon-compact`](https://lmstudio.ai/hernanhumana/silicon-compact).

---

## Architecture & Verifiable Guarantees (`v3.0.0`)

1. **Proof-Carrying Plan Execution & Capability + Schema-Hash Gating (`src/capabilities.ts`, `src/plan.ts`, `spec/SILICON_HARNESS_SPEC_v1.md`)**
   - **Capability-Based Static Gate:** Every tool is classified into explicit capabilities (`read_workspace`, `write_workspace`, `process_exec`, `process_control`, `network`, `skill_read`, `unknown`). Unknown tools fail closed. External MCP tools can ONLY be opted into `/plan` by **`<toolName>@<sha256>`** pinned to `pluginIdentifier + description + parametersJsonSchema` (view hashes via `/plan hashes`) — any silent MCP schema drift automatically fails closed.
   - **Fixpoint URL/Path Guard & Fail-Closed `workspaceRoot`:** Repeatedly decodes percent-encoding, HTML entities, and backslashes to fixpoint, blocking protocol-relative (`//host`) and any-scheme URLs (`http:`, `ftp:`, `ws:`, `ssh:`, `file:`, `javascript:`, `data:`, `gopher:`, `ldap:`, etc.) under *any* key. Path-reading tools (`sh_read`, `sh_grep`) **require** an active LM Studio Working Directory (`workspaceRoot`) in `/plan` mode and fail closed when absent.
   - **OS-Level Sandbox (`crates/core/src/sandbox.rs`):** macOS Seatbelt (`/usr/bin/sandbox-exec`) and Linux Bubblewrap (`/usr/bin/bwrap`) kernel-enforced read-only, no-network profiles (tested live on macOS proving workspace read succeeds while writes and outside-workspace reads return `Operation not permitted`).
2. **Pre-Context Secret-Content Redaction (`src/redact.ts`, `crates/core/src/redact.rs`)**
   - Goes beyond filename filtering (`sh_grep` skips `.env`/secret files) by scanning **actual tool output content** in BOTH Rust and TypeScript for PEM private keys, AWS keys, GitHub PATs, API tokens (`sk-...`), JWTs, credentialed DB URIs, and secret assignments — replacing them with deterministic `[REDACTED:<kind>:sha256:<8hex>]` before entering LLM context.
3. **Tamper-Evident Hash-Chained Policy Audit Log (`src/audit.ts`, `crates/core/src/audit.rs`)**
   - Every `/plan` decision (`ALLOW`/`DENY`), secret redaction, and policy change appends a hash-chained JSONL entry (`prevHash -> entryHash`) under `~/.silicon-harness/audit/<scopeId>.audit.jsonl`. Run `/audit verify` anytime to cryptographically detect even a single-byte tamper.
4. **State Integrity: Collision-Resistant `/scope`, Provenance, Quarantine & Rollback (`src/scope.ts`, `src/learn.ts`)**
   - Resolves scope via: (1) explicit `/scope <name>`, (2) unique LM Studio `<createdAtMs>.conversation.json` multi-turn match (`lms-<id>`), (3) `workspaceRoot + substantive prompt`, (4) `chat-ephemeral` warning.
   - Global rules/skills are visibly provenance-tagged (`[global]`), support `[expires: YYYY-MM-DD]` and contradiction detection (`Always X` vs `Never X`), and can be revoked per chat via `/learn mute-global` / `/learn unmute-global`.
   - Skills enforce write-path `lstat` symlink refusal, hard quotas (`50` skills / `100` rules / `16 KB` skill / `64 KB` plan), and automatic prompt-injection quarantine (`skills/.quarantine/`).
   - Legacy migrations record `.migration-manifest.json` with clean `rollbackLegacyMigration()`.
5. **Supply Chain & Least-Privilege Rust Tokio Daemon (`src/rustBridge.ts`, `rust-engine.lock.json`, `.github/workflows/ci.yml`)**
   - Fail-closed SHA-256 verification (supports `SILICON_HARNESS_SHA256`, published `rust-engine.lock.json` `releaseDigests`, or `npm run trust-rust`), POSIX owner/permission/parent-dir checks, least-privilege env scrubbing (strips `*_SECRET*`/`*_TOKEN*`/`*_KEY*`/`AWS_*`/`GITHUB_*`), chunk-safe `StringDecoder("utf8")`, drained 4 KB `stderr` ring, awaited `stdin` backpressure drain, and PGID-killing `op: "cancel"` verified in live E2E.
   - All GitHub Actions are **40-char commit-SHA pinned** on pinned `ubuntu-24.04` and pinned `rust-toolchain.toml` (`1.92.0`), with CycloneDX SBOM (`npm run sbom`), SLSA build provenance (`herhu/harness-compact/.github/workflows/release.yml`), 53-case public bypass corpus (`security/bypass-corpus.json`), Rust `proptest` fuzzing, PCPE v1 conformance suite (`npm run conformance`), held-out evaluation traces (`benchmarks/held_out_traces.json`), and line coverage gate (`npm run test:coverage`).

---

## Benchmarks, Conformance & Open Spec

- **Open Specification & Conformance Suite:** [`spec/SILICON_HARNESS_SPEC_v1.md`](spec/SILICON_HARNESS_SPEC_v1.md) — run `npm run conformance`.
- **Public Bypass Corpus:** [`security/bypass-corpus.json`](security/bypass-corpus.json) (53 adversarial + 6 safe cases).
- **Held-Out Regression & Daemon Benchmarks:** [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) + [`benchmarks/results.json`](benchmarks/results.json) + [`benchmarks/held_out_traces.json`](benchmarks/held_out_traces.json).
- **External Local Apple M5 Hardware Study (non-CI):** [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).

---

## Slash Commands

| Command | Mode / Cost | Description |
| :--- | :--- | :--- |
| `/help` | `0` tok | Show full command palette, scope ID, and scope source. |
| `/scope [name]` | `0` tok | Inspect active scope/workspace or pin an explicit scope ID. |
| `/plan <goal>` | Read-Only (`DRAFT`) | Capability + schema-pinned blueprint (requires `workspaceRoot`, fail-closed). |
| `/plan show\|scope\|hashes` | `0` tok | Show plan, list scopes, or print `<tool>@<sha256>` digests for connected MCP tools. |
| `/plan approve` / `/approve` | `0` tok | Unlock execution tools for this chat while keeping the plan pinned. |
| `/plan clear` | `0` tok | Clear this chat's plan and return to normal mode. |
| `/audit [verify]` | `0` tok | Cryptographically verify the hash-chained policy audit log for this chat. |
| `/learn` | 1 LLM call | Extract a reviewable scoped Rules & Skills proposal. |
| `/learn [--global] <rule>` | `0` LLM calls | Save a rule immediately (scoped by default; `--global` for all chats). |
| `/learn save [--global]` | `0` tok | Persist pending rules & skills (injection-quarantined & quota-checked). |
| `/learn mute-global\|unmute-global` | `0` tok | Revoke or restore global rules & skills for this chat. |
| `/learn list\|remove\|clear` | `0` tok | Inspect or prune scoped or `--global` rules & skills. |
| `/skill <name\|list>` | `0` tok | Load a 16 KB bounded skill body (also via `sh_skill` tool). |
| `/compact [--deep]` | `0` or 1 LLM call | Prune old tool bloat (or summarize deeply) with exact non-double-counted accounting. |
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
