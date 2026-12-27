# Proof-Carrying Plan Execution (PCPE) & Verifiable Policy Receipts — Open Specification `v1.0`

**Status:** Reference Implementation Published (`herhu/silicon-harness` `v3.0.0` + `herhu/harness-compact` `v3.0.0`)
**Target Runtimes:** LM Studio, `llama.cpp`, Ollama, vLLM, and any tool-calling local/cloud agent harness.

---

## 1. Motivation

Local and cloud LLM agents routinely fail along four predictable axes:
1. **Plan-Mode Escape:** Regex-only tool filters allow acronym/naming bypasses, external URL egress, symlink escapes, or mutating action parameters.
2. **Silent MCP Schema Drift:** External MCP servers can change a tool's parameter schema or description after approval without invalidating the allowlist.
3. **Context Secret Leakage:** Filename-only blocks fail when secrets appear inside non-`.env` files, shell stdout, or logs.
4. **Unverifiable Policy Enforcement:** Users have no cryptographic proof that plan-mode guards actually ran or were not silently bypassed during recovery turns.

**PCPE v1** defines four runtime-agnostic, testable invariants that any compliant harness MUST enforce and verify via the standalone Conformance Suite (`spec/conformance_runner.mjs`).

---

## 2. Mandatory Invariants

### PCPE-1: Capability-First & Schema-Pinned Tool Gating
- Every tool MUST be classified into explicit capabilities (`read_workspace`, `write_workspace`, `process_exec`, `process_control`, `network`, `skill_read`, `unknown`).
- In read-only Plan Mode, `unknown` capabilities MUST be denied fail-closed.
- External MCP tools opted into Plan Mode MUST be pinned by `<toolName>@<sha256-prefix>` (>= 12 hex chars) computed over canonical JSON of `{ name, pluginIdentifier, description, schema }`. Any schema mutation invalidates the pin automatically.

### PCPE-2: Fixpoint Argument, Realpath & Workspace Confinement
- All string arguments MUST be decoded to fixpoint (percent-decoding + HTML entity + slash normalization) and denied if matching protocol-relative (`//host`) or any-scheme URLs (`[a-z][a-z0-9+.-]*:`).
- Path-reading tools in Plan Mode MUST require an explicit `workspaceRoot` and **fail closed** when `workspaceRoot` is absent.
- Path arguments MUST be canonicalized (`realpath`) to reject symlinks targeting sensitive paths or escaping `workspaceRoot`.

### PCPE-3: Pre-Context Secret-Content Redaction
- Tool outputs MUST be scanned for high-confidence secret patterns (PEM private keys, cloud access keys, PATs, API bearer keys, JWTs, credentialed DB URIs, secret assignments) and scrubbed to deterministic `[REDACTED:<kind>:sha256:<8hex>]` placeholders **before** entering LLM context.

### PCPE-4: Tamper-Evident Hash-Chained Policy Audit Receipts
- Every policy decision (`ALLOW`, `DENY`, `REDACTED`, `INFO`) MUST append a canonical JSONL record to `<stateRoot>/audit/<scopeId>.audit.jsonl` with:
  ```json
  {
    "seq": 0,
    "timestamp": "2026-12-27T00:00:00.000Z",
    "scopeId": "chat-example",
    "event": "plan_guard",
    "tool": "sh_read",
    "capability": "read_workspace",
    "verdict": "ALLOW",
    "reason": "allowed",
    "redactions": 0,
    "prevHash": "0000000000000000000000000000000000000000000000000000000000000000",
    "entryHash": "<sha256-of-alphabetically-sorted-canonical-json-without-entryHash>"
  }
  ```
- Any single-byte modification, deletion, or reordering MUST cause `verifyAuditChain()` to return `valid: false` with the exact `brokenAtSeq`.

---

## 3. Running the Conformance Suite

```bash
npm run conformance
```

External harnesses implementing PCPE v1 can adapt `spec/conformance_runner.mjs` against their own policy guard, redactor, and audit verifier.
