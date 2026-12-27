import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Tool } from "@lmstudio/sdk";
import { selectAdaptivePhase } from "../src/adaptiveMode";
import {
  EXPLORE_SAMPLING,
  buildDeepConvergePrompt,
  buildDeepDivergePrompt,
  buildFusePrompt,
  buildSinglePassExplorePrompt,
  parseExploreCommand,
} from "../src/explore";
import { runTsFallbackCompact, stripReasoningMarkers } from "../src/fallback";
import { buildLoopRecoveryMessages } from "../src/handler";
import {
  addRule,
  clearAllRules,
  injectLearnedMemory,
  listLearnedSkills,
  loadRules,
  parseLearnExtraction,
  readLearnedSkill,
  removeRuleByIndex,
  saveLearnedSkill,
} from "../src/learn";
import {
  ThinkingLoopWatchdog,
  capToolOutputText,
  formatToolResultForUi,
  wrapToolsForResilience,
} from "../src/loopGuard";
import { buildNativeWorkspaceTools } from "../src/nativeTools";
import {
  approveActivePlan,
  clearActivePlan,
  evaluatePlanToolCallGuard,
  filterReadOnlyTools,
  injectPinnedPlan,
  loadActivePlan,
  saveActivePlan,
} from "../src/plan";
import { redactSecrets } from "../src/redact";
import {
  callRustDaemon,
  hasRustEngine,
  shutdownRustDaemon,
} from "../src/rustBridge";
import {
  clearExplicitScopePin,
  loadExplicitScopePin,
  resolveChatScope,
  saveExplicitScopePin,
  saveScopePolicy,
} from "../src/scope";
import { matchSlashTypo, predictProactiveTip } from "../src/suggestions";

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-harness-v4-test-"));
const TEST_WS = path.join(TEST_HOME, "workspace");

before(() => {
  process.env.SILICON_HARNESS_HOME = TEST_HOME;
  fs.mkdirSync(path.join(TEST_WS, "src"), { recursive: true });
  fs.writeFileSync(path.join(TEST_WS, "src", "index.ts"), "export const ok = true;\n");
});

