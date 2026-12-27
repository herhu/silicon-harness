import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Tool } from "@lmstudio/sdk";
import { selectAdaptivePhase } from "../src/adaptiveMode";
import { runTsFallbackCompact, stripReasoningMarkers } from "../src/fallback";
import {
  addRule,
  clearAllRules,
  getRulesFilePath,
  injectLearnedMemory,
  listLearnedSkills,
  loadPendingProposal,
  loadRules,
  parseLearnExtraction,
  readLearnedSkill,
  removeRuleByIndex,
  saveLearnedSkill,
  savePendingProposal,
} from "../src/learn";
import { ThinkingLoopWatchdog, formatToolResultForUi, wrapToolsForResilience } from "../src/loopGuard";
import {
  approveActivePlan,
  clearActivePlan,
  evaluatePlanToolCallGuard,
  filterReadOnlyTools,
  injectPinnedPlan,
  loadActivePlan,
  saveActivePlan,
} from "../src/plan";
import {
  EXPECTED_DAEMON_PROTOCOL,
  callRustDaemon,
  hasRustEngine,
  resolveRustBinPath,
  shutdownRustDaemon,
  verifyRustBinarySecurity,
} from "../src/rustBridge";
import { computeChatScopeId, listScopedPlanIds } from "../src/scope";

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-harness-v2-test-"));

before(() => {
  process.env.SILICON_HARNESS_HOME = TEST_HOME;
});

after(() => {
  shutdownRustDaemon();
  delete process.env.SILICON_HARNESS_HOME;
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

describe("Argument-aware /plan security gate (Layer 1 + Layer 2)", () => {
  const mkTool = (name: string): Tool => ({ name, description: name } as unknown as Tool);

  it("static filter allows local read-only tools and blocks mutating, network, and unknown tools", () => {
    const tools = [
      mkTool("read_file"),
      mkTool("readFile"),
      mkTool("sh_read"),
      mkTool("sh_grep"),
      mkTool("sh_job"),
      mkTool("sh_skill"),
      mkTool("inspect_macho"),
      mkTool("get_url"),
      mkTool("read_url"),
      mkTool("search_web"),
      mkTool("http_get"),
      mkTool("fetch_url"),
      mkTool("query_api"),
      mkTool("read_and_delete"),
      mkTool("sh_exec"),
      mkTool("sh_edit"),
      mkTool("sh_fs"),
      mkTool("terminal_execute"),
      mkTool("mystery_tool"),
    ];
    const { allowed, blockedNames } = filterReadOnlyTools(tools);
    const allowedSet = new Set(allowed.map((t) => t.name));

    for (const okName of [
      "read_file",
      "readFile",
      "sh_read",
      "sh_grep",
      "sh_job",
      "sh_skill",
      "inspect_macho",
    ]) {
      assert.ok(allowedSet.has(okName), `Expected ${okName} to be allowed`);
    }
    for (const blocked of [
      "get_url",
      "read_url",
      "search_web",
      "http_get",
      "fetch_url",
      "query_api",
      "read_and_delete",
      "sh_exec",
      "sh_edit",
      "sh_fs",
      "terminal_execute",
      "mystery_tool",
    ]) {
      assert.ok(blockedNames.includes(blocked), `Expected ${blocked} to be blocked`);
    }
  });

  it("runtime guardToolCall blocks sh_job(kill), external URLs, and credential paths", () => {
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "list" }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "status", job_id: "j1" }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "tail", job_id: "j1" }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "kill", job_id: "j1" }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_job", {}).allowed, false);

    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "src/index.ts" }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_skill", { action: "read", name: "deploy" }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: ".env" }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "/app/.env.production" }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "~/.ssh/id_rsa" }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "~/.aws/credentials" }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "https://example.com/x" }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("get_url", { url: "https://example.com" }).allowed, false);
  });
});

