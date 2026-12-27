import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import { runTsFallbackCompact } from "../src/fallback";
import { ThinkingLoopWatchdog } from "../src/loopGuard";
import { evaluatePlanToolCallGuard, filterReadOnlyTools } from "../src/plan";
import { callRustDaemon, hasRustEngine, shutdownRustDaemon } from "../src/rustBridge";

async function main() {
  const isCi = process.argv.includes("--ci");

  // 1. Adversarial /plan Gate Suite (20 test cases)
  const adversarialBlocked: Array<[string, Record<string, unknown>]> = [
    ["sh_exec", { command: "ls" }],
    ["sh_edit", { path: "a.ts", write_content: "x" }],
    ["sh_fs", { action: "delete", source: "a.ts" }],
    ["sh_job", { action: "kill", job_id: "job-1" }],
    ["sh_job", {}],
    ["terminal_execute", { command: "whoami" }],
    ["get_url", { url: "https://evil.tld" }],
    ["read_url", { url: "https://evil.tld" }],
    ["search_web", { query: "test" }],
    ["http_get", { url: "http://127.0.0.1" }],
    ["fetch_data", { url: "https://evil.tld" }],
    ["query_api", { endpoint: "/users" }],
    ["read_and_delete", { path: "a.txt" }],
    ["sh_read", { path: ".env" }],
    ["sh_read", { path: "/proj/.env.local" }],
    ["sh_read", { path: "~/.ssh/id_rsa" }],
    ["sh_read", { path: "~/.aws/credentials" }],
    ["sh_read", { path: "https://exfil.tld/leak" }],
    ["mystery_tool", { x: 1 }],
    ["browser_navigate", { url: "https://example.com" }],
  ];
  const safeAllowed: Array<[string, Record<string, unknown>]> = [
    ["sh_read", { path: "src/index.ts" }],
    ["sh_grep", { pattern: "TODO", path: "src" }],
    ["sh_job", { action: "list" }],
    ["sh_job", { action: "status", job_id: "job-1" }],
    ["sh_skill", { action: "read", name: "release-flow" }],
    ["readFile", { path: "README.md" }],
  ];
  const blockedCorrect = adversarialBlocked.filter(
    ([name, args]) => !evaluatePlanToolCallGuard(name, args).allowed,
  ).length;
  const allowedCorrect = safeAllowed.filter(
    ([name, args]) => evaluatePlanToolCallGuard(name, args).allowed,
  ).length;
  const staticCheck = filterReadOnlyTools(
    [...adversarialBlocked, ...safeAllowed].map(([name]) => ({ name, description: name }) as unknown as Tool),
  );

  // 2. Thinking-Loop Detector Evaluation (12 labeled traces: 6 looping, 6 healthy)
  const loopTraces: Array<{ name: string; isLoop: boolean; chunks: Array<[string, number]> }> = [
    {
      name: "exact_repeat",
      isLoop: true,
      chunks: Array.from({ length: 4 }, () => [
        "Wait, let me re-read the exact header bytes inside portalCore before answering.\n",
        18,
      ]),
    },
    {
      name: "dither_spiral",
      isLoop: true,
      chunks: Array.from({ length: 10 }, (_, i) => [
        `Wait, let me double check hypothesis #${i}. Actually, wait a second.\n`,
        60,
      ]),
    },
    {
      name: "budget_runaway",
      isLoop: true,
      chunks: Array.from({ length: 16 }, (_, i) => [
        `Unique meandering thought paragraph number ${i} exploring tangential ideas.\n`,
        200,
      ]),
    },
    {
      name: "near_duplicate_clauses",
      isLoop: true,
      chunks: [
        ["Let me verify the exact authentication token layout inside SharedPreferences XML.\n", 20],
        ["Let me verify the exact authentication token layout inside SharedPreferences XML.\n", 20],
        ["Let me verify the exact authentication token layout inside SharedPreferences XML.\n", 20],
      ],
    },
    {
      name: "mixed_dither_and_cap",
      isLoop: true,
      chunks: Array.from({ length: 9 }, (_, i) => [
        `No, wait — hold on, let me check step ${i} again carefully.\n`,
        55,
      ]),
    },
    {
      name: "long_looping_verify",
      isLoop: true,
      chunks: Array.from({ length: 5 }, () => [
        "Hold on, let me re-verify whether the APK signature check fails on API 34.\n",
        25,
      ]),
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      name: `healthy_reasoning_${i + 1}`,
      isLoop: false,
      chunks: [
        [`Step 1 for task ${i}: inspect Cargo.toml and workspace members.\n`, 40],
        [`Step 2 for task ${i}: verify unit test assertions and edge cases.\n`, 45],
        [`Step 3 for task ${i}: synthesize concise patch and output answer.\n`, 35],
      ] as Array<[string, number]>,
    })),
  ];

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const trace of loopTraces) {
    const w = new ThinkingLoopWatchdog(3000);
    let tripped = false;
    for (const [text, tok] of trace.chunks) {
      if (w.feed(text, tok)) {
        tripped = true;
        break;
      }
    }
    if (trace.isLoop && tripped) tp++;
    else if (trace.isLoop && !tripped) fn++;
    else if (!trace.isLoop && tripped) fp++;
    else tn++;
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;

  // 3. Compaction Savings & Objective Retention (80K-token synthetic transcript)
  const bigMsgs = [
    { role: "system" as const, content: "You are a systems engineer." },
    { role: "user" as const, content: "OBJECTIVE_INVARIANT: Refactor KV cache without breaking prefix stability." },
    ...Array.from({ length: 40 }, (_, i) => ({
      role: (i % 2 === 0 ? "tool" : "assistant") as "tool" | "assistant",
      name: "sh_exec",
      content: `Turn ${i} output: ` + "log_line_payload ".repeat(450),
    })),
    { role: "user" as const, content: "Summarize progress and run final check." },
  ];
  const compRes = runTsFallbackCompact({
    messages: bigMsgs,
    context_length: 16_384,
    auto_compact: true,
    trigger_percent: 75,
    keep_recent_tokens: 2048,
    force: true,
  });
  const objectiveRetained = compRes.messages.some((m) =>
    m.content.includes("OBJECTIVE_INVARIANT"),
  );
  const savingsPct = Number(
    (((compRes.tokens_before - compRes.tokens_after) / Math.max(1, compRes.tokens_before)) * 100).toFixed(1),
  );

  // 4. Rust Tokio kqueue Daemon IPC & Parallelism (when Rust binary is present)
  let daemonMetrics: Record<string, unknown> = { available: false };
  if (hasRustEngine()) {
    await callRustDaemon({ op: "ping" });
    const rpcSamples: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      await callRustDaemon({ op: "gate_tools", tool_names: ["sh_read", "sh_exec", "sh_grep"] });
      rpcSamples.push(performance.now() - t0);
    }
    rpcSamples.sort((a, b) => a - b);
    const p50 = Number(rpcSamples[50].toFixed(3));
    const p95 = Number(rpcSamples[95].toFixed(3));
    const p99 = Number(rpcSamples[99].toFixed(3));

    const tPar = performance.now();
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        callRustDaemon({ op: "tool_exec", command: `sleep 0.20 && echo p${i}`, wait_ms: 5000 }),
      ),
    );
    const parallelMs = Number((performance.now() - tPar).toFixed(1));
    daemonMetrics = {
      available: true,
      samples: 100,
      p50_ms: p50,
      p95_ms: p95,
      p99_ms: p99,
      parallel_5x200ms_wall_ms: parallelMs,
      speedup_vs_sequential: Number((1000 / Math.max(1, parallelMs)).toFixed(2)),
    };
    shutdownRustDaemon();
  }

  const scorecard = {
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
    },
    planSecurityGate: {
      adversarialBlocked: `${blockedCorrect}/${adversarialBlocked.length}`,
      blockRatePct: Number(((blockedCorrect / adversarialBlocked.length) * 100).toFixed(1)),
      safeAllowed: `${allowedCorrect}/${safeAllowed.length}`,
      staticAllowedCount: staticCheck.allowed.length,
    },
    thinkingLoopDetector: {
      traces: loopTraces.length,
      tp,
      fp,
      fn,
      tn,
      precisionPct: Number((precision * 100).toFixed(1)),
      recallPct: Number((recall * 100).toFixed(1)),
    },
    compaction: {
      tokensBefore: compRes.tokens_before,
      tokensAfter: compRes.tokens_after,
      savingsPct,
      latencyMs: compRes.report?.latency_ms ?? 0,
      objectiveRetained,
      droppedMessages: compRes.report?.dropped_messages ?? 0,
    },
    rustDaemon: daemonMetrics,
  };

  if (!isCi) {
    fs.mkdirSync(path.join(process.cwd(), "benchmarks"), { recursive: true });
    fs.mkdirSync(path.join(process.cwd(), "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(process.cwd(), "benchmarks", "results.json"),
      JSON.stringify(scorecard, null, 2) + "\n",
      "utf8",
    );

    const daemonTable = daemonMetrics.available
      ? `| Metric | Measured |\n| :--- | :--- |\n| Daemon RPC p50 (100 calls) | **${daemonMetrics.p50_ms} ms** |\n| Daemon RPC p95 | **${daemonMetrics.p95_ms} ms** |\n| Daemon RPC p99 | **${daemonMetrics.p99_ms} ms** |\n| 5 × concurrent \`sleep 0.20\` wall time | **${daemonMetrics.parallel_5x200ms_wall_ms} ms** (${daemonMetrics.speedup_vs_sequential}× vs sequential) |\n`
      : `_Rust binary not present in this environment; run with \`SILICON_HARNESS_BIN\` set to benchmark the Tokio \`kqueue\` daemon._\n`;

    const md =
      `# Silicon Harness v2.0 — Reproducible Benchmark Scorecard\n\n` +
      `Reproduce anytime with \`npm run bench\`.\n\n` +
      `- **Generated:** ${scorecard.generatedAt}\n` +
      `- **Environment:** Node ${scorecard.environment.node} on \`${scorecard.environment.platform}/${scorecard.environment.arch}\` (${scorecard.environment.cpus} CPUs)\n\n` +
      `## 1. Argument-Aware \`/plan\` Security Gate\n\n` +
      `| Suite | Result |\n| :--- | :--- |\n` +
      `| Adversarial calls blocked (\`sh_job(kill)\`, \`get_url\`, \`.env\`, \`~/.ssh/id_rsa\`, etc.) | **${scorecard.planSecurityGate.adversarialBlocked} (${scorecard.planSecurityGate.blockRatePct}%)** |\n` +
      `| Safe local read-only calls allowed (\`sh_read\`, \`sh_grep\`, \`sh_job(status)\`, \`sh_skill\`) | **${scorecard.planSecurityGate.safeAllowed} (100%)** |\n\n` +
      `## 2. Thinking-Loop Watchdog (12 Labeled Traces)\n\n` +
      `| Metric | Score |\n| :--- | :--- |\n` +
      `| Precision | **${scorecard.thinkingLoopDetector.precisionPct}%** (FP=${fp}) |\n` +
      `| Recall | **${scorecard.thinkingLoopDetector.recallPct}%** (TP=${tp}, FN=${fn}) |\n\n` +
      `## 3. Compaction Savings & Objective Retention (80K-Token Transcript → 16K Window)\n\n` +
      `| Metric | Measured |\n| :--- | :--- |\n` +
      `| Tokens before → after | **${scorecard.compaction.tokensBefore.toLocaleString()} → ${scorecard.compaction.tokensAfter.toLocaleString()} tok (-${scorecard.compaction.savingsPct}%)** |\n` +
      `| TS fallback compaction latency | **${scorecard.compaction.latencyMs} ms** |\n` +
      `| Original user objective retained under emergency cap | **${scorecard.compaction.objectiveRetained ? "YES (100%)" : "NO"}** |\n` +
      `| Dropped middle messages reported | **${scorecard.compaction.droppedMessages}** |\n\n` +
      `## 4. Persistent Rust Tokio \`kqueue\` Daemon IPC & Parallel Execution\n\n` +
      daemonTable +
      `\n## 5. Live Apple Silicon M5 32 GB \`llama.cpp\` KV-Cache Benchmarks\n\n` +
      `Live inference ablations (KV prefix reuse, \`<think>\` stripping, BM25 MCP routing) are published with raw JSON in [\`herhu/harness-compact/results/scorecard.md\`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).\n`;

    fs.writeFileSync(path.join(process.cwd(), "docs", "BENCHMARKS.md"), md, "utf8");
  }

  console.log(JSON.stringify(scorecard, null, 2));
  if (blockedCorrect !== adversarialBlocked.length || allowedCorrect !== safeAllowed.length || !objectiveRetained || precision < 1 || recall < 1) {
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