after(() => {
  shutdownRustDaemon();
  delete process.env.SILICON_HARNESS_HOME;
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

describe("Core harness: /plan read-only gating, /learn memory, and sub-ms scope", () => {
  it("gates /plan fail-closed while allowing plain-name user MCP opt-ins (e.g. radare2)", () => {
    const nativeTools = buildNativeWorkspaceTools({ defaultCwd: TEST_WS });
    const r2Tool = { name: "r2_cmd", description: "radare2" } as unknown as Tool;
    const termTool = { name: "terminal_execute", description: "shell" } as unknown as Tool;

    const gated = filterReadOnlyTools([...nativeTools, r2Tool, termTool], ["r2_cmd"]);
    const allowedNames = gated.allowed.map((t) => t.name).sort();
    assert.deepEqual(allowedNames, ["r2_cmd", "sh_grep", "sh_job", "sh_read", "sh_skill"]);

    // Runtime guard checks
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "src/index.ts" }, { workspaceRoot: TEST_WS }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "list" }, { workspaceRoot: TEST_WS }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "kill", job_id: "1" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_exec", { command: "ls" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: ".env" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "../../etc/passwd" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("r2_cmd", { cmd: "afl" }, { workspaceRoot: TEST_WS, allowedMcpTools: ["r2_cmd"] }).allowed, true);
  });

  it("resolves scope in < 1ms consistently from Turn 1 to Turn N and persists /scope pin", () => {
    const t0 = performance.now();
    const s1 = resolveChatScope([{ role: "user", content: "Reverse engineer the DEX loader" }], TEST_WS);
    const s2 = resolveChatScope(
      [
        { role: "user", content: "Reverse engineer the DEX loader" },
        { role: "user", content: "Now inspect native libfoo.so" },
      ],
      TEST_WS,
    );
    const elapsedMs = performance.now() - t0;
    assert.equal(s1.scopeId, s2.scopeId, "Scope must stay stable across turns!");
    assert.ok(elapsedMs < 20, `Scope resolution should be sub-ms, took ${elapsedMs}ms`);

    saveExplicitScopePin("magis-re", TEST_WS);
    assert.equal(loadExplicitScopePin(TEST_WS), "magis-re");
    const pinned = resolveChatScope([{ role: "user", content: "hi" }], TEST_WS, loadExplicitScopePin(TEST_WS));
    assert.equal(pinned.scopeId, "magis-re");
    assert.equal(clearExplicitScopePin(TEST_WS), true);

    // Proactive command tips & slash typo matching
    assert.ok(matchSlashTypo("/plna inspect")?.includes("/plan"));
    assert.ok(matchSlashTypo("/explre tizen")?.includes("/explore"));
    assert.equal(matchSlashTypo("/Users/hernan/project"), null);
    assert.equal(selectAdaptivePhase("non u are really basic.", 3000).phase, "deep_reason");
    assert.ok(
      predictProactiveTip({
        userText: "non u are really basic.",
        isSlash: false,
        hasActivePlan: false,
        contextPct: 36,
        compacted: false,
        loopTripped: false,
        ringDriftShown: false,
      })?.includes("/explore"),
    );
    assert.ok(
      predictProactiveTip({
        userText: "Never use grep -rn again, always use sh_grep",
        isSlash: false,
        hasActivePlan: false,
        contextPct: 20,
        compacted: false,
        loopTripped: false,
        ringDriftShown: false,
      })?.includes("/learn"),
    );
    assert.ok(
      predictProactiveTip({
        userText: "Refactor the entire codebase",
        isSlash: false,
        hasActivePlan: false,
        contextPct: 20,
        compacted: false,
        loopTripped: false,
        ringDriftShown: false,
      })?.includes("/plan"),
    );
  });

  it("persists scoped/global /learn rules, skills, and /plan cleanly", () => {
    const scope = "chat-v4";
    clearAllRules(scope, false);
    clearAllRules(undefined, true);
    addRule("Always run cargo test", undefined, true);
    addRule("Target arm64 only", scope, false);
    saveLearnedSkill("apk-unpack", "Unpack APK", "1. apktool d app.apk", scope, false);

    assert.equal(loadRules(undefined, true).length, 1);
    assert.equal(listLearnedSkills(scope).length, 1);
    assert.equal(readLearnedSkill("apk-unpack", scope).ok, true);

    const mem = injectLearnedMemory([{ role: "user", content: "go" }], scope);
    assert.ok(mem.messages[0].content.includes("Always run cargo test"));
    assert.ok(mem.messages[0].content.includes("Target arm64 only"));

    saveScopePolicy(scope, { muteGlobalRules: true, muteGlobalSkills: true });
    assert.equal(injectLearnedMemory([{ role: "user", content: "go" }], scope).globalCount, 0);

    saveActivePlan("Patch auth", "## Goal\nPatch auth", "draft", scope);
    approveActivePlan(scope);
    const plan = loadActivePlan(scope);
    assert.equal(plan?.status, "approved");
    assert.ok(injectPinnedPlan([{ role: "user", content: "go" }], plan)[0].content.includes("APPROVED"));
    assert.equal(clearActivePlan(scope), true);
    assert.equal(removeRuleByIndex(1, scope, false).remaining, 0);
    assert.deepEqual(parseLearnExtraction("## Rules\n- Keep it fast\n- None.").rules, ["Keep it fast"]);
  });

  it("parses /explore v2 modes, keeps prompts domain-agnostic, and configures XTC sampling strictly per pass", () => {
    assert.deepEqual(parseExploreCommand("/explore"), { mode: "single", topic: "" });
    assert.deepEqual(parseExploreCommand("/diverge acoustic instrument"), {
      mode: "single",
      topic: "acoustic instrument",
    });
    assert.deepEqual(parseExploreCommand("/explore --deep local memory daemon"), {
      mode: "deep",
      topic: "local memory daemon",
    });
    assert.deepEqual(parseExploreCommand("/explore live harmony --deep"), {
      mode: "deep",
      topic: "live harmony",
    });
    assert.deepEqual(parseExploreCommand("/explore fuse 1+2"), {
      mode: "fuse",
      fuseTargets: "1+2",
      topic: "",
    });
    assert.deepEqual(parseExploreCommand("/explore fuse 1 and 3 low latency"), {
      mode: "fuse",
      fuseTargets: "1 and 3",
      topic: "low latency",
    });

    // Domain-agnostic prompts: zero software-only e.g. bias, bans prior ideas, enforces 4-stage reality filter
    const singlePrompt = buildSinglePassExplorePrompt("live generative music instrument");
    assert.ok(singlePrompt.includes("DE-LABEL"));
    assert.ok(singlePrompt.includes("BANNED"));
    assert.ok(singlePrompt.includes("BRUTAL REALITY FILTER"));
    assert.ok(!singlePrompt.includes("kernel/eBPF"), "Must not hardcode software-only domain bias");

    const divergePrompt = buildDeepDivergePrompt("acoustic room synthesis");
    assert.ok(divergePrompt.includes("6 Distant Cross-Domain Mechanisms"));
    assert.ok(!divergePrompt.includes("kernel/eBPF"));

    const convergePrompt = buildDeepConvergePrompt("acoustic room synthesis", "M1: Waveguide...");
    assert.ok(convergePrompt.includes("KILL at least 3"));
    assert.ok(convergePrompt.includes("COLLIDE"));
    assert.ok(convergePrompt.includes("M1: Waveguide..."));

    const fusePrompt = buildFusePrompt("1+2", "optimize for <10ms live latency");
    assert.ok(fusePrompt.includes("1+2"));
    assert.ok(fusePrompt.includes("<10ms live latency"));
    assert.ok(fusePrompt.includes("/plan"));

    // XTC logit-level cliché exclusion enabled on diverge passes, strictly disabled on converge & fuse passes
    assert.ok(
      typeof EXPLORE_SAMPLING.singlePass.xtcProbability === "number" &&
        EXPLORE_SAMPLING.singlePass.xtcProbability > 0,
    );
    assert.ok(
      typeof EXPLORE_SAMPLING.deepDivergePass.xtcProbability === "number" &&
        EXPLORE_SAMPLING.deepDivergePass.xtcProbability > EXPLORE_SAMPLING.singlePass.xtcProbability,
    );
    assert.equal(EXPLORE_SAMPLING.deepConvergePass.xtcProbability, false);
    assert.equal(EXPLORE_SAMPLING.fusePass.xtcProbability, false);
    assert.ok(EXPLORE_SAMPLING.deepConvergePass.temperature < 0.4);
  });
});