describe("Per-chat scoped state isolation (/plan & /learn)", () => {
  it("computes deterministic chat scope IDs ignoring slash commands", () => {
    const s1 = computeChatScopeId([
      { role: "user", content: "/status" },
      { role: "user", content: "Audit the Rust KV cache engine" },
    ]);
    const s2 = computeChatScopeId([
      { role: "user", content: "Audit   the   Rust KV cache engine" },
      { role: "assistant", content: "Sure" },
    ]);
    const s3 = computeChatScopeId([{ role: "user", content: "Build a React navbar" }]);
    assert.equal(s1, s2);
    assert.notEqual(s1, s3);
    assert.ok(s1.startsWith("chat-"));
  });

  it("isolates draft/approved plans, pending proposals, and scoped rules across chats", () => {
    const scopeA = "chat-projectA";
    const scopeB = "chat-projectB";
    clearActivePlan(scopeA);
    clearActivePlan(scopeB);
    clearAllRules(scopeA, false);
    clearAllRules(scopeB, false);
    clearAllRules(undefined, true);

    saveActivePlan("Task A", "## Goal\nTask A", "draft", scopeA);
    assert.equal(loadActivePlan(scopeA)?.status, "draft");
    assert.equal(loadActivePlan(scopeB), undefined);

    approveActivePlan(scopeA);
    assert.equal(loadActivePlan(scopeA)?.status, "approved");
    assert.ok(listScopedPlanIds().some((p) => p.scopeId === scopeA));

    addRule("Use Cargo workspace", scopeA, false);
    addRule("Always be concise", undefined, true);
    assert.deepEqual(loadRules(scopeA, false), ["Use Cargo workspace"]);
    assert.deepEqual(loadRules(scopeB, false), []);
    assert.deepEqual(loadRules(undefined, true), ["Always be concise"]);

    savePendingProposal(
      { proposedAt: "2026-01-01", rules: ["A-only"], skills: [], rawMarkdown: "## Rules\n- A-only" },
      scopeA,
    );
    assert.ok(loadPendingProposal(scopeA));
    assert.equal(loadPendingProposal(scopeB), undefined);

    const memA = injectLearnedMemory([{ role: "user", content: "hi" }], scopeA);
    const memB = injectLearnedMemory([{ role: "user", content: "hi" }], scopeB);
    assert.ok(memA.messages[0].content.includes("Use Cargo workspace"));
    assert.ok(memA.messages[0].content.includes("Always be concise"));
    assert.ok(!memB.messages[0].content.includes("Use Cargo workspace"));
    assert.ok(memB.messages[0].content.includes("Always be concise"));

    const composed = injectPinnedPlan(memA.messages, loadActivePlan(scopeA));
    const sys = composed[0].content;
    assert.ok(sys.indexOf("[LEARNED GLOBAL RULES") < sys.indexOf("[LEARNED PROJECT/CHAT RULES"));
    assert.ok(sys.indexOf("[LEARNED PROJECT/CHAT RULES") < sys.indexOf("[PINNED IMPLEMENTATION PLAN"));
  });

  it("preserves manual comments in rules.md and warns on 6,000-char KV budget overflow", () => {
    const scope = "chat-notes-test";
    const file = getRulesFilePath(scope, false);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# My Custom Notes\nKeep this manual comment intact.\n\n- First rule\n");

    addRule("Second rule", scope, false);
    const rawAfter = fs.readFileSync(file, "utf8");
    assert.ok(rawAfter.includes("Keep this manual comment intact."));
    assert.ok(rawAfter.includes("- First rule"));
    assert.ok(rawAfter.includes("- Second rule"));

    // Exceed 6,000-char cap and confirm truncation flag is returned for UI warning
    for (let i = 0; i < 45; i++) {
      addRule(`Rule #${i}: ${"detail ".repeat(25)}`, scope, false);
    }
    const injected = injectLearnedMemory([{ role: "user", content: "go" }], scope);
    assert.equal(injected.truncated, true);
    assert.ok(injected.messages[0].content.includes("omitted trailing entries"));
    clearAllRules(scope, false);
  });
});

