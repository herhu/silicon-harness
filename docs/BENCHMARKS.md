# Silicon Harness v2.1.0 — Reproducible Regression Benchmarks

Reproduce anytime with `npm run bench` (or `npm run bench:ci` in GitHub Actions).

- **Generated:** 2026-12-27T14:32:54.690Z
- **Environment:** Node v26.11.1 on `darwin/arm64` (10 CPUs)

---

## Part A — CI-Reproducible Offline & Daemon Regression Suite

### 1. Strict Capability + Realpath `/plan` Security Regression (32 adversarial + 6 safe cases)

| Regression Suite | Result |
| :--- | :--- |
| Adversarial cases blocked (`getHTTPData`, `view_page`, `list_remote_files`, `mcp__ops__job(kill)`, encoded URLs, symlink escapes, `.env`, `~/.kube/config`, etc.) | **32/32** |
| Workspace-confined read-only native calls allowed (`sh_read`, `sh_grep`, `sh_job(list/status)`, `sh_skill`) | **6/6** |

### 2. Thinking-Loop Detector Regression (18 Labeled Synthetic Traces)

| Metric | Score |
| :--- | :--- |
| Precision (incl. short-heading & below-threshold negative controls) | **100%** (TP=9, FP=0) |
| Recall | **100%** (FN=0, TN=9) |

### 3. Offline Compaction Regression (Heuristic `chars/4` Estimator — Synthetic 42-Message Transcript → 16K Window)

_Note: Offline CI tests run without a live LLM tokenizer and therefore report heuristic `chars/4` estimates; live LM Studio turns use the model tokenizer and engine `promptTokensCount`._

| Metric | Measured |
| :--- | :--- |
| Estimated tokens before → after | **76,888 → 10,777 tok (-86%)** |
| TS fallback latency | **1 ms** |
| Original user objective retained | **YES** |
| Message accounting | `pruned=59`, `summarized=0`, `dropped=0` |

### 4. SHA-256-Verified Rust Tokio Daemon IPC & Measured Parallelism

| Metric | Measured |
| :--- | :--- |
| Daemon RPC p50 (100 warm calls) | **0.075 ms** |
| Daemon RPC p95 | **0.121 ms** |
| Daemon RPC p99 | **0.311 ms** |
| Measured sequential 5 × `sleep 0.20` | **1084.9 ms** |
| Measured parallel 5 × `sleep 0.20` | **217.4 ms** (**4.99×** measured speedup) |

---

## Part B — External Local Hardware Study (Not Executed in CI)

Live Apple Silicon M5 32 GB `llama.cpp` KV-cache ablations (cold prefill vs. prefix reuse, `<think>` stripping, and BM25 MCP routing) require a local GPU model and are published separately with raw JSON in [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).