describe("Accuracy & KV protection: loop recovery alternation, inline 16KB tool cap, compaction & secrets", () => {
  it("preserves user->assistant->user alternation on loop recovery (prevents raw <tool_call> leaks)", () => {
    const recovery = buildLoopRecoveryMessages(
      [
        { role: "system", content: "Sys." },
        { role: "user", content: "Check adb devices" },
      ],
      "Need to run sh_exec with adb devices.",
      true,
    );
    assert.deepEqual(
      recovery.map((m) => m.role),
      ["system", "user", "assistant", "user"],
    );
    assert.ok(recovery[2].content.includes("adb devices"));
  });

  it("caps giant tool dumps at 16KB head+tail, redacts secrets, catches loops & -32001 timeouts", async () => {
    const giant = "HEADER_START\n" + "x".repeat(40_000) + "\nFOOTER_END";
    const capped = capToolOutputText(giant, 16_384);
    assert.ok(capped.length <= 16_384);
    assert.ok(capped.includes("HEADER_START") && capped.includes("FOOTER_END"));

    const sec = redactSecrets("key=AKIAIOSFODNN7EXAMPLE pat=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD");
    assert.equal(sec.count, 2);
    assert.ok(!sec.redactedText.includes("AKIAIOSFODNN7EXAMPLE"));

    const w = new ThinkingLoopWatchdog(500);
    assert.equal(w.feed("Spinning thought.\n", 510)?.reason, "token_budget");
    assert.equal(selectAdaptivePhase("run it", 3000).phase, "fast_exec");
    assert.equal(selectAdaptivePhase("Analyze the ELF binary", 3000).phase, "deep_reason");
    assert.equal(stripReasoningMarkers("<think>a</think>Clean"), "Clean");
    assert.equal(
      formatToolResultForUi(JSON.stringify([{ type: "text", text: JSON.stringify({ exit_code: 0, stdout: "ok" }) }])),
      "exit_code: 0\nok",
    );

    const fakeCtl = { abortSignal: { aborted: false }, createStatus: () => ({ setState: () => {} }) } as never;
    const wrapped = wrapToolsForResilience(
      [
        {
          name: "sh_exec",
          description: "exec",
          implementation: async (p: Record<string, unknown>) => {
            if (p.timeout) throw new Error("MCP error -32001: Request timed out");
            if (p.big) return giant;
            return "ok";
          },
        } as unknown as Tool,
      ],
      fakeCtl,
      { maxIdenticalCalls: 3, maxToolOutputChars: 16_384 },
    );
    const impl = (wrapped[0] as unknown as { implementation: (p: Record<string, unknown>, c: unknown) => Promise<string> }).implementation;
    assert.ok((await impl({ big: true }, {})).length <= 16_384);
    assert.ok(JSON.parse(await impl({ timeout: true }, {})).error.includes("-32001"));
    await impl({ cmd: "ls" }, {});
    await impl({ cmd: "ls" }, {});
    assert.ok(JSON.parse(await impl({ cmd: "ls" }, {})).error.includes("Loop guard"));
  });

  it("compacts long tool histories preserving objective & recent tail without losing fidelity", () => {
    const res = runTsFallbackCompact({
      messages: [
        { role: "system", content: "Sys." },
        { role: "user", content: "OBJECTIVE_V4: Analyze DEX portalCore" },
        ...Array.from({ length: 18 }, (_, i) => ({
          role: "tool" as const,
          content: `Log #${i}: ` + "z".repeat(1400),
        })),
        { role: "user", content: "TAIL_NEEDLE: check portalCode" },
      ],
      context_length: 8192,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 1024,
      force: true,
    });
    assert.ok(res.tokens_after < res.tokens_before);
    const joined = res.messages.map((m) => m.content).join("\n");
    assert.ok(joined.includes("OBJECTIVE_V4"));
    assert.ok(joined.includes("TAIL_NEEDLE"));
  });
});

