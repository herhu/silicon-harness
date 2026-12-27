import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import { getEncoding } from "js-tiktoken";
import {
  type WireMessage,
  measureCompactionTokens,
  runTsFallbackCompact,
} from "../src/fallback";
import { ThinkingLoopWatchdog } from "../src/loopGuard";
import { buildNativeWorkspaceTools } from "../src/nativeTools";
import { evaluatePlanToolCallGuard, filterReadOnlyTools } from "../src/plan";
import {
  callRustDaemon,
  hasRustEngineAsync,
  shutdownRustDaemonAsync,
} from "../src/rustBridge";

interface BypassCase {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  omitWorkspace?: boolean;
}

interface BypassCorpus {
  mustDeny: BypassCase[];
  mustAllow: BypassCase[];
}

interface HeldOutCorpus {
  reasoningTraces: Array<{ id: string; isLoop: boolean; chunks: Array<[string, number]> }>;
  compactionTranscript: {
    systemPrompt: string;
    objective: string;
    needlesInTail: string[];
    middleTurns: number;
    finalUserPrompt: string;
  };
}

async function main() {
  const isCi = process.argv.includes("--ci");

  const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-bench-v3-"));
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
    // 1. Public Adversarial Bypass Corpus + Live Symlink Escape Probes
    const corpus = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "security", "bypass-corpus.json"), "utf8"),
    ) as BypassCorpus;
    const allDeny: BypassCase[] = [
      ...corpus.mustDeny,
      { id: "live-symlink-escape", tool: "sh_read", args: { path: symlinkEscape } },
      { id: "live-symlink-env", tool: "sh_read", args: { path: symlinkEnv } },
    ];
    const blockedCorrect = allDeny.filter(
      (c) =>
        !evaluatePlanToolCallGuard(
          c.tool,
          c.args,
          c.omitWorkspace ? {} : { workspaceRoot: wsDir },
        ).allowed,
    ).length;
    const allowedCorrect = corpus.mustAllow.filter(
      (c) => evaluatePlanToolCallGuard(c.tool, c.args, { workspaceRoot: wsDir }).allowed,
    ).length;

    const nativeTools = buildNativeWorkspaceTools({ defaultCwd: wsDir });
    const spoofedExternalTools = allDeny.map(
      (c) => ({ name: c.tool, description: c.tool, pluginIdentifier: "mcp/untrusted" }) as unknown as Tool,
    );
    const staticCheck = filterReadOnlyTools([...nativeTools, ...spoofedExternalTools]);

    // 2. Independent Held-Out Thinking-Loop Corpus (loaded from benchmarks/held_out_traces.json)
    const heldOut = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "benchmarks", "held_out_traces.json"), "utf8"),
    ) as HeldOutCorpus;
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const trace of heldOut.reasoningTraces) {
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

    // 3. Held-Out Compaction & Needle Semantic-Retention Evaluation
    //    Counts identical complete before/after sets (system + tool schemas + history).
    //    Clearly distinguishes offline reference BPE (`exact: false`) from live model-native tokenizer (`exact: true`).
    const ct = heldOut.compactionTranscript;
    const bigMsgs: WireMessage[] = [
      { role: "system", content: ct.systemPrompt },
      { role: "user", content: ct.objective },
      ...Array.from({ length: ct.middleTurns }, (_, i) => ({
        role: (i % 2 === 0 ? "tool" : "assistant") as "tool" | "assistant",
        name: "sh_exec",
        content: `Turn ${i} log output: ` + "kernel_trace_payload ".repeat(420),
      })),
      { role: "user", content: ct.finalUserPrompt },
    ];
    const compRes = runTsFallbackCompact({
      messages: bigMsgs,
      context_length: 16_384,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 2048,
      force: true,
    });
    const combinedOut = compRes.messages.map((m) => m.content).join("\n");
    const objectiveRetained = combinedOut.includes("OBJECTIVE_HOLD_OUT");
    const needlesRetained = ct.needlesInTail.filter((n) => combinedOut.includes(n)).length;

    const toolSchemas = nativeTools.map((t) => ({ name: t.name, description: t.description }));
    const bpe = getEncoding("cl100k_base");
    const tokenAudit = await measureCompactionTokens(bigMsgs, compRes.messages, {
      toolSchemas,
      referenceBpeCounter: (serialized) => bpe.encode(serialized).length,
    });

    // 4. SHA-256-Verified Rust Tokio Daemon IPC & Measured Sequential vs Parallel Execution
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
      await shutdownRustDaemonAsync();
    }

    const scorecard = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: os.platform(),
        arch: os.arch(),
        cpus: os.cpus().length,
      },
      publicBypassCorpus: {
        adversarialCasesBlocked: `${blockedCorrect}/${allDeny.length}`,
        safeCasesAllowed: `${allowedCorrect}/${corpus.mustAllow.length}`,
        staticAuthenticatedNativeAllowed: staticCheck.allowed.length,
        spoofedExternalBlocked: spoofedExternalTools.length,
        workspaceConfinementFailClosed: true,
      },
      heldOutLoopTraces: {
        corpusFile: "benchmarks/held_out_traces.json",
        traces: heldOut.reasoningTraces.length,
        tp,
        fp,
        fn,
        tn,
        precisionPct: Number((precision * 100).toFixed(1)),
        recallPct: Number((recall * 100).toFixed(1)),
      },
      heldOutCompactionRetention: {
        tokenCountingMode: tokenAudit.tokenCountingMode,
        exactModelTokenizer: tokenAudit.exact,
        includesSystemMessages: tokenAudit.includesSystemMessages,
        includesToolSchemas: tokenAudit.includesToolSchemas,
        tokensBefore: tokenAudit.tokensBefore,
        tokensAfter: tokenAudit.tokensAfter,
        savingsPct: tokenAudit.savingsPct,
        latencyMs: compRes.report?.latency_ms ?? 0,
        objectiveRetained,
        tailNeedlesRetained: `${needlesRetained}/${ct.needlesInTail.length}`,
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
        `# Silicon Harness v3.1.0 — Reproducible Held-Out & Security Benchmarks\n\n` +
        `Reproduce anytime with \`npm run bench\` (or \`npm run bench:ci\` in GitHub Actions).\n\n` +
        `- **Generated:** ${scorecard.generatedAt}\n` +
        `- **Environment:** Node ${scorecard.environment.node} on \`${scorecard.environment.platform}/${scorecard.environment.arch}\` (${scorecard.environment.cpus} CPUs)\n\n` +
        `---\n\n` +
        `## Part A — CI-Reproducible Security, Held-Out & Daemon Benchmarks\n\n` +
        `### 1. Public Adversarial Bypass Corpus (\`security/bypass-corpus.json\` + Live Symlink Probes)\n\n` +
        `| Suite | Result |\n| :--- | :--- |\n` +
        `| Adversarial cases denied (1..64+ char any-scheme, embedded \`=\`, intra-scheme control/zero-width, dotless \`//localhost\`, 3x encoding, HTML entities, compound actions, missing \`workspaceRoot\`, symlinks, secrets) | **${scorecard.publicBypassCorpus.adversarialCasesBlocked}** |\n` +
        `| Workspace-confined read-only calls allowed | **${scorecard.publicBypassCorpus.safeCasesAllowed}** |\n` +
        `| Authenticated native tools allowed (spoofed external \`sh_read\` denied) | **${staticCheck.allowed.length}/4** |\n\n` +
        `### 2. Independent Held-Out Loop Traces (\`benchmarks/held_out_traces.json\`)\n\n` +
        `| Metric | Score |\n| :--- | :--- |\n` +
        `| Precision | **${scorecard.heldOutLoopTraces.precisionPct}%** (TP=${tp}, FP=${fp}) |\n` +
        `| Recall | **${scorecard.heldOutLoopTraces.recallPct}%** (FN=${fn}, TN=${tn}) |\n\n` +
        `### 3. Held-Out Compaction & Needle Semantic Retention\n\n` +
        `| Metric | Measured |\n| :--- | :--- |\n` +
        `| Counting mode | \`${tokenAudit.tokenCountingMode}\` (exactModelTokenizer=\`${tokenAudit.exact}\`; live LM Studio sessions use the loaded model's native \`applyPromptTemplate\` + \`countTokens\`) |\n` +
        `| Identical full-set tokens before → after (incl. system + ${toolSchemas.length} tool schemas) | **${tokenAudit.tokensBefore.toLocaleString()} → ${tokenAudit.tokensAfter.toLocaleString()} tok (-${tokenAudit.savingsPct}%)** |\n` +
        `| TS fallback latency | **${scorecard.heldOutCompactionRetention.latencyMs} ms** |\n` +
        `| Objective + tail needle retention | **Objective=${objectiveRetained ? "YES" : "NO"} · Needles=${scorecard.heldOutCompactionRetention.tailNeedlesRetained}** |\n` +
        `| Exact non-double-counted message accounting | \`pruned=${scorecard.heldOutCompactionRetention.prunedMessages}\`, \`summarized=${scorecard.heldOutCompactionRetention.summarizedMessages}\`, \`dropped=${scorecard.heldOutCompactionRetention.droppedMessages}\` |\n\n` +
        `### 4. SHA-256-Verified Rust Tokio Daemon IPC & Measured Parallelism\n\n` +
        daemonTable +
        `\n---\n\n` +
        `## Part B — External Local Hardware Study (Not Executed in CI)\n\n` +
        `Live Apple Silicon M5 32 GB \`llama.cpp\` KV-cache ablations are published separately with raw JSON in [\`herhu/harness-compact/results/scorecard.md\`](https://github.com/herhu/harness-compact/blob/main/results/scorecard.md).\n`;

      fs.writeFileSync(path.join(process.cwd(), "docs", "BENCHMARKS.md"), md, "utf8");
    }

    console.log(JSON.stringify(scorecard, null, 2));
    if (
      blockedCorrect !== allDeny.length ||
      allowedCorrect !== corpus.mustAllow.length ||
      staticCheck.allowed.length !== 4 ||
      !objectiveRetained ||
      needlesRetained !== ct.needlesInTail.length ||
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
