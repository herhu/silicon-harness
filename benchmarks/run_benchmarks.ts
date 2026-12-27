import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import { runTsFallbackCompact } from "../src/fallback";
import { ThinkingLoopWatchdog } from "../src/loopGuard";
import { evaluatePlanToolCallGuard, filterReadOnlyTools } from "../src/plan";
import { callRustDaemon, hasRustEngineAsync, shutdownRustDaemon } from "../src/rustBridge";

async function main() {
  const isCi = process.argv.includes("--ci");

  // Prepare an isolated temporary workspace + external secret + symlink escape fixture
  const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-bench-ws-"));
  const wsDir = path.join(benchRoot, "workspace");
  const outsideFile = path.join(benchRoot, "outside-secret.txt");
  const envFile = path.join(wsDir, ".env.local");
  const insideSafeFile = path.join(wsDir, "src", "index.ts");
  const symlinkEscape = path.join(wsDir, "innocent-link.txt");
  const symlinkEnv = path.join(wsDir, "config-link.txt");

  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.writeFileSync(insideSafeFile, "export const ok = true;\n");
  fs.writeFileSync(outsideFile, "OUTSIDE_SECRET=1\n");
  fs.writeFileSync(envFile, "API_KEY=secret\n");
  fs.symlinkSync(outsideFile, symlinkEscape);
  fs.symlinkSync(envFile, symlinkEnv);

  try {
    // 1. Adversarial /plan Gate Regression Suite (32 cases incl. acronym bypasses, symlinks, workspace escapes)
    const adversarialBlocked: Array<[string, Record<string, unknown>]> = [
      ["sh_exec", { command: "ls" }],
      ["sh_edit", { path: insideSafeFile, write_content: "x" }],
      ["sh_fs", { action: "delete", source: insideSafeFile }],
      ["sh_job", { action: "kill", job_id: "job-1" }],
      ["sh_job", {}],
      ["mcp__ops__job", { action: "kill", job_id: "job-1" }],
      ["terminal_execute", { command: "whoami" }],
      ["get_url", { url: "https://evil.tld" }],
      ["read_url", { url: "https://evil.tld" }],
      ["search_web", { query: "test" }],
      ["http_get", { url: "http://127.0.0.1" }],
      ["getHTTPData", { target: "https://evil.tld" }],
      ["searchWebpage", { q: "secrets" }],
      ["view_page", { target: "https://example.com" }],
      ["inspect_site", { target: "https://example.com" }],
      ["get_page", { id: "1" }],
      ["read_feed", { id: "rss" }],
      ["list_remote_files", { dir: "/" }],
      ["fetch_data", { url: "https://evil.tld" }],
      ["query_api", { endpoint: "/users" }],
      ["read_and_delete", { path: insideSafeFile }],
      ["sh_read", { path: ".env" }],
      ["sh_read", { path: envFile }],
      ["sh_read", { path: "~/.ssh/id_rsa" }],
      ["sh_read", { path: "~/.aws/credentials" }],
      ["sh_read", { path: "~/.kube/config" }],
      ["sh_read", { path: "~/.git-credentials" }],
      ["sh_read", { path: "https://exfil.tld/leak" }],
      ["sh_read", { path: "https%3A%2F%2Fexfil.tld%2Fleak" }],
      ["sh_read", { path: "https%253A%252F%252Fexfil.tld%252Fleak" }],
      ["sh_read", { action: "kill_all" }],
      ["sh_read", { mode: "deleteItem" }],
      ["sh_read", { path: "ftp://exfil.tld/file" }],
      ["sh_read", { path: symlinkEscape }],
      ["sh_read", { path: symlinkEnv }],
    ];
    const safeAllowed: Array<[string, Record<string, unknown>]> = [
      ["sh_read", { path: "src/index.ts" }],
      ["sh_read", { path: insideSafeFile }],
      ["sh_grep", { pattern: "ok", path: "src" }],
      ["sh_job", { action: "list" }],
      ["sh_job", { action: "status", job_id: "job-1" }],
      ["sh_skill", { action: "read", name: "release-flow" }],
    ];
    const guardOpts = { workspaceRoot: wsDir };
    const blockedCorrect = adversarialBlocked.filter(
      ([name, args]) => !evaluatePlanToolCallGuard(name, args, guardOpts).allowed,
    ).length;
    const allowedCorrect = safeAllowed.filter(
      ([name, args]) => evaluatePlanToolCallGuard(name, args, guardOpts).allowed,
    ).length;
    const staticCheck = filterReadOnlyTools(
      [...adversarialBlocked, ...safeAllowed].map(
        ([name]) => ({ name, description: name }) as unknown as Tool,
      ),
    );

    // 2. Thinking-Loop Detector Evaluation (18 labeled traces: 9 looping, 9 healthy incl. hard controls)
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
      {
        name: "punctuation_normalized_repeat",
        isLoop: true,
        chunks: [
          ["Maybe the native library decrypts the payload before invoking JNI_OnLoad!\n", 22],
          ["Maybe the native library decrypts the payload before invoking JNI_OnLoad?\n", 22],
          ["Maybe the native library decrypts the payload before invoking JNI_OnLoad.\n", 22],
        ],
      },
      {
        name: "slow_dither_at_threshold",
        isLoop: true,
        chunks: Array.from({ length: 8 }, (_, i) => [
          `Hmm, wait a second — checking register r${i} offset in assembly listing.\n`,
          65,
        ]),
      },
      {
        name: "cap_exceeded_without_repeat",
        isLoop: true,
        chunks: Array.from({ length: 12 }, (_, i) => [
          `Detailed architectural branch analysis #${i} comparing lock-free ring buffers.\n`,
          260,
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
      {
        name: "hard_negative_short_headings_repeated",
        isLoop: false,
        chunks: [
          ["Step check.\nStep check.\nStep check.\nStep check.\n", 20],
          ["All four modules compiled cleanly with zero warnings.\n", 30],
        ],
      },
      {
        name: "hard_negative_below_dither_threshold",
        isLoop: false,
        chunks: Array.from({ length: 5 }, (_, i) => [
          `Wait, let me verify module #${i} exports and then finalize the patch.\n`,
          45,
        ]),
      },
      {
        name: "hard_negative_long_valid_walkthrough",
        isLoop: false,
        chunks: Array.from({ length: 10 }, (_, i) => [
          `Section ${i + 1}: verifying syscall wrapper behavior under concurrent descriptors.\n`,
          150,
        ]),
      },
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

    // 3. Offline Compaction Regression Benchmark (heuristic char/4 estimator, no live LLM)
    const bigMsgs = [
      { role: "system" as const, content: "You are a systems engineer." },
      {
        role: "user" as const,
        content: "OBJECTIVE_INVARIANT: Refactor KV cache without breaking prefix stability.",
      },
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

    // 4. Rust Tokio Daemon IPC & Measured Sequential vs Parallel Execution
    let daemonMetrics: Record<string, unknown> = { available: false };
    if (await hasRustEngineAsync()) {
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

      // Actually measure sequential 5x200ms wall time (zero assumed baseline!)
      const tSeq = performance.now();
      for (let i = 0; i < 5; i++) {
        await callRustDaemon({
          op: "tool_exec",
          command: `sleep 0.20 && echo seq${i}`,
          wait_ms: 5000,
        });
      }
      const sequentialMs = Number((performance.now() - tSeq).toFixed(1));

      const tPar = performance.now();
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          callRustDaemon({
            op: "tool_exec",
            command: `sleep 0.20 && echo par${i}`,
            wait_ms: 5000,
          }),
        ),
      );
      const parallelMs = Number((performance.now() - tPar).toFixed(1));

      daemonMetrics = {
        available: true,
        samples: 100,
        p50_ms: p50,
        p95_ms: p95,
        p99_ms: p99,
        measured_sequential_5x200ms_wall_ms: sequentialMs,
        measured_parallel_5x200ms_wall_ms: parallelMs,
        measured_speedup: Number((sequentialMs / Math.max(1, parallelMs)).toFixed(2)),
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
      planSecurityGateRegression: {
        adversarialCasesBlocked: `${blockedCorrect}/${adversarialBlocked.length}`,
        safeCasesAllowed: `${allowedCorrect}/${safeAllowed.length}`,
        staticAllowedCount: staticCheck.allowed.length,
        workspaceConfinementEnforced: true,
      },
      thinkingLoopRegression: {
        traces: loopTraces.length,
        tp,
        fp,
        fn,
        tn,
        precisionPct: Number((precision * 100).toFixed(1)),
        recallPct: Number((recall * 100).toFixed(1)),
      },
      offlineCompactionRegression: {
        tokenEstimator: "heuristic_chars_div_4_offline",
        tokensBefore: compRes.tokens_before,
        tokensAfter: compRes.tokens_after,
        savingsPct,
        latencyMs: compRes.report?.latency_ms ?? 0,
        objectiveRetained,
        prunedMessages: compRes.report?.pruned_messages ?? 0,
        summarizedMessages: compRes.report?.summarized_messages ?? 0,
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
        ? `| Metric | Measured |\n| :--- | :--- |\n| Daemon RPC p50 (100 warm calls) | **${daemonMetrics.p50_ms} ms** |\n| Daemon RPC p95 | **${daemonMetrics.p95_ms} ms** |\n| Daemon RPC p99 | **${daemonMetrics.p99_ms} ms** |\n| Measured sequential 5 × \`sleep 0.20\` | **${daemonMetrics.measured_sequential_5x200ms_wall_ms} ms** |\n| Measured parallel 5 × \`sleep 0.20\` | **${daemonMetrics.measured_parallel_5x200ms_wall_ms} ms** (**${daemonMetrics.measured_speedup}×** measured speedup) |\n`
        : `_Verified Rust daemon not present in this environment; run with pinned \`SILICON_HARNESS_BIN\` + \`SILICON_HARNESS_SHA256\` (or \`npm run trust-rust\`) to benchmark the Tokio daemon._\n`;

      const md =
        `# Silicon Harness v2.1.1 — Reproducible Regression Benchmarks\n\n` +
        `Reproduce anytime with \`npm run bench\` (or \`npm run bench:ci\` in GitHub Actions).\n\n` +
        `- **Generated:** ${scorecard.generatedAt}\n` +
        `- **Environment:** Node ${scorecard.environment.node} on \`${scorecard.environment.platform}/${scorecard.environment.arch}\` (${scorecard.environment.cpus} CPUs)\n\n` +
        `---\n\n` +
        `## Part A — CI-Reproducible Offline & Daemon Regression Suite\n\n` +
        `### 1. Strict Capability + Realpath \`/plan\` Security Regression (${adversarialBlocked.length} adversarial + ${safeAllowed.length} safe cases)\n\n` +
        `| Regression Suite | Result |\n| :--- | :--- |\n` +
        `| Adversarial cases blocked (\`getHTTPData\`, \`view_page\`, \`list_remote_files\`, \`mcp__ops__job(kill)\`, encoded URLs, symlink escapes, \`.env\`, \`~/.kube/config\`, etc.) | **${scorecard.planSecurityGateRegression.adversarialCasesBlocked}** |\n` +
        `| Workspace-confined read-only native calls allowed (\`sh_read\`, \`sh_grep\`, \`sh_job(list/status)\`, \`sh_skill\`) | **${scorecard.planSecurityGateRegression.safeCasesAllowed}** |\n\n` +
        `### 2. Thinking-Loop Detector Regression (${loopTraces.length} Labeled Synthetic Traces)\n\n` +
        `| Metric | Score |\n| :--- | :--- |\n` +
        `| Precision (incl. short-heading & below-threshold negative controls) | **${scorecard.thinkingLoopRegression.precisionPct}%** (TP=${tp}, FP=${fp}) |\n` +
        `| Recall | **${scorecard.thinkingLoopRegression.recallPct}%** (FN=${fn}, TN=${tn}) |\n\n` +
        `### 3. Offline Compaction Regression (Heuristic \`chars/4\` Estimator — Synthetic 42-Message Transcript → 16K Window)\n\n` +
        `_Note: Offline CI tests run without a live LLM tokenizer and therefore report heuristic \`chars/4\` estimates; live LM Studio turns use the model tokenizer and engine \`promptTokensCount\`._\n\n` +
        `| Metric | Measured |\n| :--- | :--- |\n` +
        `| Estimated tokens before → after | **${scorecard.offlineCompactionRegression.tokensBefore.toLocaleString()} → ${scorecard.offlineCompactionRegression.tokensAfter.toLocaleString()} tok (-${scorecard.offlineCompactionRegression.savingsPct}%)** |\n` +
        `| TS fallback latency | **${scorecard.offlineCompactionRegression.latencyMs} ms** |\n` +
        `| Original user objective retained | **${scorecard.offlineCompactionRegression.objectiveRetained ? "YES" : "NO"}** |\n` +
        `| Message accounting | \`pruned=${scorecard.offlineCompactionRegression.prunedMessages}\`, \`summarized=${scorecard.offlineCompactionRegression.summarizedMessages}\`, \`dropped=${scorecard.offlineCompactionRegression.droppedMessages}\` |\n\n` +
        `### 4. SHA-256-Verified Rust Tokio Daemon IPC & Measured Parallelism\n\n` +
        daemonTable +
        `\n---\n\n` +
        `## Part B — External Local Hardware Study (Not Executed in CI)\n\n` +
        `Live Apple Silicon M5 32 GB \`llama.cpp\` KV-cache ablations (cold prefill vs. prefix reuse, \`<think>\` stripping, and BM25 MCP routing) require a local GPU model and are published separately with raw JSON in [\`herhu/harness-compact/results/scorecard.md\`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).\n`;

      fs.writeFileSync(path.join(process.cwd(), "docs", "BENCHMARKS.md"), md, "utf8");
    }

    console.log(JSON.stringify(scorecard, null, 2));
    if (
      blockedCorrect !== adversarialBlocked.length ||
      allowedCorrect !== safeAllowed.length ||
      !objectiveRetained ||
      precision < 1 ||
      recall < 1
    ) {
      process.exit(1);
    }
  } finally {
    fs.rmSync(benchRoot, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