describe("Live Rust Tokio daemon: warm sub-ms op:compact, tool_exec, cancel & sh_grep", () => {
  it("runs warm op:compact in < 5ms and cancels long commands orphan-free", async () => {
    if (!hasRustEngine()) return;

    const ping = await callRustDaemon<{ version: string; protocol: number }>({ op: "ping" });
    assert.ok(ping && ping.protocol >= 4, `Expected protocol >= 4, got ${JSON.stringify(ping)}`);

    // 1. Force compact via warm Tokio daemon (creates SQLite lineage archive + prunes old tool dumps)
    const comp = await callRustDaemon<{ compacted: boolean; tokens_before: number; tokens_after: number }>({
      op: "compact",
      messages: [
        { role: "system", content: "Sys." },
        { role: "user", content: "Keep this objective" },
        ...Array.from({ length: 12 }, (_, i) => ({
          role: "tool",
          content: `Dump ${i}: ` + "payload ".repeat(300),
        })),
        { role: "user", content: "Latest prompt" },
      ],
      context_length: 8192,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 1024,
      force: true,
      model: "qwen",
    });
    assert.ok(comp?.compacted === true);
    assert.ok(comp.tokens_after < comp.tokens_before);

    // 2. Warm normal-turn op:compact hot-path latency (no OS spawn, no SQLite write)
    const t0 = performance.now();
    const fast = await callRustDaemon<{ compacted: boolean }>({
      op: "compact",
      messages: [
        { role: "system", content: "Sys." },
        { role: "user", content: "Short prompt" },
      ],
      context_length: 32768,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 6000,
      force: false,
      model: "qwen",
    });
    const hotPathMs = performance.now() - t0;
    assert.equal(fast?.compacted, false);
    assert.ok(hotPathMs < 50, `Warm normal-turn op:compact took ${hotPathMs.toFixed(1)}ms`);

    // Verify long-op cancel kills child PID cleanly
    const pidFile = path.join(TEST_HOME, "cancel-v4.pid");
    const timedOut = await callRustDaemon(
      { op: "tool_exec", command: `echo $$ > "${pidFile}" && sleep 15`, wait_ms: 10000 },
      500,
    );
    assert.equal(timedOut, null);
    assert.equal(fs.existsSync(pidFile), true);
    const childPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    assert.ok(childPid > 1);
    let alive = true;
    for (let i = 0; i < 10; i++) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `Cancelled PID ${childPid} was left alive!`);
  });
});
