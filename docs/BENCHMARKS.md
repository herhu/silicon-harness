# Silicon Harness v2.0 — Reproducible Benchmark Scorecard

Reproduce anytime with `npm run bench`.

- **Generated:** 2026-12-27T14:02:29.657Z
- **Environment:** Node v26.11.1 on `darwin/arm64` (10 CPUs)

## 1. Argument-Aware `/plan` Security Gate

| Suite | Result |
| :--- | :--- |
| Adversarial calls blocked (`sh_job(kill)`, `get_url`, `.env`, `~/.ssh/id_rsa`, etc.) | **20/20 (100%)** |
| Safe local read-only calls allowed (`sh_read`, `sh_grep`, `sh_job(status)`, `sh_skill`) | **6/6 (100%)** |

## 2. Thinking-Loop Watchdog (12 Labeled Traces)

| Metric | Score |
| :--- | :--- |
| Precision | **100%** (FP=0) |
| Recall | **100%** (TP=6, FN=0) |

## 3. Compaction Savings & Objective Retention (80K-Token Transcript → 16K Window)

| Metric | Measured |
| :--- | :--- |
| Tokens before → after | **76,888 → 10,777 tok (-86%)** |
| TS fallback compaction latency | **1 ms** |
| Original user objective retained under emergency cap | **YES (100%)** |
| Dropped middle messages reported | **0** |

## 4. Persistent Rust Tokio `kqueue` Daemon IPC & Parallel Execution

| Metric | Measured |
| :--- | :--- |
| Daemon RPC p50 (100 calls) | **4.414 ms** |
| Daemon RPC p95 | **4.946 ms** |
| Daemon RPC p99 | **5.736 ms** |
| 5 × concurrent `sleep 0.20` wall time | **240.3 ms** (4.16× vs sequential) |

## 5. Live Apple Silicon M5 32 GB `llama.cpp` KV-Cache Benchmarks

Live inference ablations (KV prefix reuse, `<think>` stripping, BM25 MCP routing) are published with raw JSON in [`herhu/harness-compact/results/scorecard.md`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).