describe("Progressive skill loading (sh_skill) & backups", () => {
  it("loads full skill bodies on demand, creates .bak on overwrite, and blocks traversal", () => {
    const s1 = saveLearnedSkill("release-flow", "Publish plugin", "1. Run npm test\n2. Run lms push");
    assert.equal(s1.backupPath, undefined);

    const s2 = saveLearnedSkill("release-flow", "Publish v2", "1. Run typecheck\n2. Run npm test\n3. Push");
    assert.ok(s2.backupPath && fs.existsSync(s2.backupPath));

    const loaded = readLearnedSkill("release-flow");
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.ok(loaded.body.includes("1. Run typecheck"));
    }

    // Backups should not clutter skill index
    const listed = listLearnedSkills();
    assert.equal(listed.filter((x) => x.slug === "release-flow").length, 1);

    // Non-existent / traversal attempt returns ok: false
    const bad = readLearnedSkill("../../etc/passwd");
    assert.equal(bad.ok, false);
  });
});

describe("ThinkingLoopWatchdog & tool resilience", () => {
  it("detects phrase repetition, dithering spirals, token caps, and preserves head+tail excerpt", () => {
    const w1 = new ThinkingLoopWatchdog(3000);
    const repeated = "Wait, let me check the portalCode inside DomainCache again carefully.\n";
    w1.feed(repeated, 15);
    w1.feed(repeated, 15);
    assert.equal(w1.feed(repeated, 15)?.reason, "phrase_repetition");

    const w2 = new ThinkingLoopWatchdog(3000);
    let t2 = null;
    for (let i = 0; i < 10 && !t2; i++) {
      t2 = w2.feed(`Wait, let me reconsider angle #${i}. Actually, wait.\n`, 60);
    }
    assert.equal(t2?.reason, "dithering_spiral");

    const w3 = new ThinkingLoopWatchdog(500);
    assert.equal(w3.feed("Long unique reasoning step.\n", 510)?.reason, "token_budget");

    const w4 = new ThinkingLoopWatchdog(10000);
    w4.feed("HEAD_MARKER " + "x".repeat(1800) + " TAIL_MARKER\n", 450);
    const ex = w4.extractUsefulExcerpt(400);
    assert.ok(ex.includes("HEAD_MARKER") && ex.includes("TAIL_MARKER"));
  });

  it("unwraps MCP JSON and catches -32001 timeouts + identical tool loops", async () => {
    const nested = JSON.stringify([
      { type: "text", text: JSON.stringify({ exit_code: 0, stdout: "ok\nline2" }) },
    ]);
    assert.equal(formatToolResultForUi(nested), "exit_code: 0\nok\nline2");

    const fakeCtl = {
      abortSignal: { aborted: false },
      createStatus: () => ({ setState: () => {} }),
    } as never;
    const wrapped = wrapToolsForResilience(
      [
        {
          name: "sh_exec",
          description: "exec",
          implementation: async (p: Record<string, unknown>) => {
            if (p.timeout) throw new Error("MCP error -32001: Request timed out");
            return "ok";
          },
        } as unknown as Tool,
      ],
      fakeCtl,
      3,
    );
    const impl = (
      wrapped[0] as unknown as {
        implementation: (p: Record<string, unknown>, c: unknown) => Promise<string>;
      }
    ).implementation;
    const timeoutRes = JSON.parse(await impl({ timeout: true }, {}));
    assert.equal(timeoutRes.ok, false);
    assert.ok(timeoutRes.error.includes("-32001"));

    await impl({ command: "ls" }, {});
    await impl({ command: "ls" }, {});
    const loopRes = JSON.parse(await impl({ command: "ls" }, {}));
    assert.equal(loopRes.ok, false);
    assert.ok(loopRes.error.includes("Loop guard"));
  });
});

