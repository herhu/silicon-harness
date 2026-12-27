# Silicon Harness v3.0.1 — Reproducible Held-Out & Security Benchmarks

Reproduce anytime with `npm run bench` (or `npm run bench:ci` in GitHub Actions).

- **Generated:** 2026-12-27T16:19:29.581Z
- **Environment:** Node v26.11.1 on `darwin/arm64` (10 CPUs)

---

## Part A — CI-Reproducible Security, Held-Out & Daemon Benchmarks

### 1. Public Adversarial Bypass Corpus (`security/bypass-corpus.json` + Live Symlink Probes)

| Suite | Result |
| :--- | :--- |
| Adversarial cases denied (dotless `//localhost`, any-scheme no-`//`, 3x encoding, HTML entities, compound actions, missing `workspaceRoot`, symlinks, secrets) | **58/58** |
| Workspace-confined read-only calls allowed | **6/6** |

### 2. Independent Held-Out Loop Traces (`benchmarks/held_out_traces.json`)

| Metric | Score |
| :--- | :--- |
| Precision | **100%** (TP=5, FP=0) |
| Recall | **100%** (FN=0, TN=5) |

### 3. Held-Out Compaction & Needle Semantic Retention (Exact `cl100k_base` BPE Tokenizer)

| Metric | Measured |
| :--- | :--- |
| Exact BPE tokens before → after | **45,844 → 5,584 tok (-87.8%)** |
| TS fallback latency | **2 ms** |
| Objective + tail needle retention | **Objective=YES · Needles=3/3** |
| Exact non-double-counted message accounting | `pruned=36`, `summarized=0`, `dropped=0` |

### 4. SHA-256-Verified Rust Tokio Daemon IPC & Measured Parallelism

| Metric | Measured |
| :--- | :--- |
| Daemon RPC p50 (100 warm calls) | **0.13 ms** |
| Daemon RPC p95 | **0.219 ms** |
| Daemon RPC p99 | **0.925 ms** |
| Measured sequential 5 × `sleep 0.20` | **1095.4 ms** |
| Measured parallel 5 × `sleep 0.20` | **237.9 ms** (**4.6×** measured speedup) |

---

## Part B — External Local Hardware Study (Not Executed in CI)

Live Apple Silicon M5 32 GB `llama.cpp` KV-cache ablations are published separately with raw JSON in [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).