describe("Compaction objective preservation & adaptive routing", () => {
  it("preserves original user objective and reports dropped_messages under emergency overflow", () => {
    const messages = [
      { role: "system" as const, content: "System instructions." },
      { role: "user" as const, content: "ORIGINAL_OBJECTIVE_NEEDLE: Migrate auth to Ed25519" },
      ...Array.from({ length: 30 }, (_, i) => ({
        role: (i % 2 === 0 ? "assistant" : "tool") as "assistant" | "tool",
        content: `Middle turn #${i}: ` + "x".repeat(1200),
      })),
      { role: "user" as const, content: "Latest status check" },
    ];
    const res = runTsFallbackCompact({
      messages,
      context_length: 4096,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 512,
      force: true,
    });
    assert.equal(res.report?.used_emergency_rescue, true);
    assert.ok((res.report?.dropped_messages ?? 0) > 0);
    assert.ok(
      res.messages.some((m) => m.content.includes("ORIGINAL_OBJECTIVE_NEEDLE")),
      "Original user objective must survive emergency compaction!",
    );
    assert.equal(res.messages[res.messages.length - 1].content, "Latest status check");
  });

  it("strips reasoning markers, parses /learn extraction, and routes /fast & /deep", () => {
    assert.equal(
      stripReasoningMarkers(
        "<think>a</think>x__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_ff01__Final",
      ),
      "Final",
    );
    const parsed = parseLearnExtraction("## Rules\n- Keep CI green\n- None.");
    assert.deepEqual(parsed.rules, ["Keep CI green"]);

    assert.equal(selectAdaptivePhase("run it", 3000).phase, "fast_exec");
    assert.equal(selectAdaptivePhase("Prove this theorem", 3000).phase, "deep_reason");
    assert.equal(
      selectAdaptivePhase("continue", 3000, { forcePhase: "deep_reason" }).phase,
      "deep_reason",
    );
    assert.equal(removeRuleByIndex(99, "chat-empty", false).remaining, 0);
  });
});

describe("Rust binary security verification & live daemon E2E", () => {
  it("rejects world-writable binaries and SHA-256 mismatches", () => {
    const fakeBin = path.join(TEST_HOME, "fake-bin");
    fs.writeFileSync(fakeBin, "#!/bin/sh\necho hi\n");
    fs.chmodSync(fakeBin, 0o777);
    const resWritable = verifyRustBinarySecurity(fakeBin);
    assert.equal(resWritable.ok, false);
    assert.equal(resWritable.reason, "refused_world_writable_binary");

    fs.chmodSync(fakeBin, 0o755);
    const realHash = crypto.createHash("sha256").update(fs.readFileSync(fakeBin)).digest("hex");
    process.env.SILICON_HARNESS_SHA256 = "0".repeat(64);
    assert.equal(verifyRustBinarySecurity(fakeBin).ok, false);

    process.env.SILICON_HARNESS_SHA256 = realHash;
    assert.equal(verifyRustBinarySecurity(fakeBin).ok, true);
    delete process.env.SILICON_HARNESS_SHA256;
  });

  it("passes live Tokio kqueue --daemon handshake, argument guard, & parallel exec when Rust binary is present", async () => {
    if (!hasRustEngine()) {
      return; // Skipped cleanly in pure-TS-only runs; enforced in CI rust-daemon-e2e job
    }
    const ping = await callRustDaemon<{ version: string; protocol: number }>({ op: "ping" });
    assert.ok(ping, `Expected ping response from ${resolveRustBinPath()}`);
    assert.equal(ping.protocol, EXPECTED_DAEMON_PROTOCOL);

    const denyKill = await callRustDaemon<{ allowed: boolean }>({
      op: "guard_tool_call",
      tool_name: "sh_job",
      args: { action: "kill", job_id: "1" },
    });
    assert.equal(denyKill?.allowed, false);

    const allowStatus = await callRustDaemon<{ allowed: boolean }>({
      op: "guard_tool_call",
      tool_name: "sh_job",
      args: { action: "status", job_id: "1" },
    });
    assert.equal(allowStatus?.allowed, true);

    const execRes = await callRustDaemon<{ status: string; output: string }>({
      op: "tool_exec",
      command: "echo daemon_v2_ok",
      wait_ms: 5000,
    });
    assert.equal(execRes?.status, "completed");
    assert.ok(execRes?.output.includes("daemon_v2_ok"));
  });
});
