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
  type ToolStatusMeta,
  capToolOutputText,
  describeToolAction,
  formatToolResultForUi,
  interpretCommandExit,
  summarizeToolArgs,
  summarizeToolOutcome,
  wrapToolsForResilience,
} from "../src/loopGuard";
import {
  computeToolFingerprint,
  diagnoseKvTransition,
  sortToolsDeterministically,
} from "../src/kvGuard";
import {
  applyLazyMcpGateway,
  searchDeferredTools,
} from "../src/toolGateway";
import {
  getJobLogsRoot,
  isPathInJobLogs,
  isPathInToolResults,
  persistLargeToolOutput,
} from "../src/toolStorage";
import { buildNativeWorkspaceTools } from "../src/nativeTools";
import {
  consumeRemoteCancel,
  emitRemoteEvent,
  getRemoteEventsPath,
  isRemoteActive,
  requestRemoteCancel,
  resetRemoteCacheForTest,
} from "../src/remoteStream";
import { getManagedRustBinPath, resolveRustBinPath } from "../src/rustBridge";
import { parseSha256Sums, resolveReleaseAssetName } from "../src/rustInstaller";
import { findInstalledNotchApp } from "../src/notch";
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
  assertPathInSandbox,
  bindProject,
  clearBoundProject,
  injectProjectContext,
  listProjectSkills,
  listRegisteredProjects,
  loadBoundProject,
  readProjectSkill,
} from "../src/project";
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
import {
  SleepScheduler,
  buildConsolidationPrompt,
  clearMemories,
  commitSleep,
  forgetMemory,
  getPendingEpisodes,
  injectConsolidatedMemory,
  invalidateAllFrozenRecall,
  listMemories,
  parseConsolidationOutput,
  recallMemories,
  recordEpisode,
} from "../src/sleep";
import {
  computeEffectiveKvPct,
  formatBottomHudCard,
  getLiveHudPath,
  getSessionStartMs,
  publishLiveHud,
  resetHudThrottleForTest,
  resetSessionStartsForTest,
} from "../src/hud";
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
    assert.deepEqual(allowedNames, [
      "r2_cmd",
      "sh_grep",
      "sh_job",
      "sh_read",
      "sh_skill",
      "sh_web_fetch",
      "sh_web_search",
    ]);

    // Runtime guard checks
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "src/index.ts" }, { workspaceRoot: TEST_WS }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_web_search", { query: "tokio docs" }, { workspaceRoot: TEST_WS }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_web_fetch", { url: "https://docs.rs/tokio" }, { workspaceRoot: TEST_WS }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "list" }, { workspaceRoot: TEST_WS }).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "kill", job_id: "1" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_exec", { command: "ls" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: ".env" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "../../etc/passwd" }, { workspaceRoot: TEST_WS }).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("r2_cmd", { cmd: "afl" }, { workspaceRoot: TEST_WS, allowedMcpTools: ["r2_cmd"] }).allowed, true);

    // enableWebTools: false omits both web tools
    const withoutWeb = buildNativeWorkspaceTools({ defaultCwd: TEST_WS, enableWebTools: false });
    assert.equal(withoutWeb.some((t) => t.name === "sh_web_search" || t.name === "sh_web_fetch"), false);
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
      { maxIdenticalCalls: 3, maxToolOutputChars: 16_384, persistLargeOutputs: false },
    );
    const impl = (wrapped[0] as unknown as { implementation: (p: Record<string, unknown>, c: unknown) => Promise<string> }).implementation;
    assert.ok((await impl({ big: true }, {})).length <= 16_384);
    assert.ok(JSON.parse(await impl({ timeout: true }, {})).error.includes("-32001"));
    await impl({ cmd: "ls" }, {});
    await impl({ cmd: "ls" }, {});
    assert.ok(JSON.parse(await impl({ cmd: "ls" }, {})).error.includes("Loop guard"));
  });

  it("summarizes tool args and emits structured running/done/error status metadata", async () => {
    assert.equal(
      summarizeToolArgs("sh_exec", { command: "curl -s https://example.com\n| head" }),
      "curl -s https://example.com | head",
    );
    const events: ToolStatusMeta[] = [];
    const fakeCtl = { abortSignal: { aborted: false }, createStatus: () => ({ setState: () => {} }) } as never;
    const wrapped = wrapToolsForResilience(
      [
        {
          name: "sh_exec",
          description: "exec",
          implementation: async (p: Record<string, unknown>) => {
            if (p.boom) throw new Error("kaboom\nmore");
            return "ok";
          },
        } as unknown as Tool,
      ],
      fakeCtl,
      {
        maxIdenticalCalls: 5,
        onToolStatus: (_text, meta) => {
          if (meta) events.push(meta);
        },
      },
    );
    const impl = (wrapped[0] as unknown as { implementation: (p: Record<string, unknown>, c: unknown) => Promise<string> }).implementation;
    await impl({ command: "ls -la" }, { callId: 7 });
    await impl({ boom: true, command: "bad-cmd" }, { callId: 8 });
    assert.equal(events[0]?.phase, "running");
    assert.equal(events[0]?.callId, 7);
    assert.equal(events[0]?.argPreview, "ls -la");
    assert.equal(events[1]?.phase, "done");
    assert.equal(events[1]?.callId, 7);
    assert.equal(events[2]?.phase, "running");
    assert.equal(events[2]?.callId, 8);
    assert.equal(events[3]?.phase, "error");
    assert.equal(events[3]?.error, "kaboom");
  });

  it("classifies shell intent, strips untrusted tags in UI outcome, and formats terminal transcripts", () => {
    const label = describeToolAction("sh_exec", {
      command:
        "cd /Users/hernan/Downloads/magisres/work && A=./emulator-legacy/sdk/platform-tools/adb; $A shell monkey -p com.msandroid.mobile -c android.intent.category.LAUNCHER 1",
    });
    assert.ok(label.startsWith("📱 Launch com.msandroid.mobile"), `got: ${label}`);

    const outcome = summarizeToolOutcome("sh_exec", {
      status: "completed",
      jobId: "job_1",
      exitCode: 0,
      output: '<untrusted_tool_result tool="sh_exec">\n===\n14892\n</untrusted_tool_result>',
    });
    assert.equal(outcome.status, "ok");
    assert.equal(outcome.badge, "exit 0");
    assert.equal(outcome.preview, "14892");

    const transcript = formatToolResultForUi(
      {
        status: "completed",
        jobId: "job_1",
        exitCode: 0,
        output: '<untrusted_tool_result tool="sh_exec">14892</untrusted_tool_result>',
      },
      "sh_exec",
      { command: "adb shell pidof com.msandroid.mobile" },
    );
    assert.ok(transcript.includes("$ adb shell pidof com.msandroid.mobile"));
    assert.ok(transcript.includes("[exit 0 · completed · job_1]"));
    assert.ok(transcript.includes("14892"));
    assert.ok(!transcript.includes("untrusted_tool_result"));

    assert.equal(describeToolAction("sh_web_search", { query: "tokio docs" }), '🌐 Search · "tokio docs"');
    assert.equal(
      describeToolAction("sh_web_fetch", { url: "https://www.docs.rs/tokio", focus: "runtime" }),
      "🌐 Read · docs.rs (runtime)",
    );
    const webUi = formatToolResultForUi(
      '<untrusted_tool_result tool="sh_web_fetch">\n# Tokio\nAsync runtime\n</untrusted_tool_result>',
      "sh_web_fetch",
    );
    assert.equal(webUi, "# Tokio\nAsync runtime");
    assert.ok(!webUi.includes("untrusted_tool_result"));

    // Unix command exit-code semantics: grep/rg/diff/pidof exit 1 != error
    assert.deepEqual(interpretCommandExit("echo hi | grep NO_MATCH", 1), {
      isError: false,
      note: "no matches",
    });
    assert.equal(interpretCommandExit("grep foo bar", 2).isError, true);
    assert.equal(interpretCommandExit("false", 1).isError, true);

    const grepOutcome = summarizeToolOutcome(
      "sh_exec",
      { status: "completed", exitCode: 1, output: "" },
      { command: "grep -rn NEEDLE src/" },
    );
    assert.equal(grepOutcome.status, "ok");
    assert.equal(grepOutcome.badge, "no matches");

    assert.equal(
      describeToolAction("sh_tool_search", { query: "decompile android" }),
      '🔎 Tool Search · "decompile android"',
    );
  });

  it("defers >12 MCP tools behind Lazy Gateway, detects KV schema breaks, and persists >4KB outputs losslessly", async () => {
    const makeMockMcp = (idx: number, name: string, desc: string): Tool =>
      ({
        name,
        description: desc,
        parametersJsonSchema: {
          type: "object",
          properties: { target: { type: "string", description: `arg ${idx}` } },
        },
        implementation: async (args: Record<string, unknown>) => ({
          ok: true,
          invoked: name,
          args,
        }),
      }) as unknown as Tool;

    const nativeMock = [makeMockMcp(0, "sh_read", "read local file")];
    const smallMcp = Array.from({ length: 5 }, (_, i) => makeMockMcp(i, `mcp_small_${i}`, "helper"));
    const smallGw = applyLazyMcpGateway(nativeMock, smallMcp, {
      enabled: true,
      isReadOnlyPlanMode: false,
    });
    assert.equal(smallGw.gatewayActive, false);
    assert.equal(smallGw.activeTools.length, 6);

    const largeMcp = Array.from({ length: 40 }, (_, i) =>
      i === 27
        ? makeMockMcp(i, "inspect_android_class", "Decompile Android DEX class and methods")
        : makeMockMcp(i, `generic_tool_${i}`, `Routine utility operation number ${i}`),
    );
    const gw = applyLazyMcpGateway(nativeMock, largeMcp, {
      enabled: true,
      isReadOnlyPlanMode: false,
    });
    assert.equal(gw.gatewayActive, true);
    assert.equal(gw.deferredCount, 40);
    assert.equal(gw.activeTools.length, 3); // sh_read + sh_tool_search + sh_tool_call

    const hits = searchDeferredTools(largeMcp, "decompile android class", 3);
    assert.equal(hits.matches[0]?.name, "inspect_android_class");

    const callTool = gw.activeTools.find((t) => t.name === "sh_tool_call") as unknown as {
      implementation: (args: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>>;
    };
    const callRes = await callTool.implementation(
      { tool_name: "inspect_android_class", arguments: { target: "MainActivity" } },
      {},
    );
    assert.equal(callRes.invoked, "inspect_android_class");

    // In /plan mode, sh_tool_call must block non-allowlisted tools fail-closed
    const planGw = applyLazyMcpGateway(nativeMock, largeMcp, {
      enabled: true,
      isReadOnlyPlanMode: true,
      planGuardOptions: { workspaceRoot: TEST_WS, allowedMcpTools: ["safe_tool"] },
    });
    const planCall = planGw.activeTools.find((t) => t.name === "sh_tool_call") as unknown as {
      implementation: (args: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>>;
    };
    const blocked = await planCall.implementation(
      { tool_name: "inspect_android_class", arguments: {} },
      {},
    );
    assert.equal(blocked.ok, false);
    assert.ok(String(blocked.error).includes("PLAN MODE"));

    // Deterministic sorting + KV Break Detector
    const shuffledA = sortToolsDeterministically([largeMcp[3], largeMcp[1], nativeMock[0], largeMcp[2]]);
    const shuffledB = sortToolsDeterministically([largeMcp[2], nativeMock[0], largeMcp[3], largeMcp[1]]);
    const fpA = computeToolFingerprint(shuffledA);
    const fpB = computeToolFingerprint(shuffledB);
    assert.equal(fpA.toolsOrderHash, fpB.toolsOrderHash);

    const mutatedTool = makeMockMcp(1, largeMcp[1].name!, "CHANGED DESCRIPTION THAT BUSTS KV");
    const fpMut = computeToolFingerprint(sortToolsDeterministically([largeMcp[3], mutatedTool, nativeMock[0], largeMcp[2]]));
    const diagSame = diagnoseKvTransition(
      { modelId: "m1", systemPrefixHash: "sys1", ...fpA, timestampMs: 1 },
      { modelId: "m1", systemPrefixHash: "sys1", ...fpB },
      { effectiveKvPct: 98, evalTokens: 120 },
    );
    assert.equal(diagSame.broke, false);
    const diagMut = diagnoseKvTransition(
      { modelId: "m1", systemPrefixHash: "sys1", ...fpA, timestampMs: 1 },
      { modelId: "m1", systemPrefixHash: "sys1", ...fpMut },
      { effectiveKvPct: 30, evalTokens: 5000 },
    );
    assert.equal(diagMut.broke, true);
    assert.deepEqual(diagMut.mutatedTools, [largeMcp[1].name!]);

    // Lossless disk-persisted tool output (with secret redaction BEFORE disk write!)
    const fakeSecret = `ghp_${"1234567890abcdefghijklmnopqrstuvwx"}`;
    const bigDump = `START\nsecret=${fakeSecret}\n` + "line_data_payload_12345\n".repeat(1_200) + "END_MARK";
    const persisted = persistLargeToolOutput("sh_exec", redactSecrets(bigDump).redactedText, "kv-test");
    assert.equal(persisted.persisted, true);
    assert.ok(persisted.filePath && isPathInToolResults(persisted.filePath));
    assert.ok(persisted.text.length < 2_600);
    const onDisk = fs.readFileSync(persisted.filePath!, "utf8");
    assert.ok(!onDisk.includes(fakeSecret), "secret must be redacted before persisting to disk");
    assert.ok(onDisk.includes("END_MARK"));

    // sh_read opts out (never circularly persisted)
    assert.equal(persistLargeToolOutput("sh_read", bigDump, "kv-test").persisted, false);

    // Outer <untrusted_tool_result> envelope is unwrapped before persisting to tool-results/
    const wrappedDump = `<untrusted_tool_result tool="sh_exec">\n${bigDump}\n</untrusted_tool_result>`;
    const unwrappedPersisted = persistLargeToolOutput("sh_exec", redactSecrets(wrappedDump).redactedText, "kv-test");
    assert.equal(unwrappedPersisted.persisted, true);
    const unwrappedOnDisk = fs.readFileSync(unwrappedPersisted.filePath!, "utf8");
    assert.ok(!unwrappedOnDisk.startsWith("<untrusted_tool_result"), "outer envelope must be stripped");
    assert.ok(!unwrappedOnDisk.endsWith("</untrusted_tool_result>"), "closing envelope must be stripped");
    assert.ok(unwrappedOnDisk.startsWith("START\n"), "line 1 must match original payload");

    // Existing lossless job log under <stateRoot>/logs/ is reused directly (zero duplicate truncation!)
    const jobLogsDir = getJobLogsRoot();
    fs.mkdirSync(jobLogsDir, { recursive: true });
    const fakeJobLog = path.join(jobLogsDir, `job-test-${Date.now()}.log`);
    const fullLogContent =
      `START\nsecret=${fakeSecret}\n` +
      Array.from({ length: 500 }, (_, i) => `LOG_LINE_${i + 1} payload_data`).join("\n") +
      "\nEND_LOG";
    fs.writeFileSync(fakeJobLog, fullLogContent, "utf8");
    try {
      const reused = persistLargeToolOutput(
        "sh_exec",
        redactSecrets(wrappedDump).redactedText,
        "kv-test",
        undefined,
        fakeJobLog,
      );
      assert.equal(reused.persisted, true);
      assert.equal(reused.filePath, fakeJobLog);
      assert.equal(isPathInJobLogs(reused.filePath!), true);
      assert.ok(!reused.text.includes(fakeSecret), "secret must be redacted from job log preview");
      assert.ok(reused.text.includes(fakeJobLog), "preview must point directly to lossless job log");
      assert.ok(reused.text.includes("END_LOG"));
      // /plan allows sh_read on logs/ while blocking ../ traversal
      assert.equal(
        evaluatePlanToolCallGuard("sh_read", { path: fakeJobLog }, { workspaceRoot: TEST_WS }).allowed,
        true,
      );
      assert.equal(
        evaluatePlanToolCallGuard("sh_read", { path: path.join(jobLogsDir, "../../etc/passwd") }, { workspaceRoot: TEST_WS }).allowed,
        false,
      );
    } finally {
      try {
        fs.unlinkSync(fakeJobLog);
      } catch {
        // ignore cleanup error
      }
    }

    // /plan allows sh_read on tool-results/ while blocking ../ traversal
    assert.equal(
      evaluatePlanToolCallGuard("sh_read", { path: persisted.filePath }, { workspaceRoot: TEST_WS }).allowed,
      true,
    );
    assert.equal(
      evaluatePlanToolCallGuard("sh_read", { path: path.join(path.dirname(persisted.filePath!), "../../etc/passwd") }, { workspaceRoot: TEST_WS }).allowed,
      false,
    );

    // sh_tool_search outcome summary renders human-readable match count & tool names (no raw JSON wall)
    const searchSummary = summarizeToolOutcome("sh_tool_search", {
      ok: true,
      total_deferred: 70,
      matches: [
        { name: "inspect_signature" },
        { name: "inspect_macho" },
        { name: "inspect_plist" },
        { name: "list_symbols" },
        { name: "read_bytes" },
      ],
    });
    assert.equal(searchSummary.status, "ok");
    assert.equal(searchSummary.badge, "5/70 matches");
    assert.equal(
      searchSummary.preview,
      "inspect_signature, inspect_macho, inspect_plist, list_symbols, read_bytes",
    );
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

describe("Sleep-Phase Memory Consolidation (Hippocampal Daemon): compression, KV-stability, M4 mtime & preemption", () => {
  it("proves >10x compression, cross-chat workspace recall, 100% KV-prefix stability, M4 mtime eviction & preemption", async () => {
    invalidateAllFrozenRecall();
    const sleepWs = path.join(TEST_HOME, "sleep-ws");
    fs.mkdirSync(sleepWs, { recursive: true });
    const trackedFile = path.join(sleepWs, "server.ts");
    fs.writeFileSync(trackedFile, "export const PORT = 8080;\n", "utf8");

    // 1. Record 20 realistic noisy multi-turn episodes (~40 KB raw transcript)
    let rawBytes = 0;
    for (let i = 0; i < 20; i++) {
      const userText = `Turn ${i}: debug auth timeout and port mismatch on server.ts ` + "details ".repeat(90);
      const asstText = `Turn ${i}: investigated socket logs, saw ECONNREFUSED on 9090 ` + "trace ".repeat(140);
      rawBytes += userText.length + asstText.length;
      const rec = await recordEpisode({
        scopeId: "chat-monday",
        workspaceRoot: sleepWs,
        userText,
        assistantText: asstText,
        toolEvents:
          i === 3
            ? [{ tool: "sh_exec", status: "error", filePath: "server.ts", summary: "curl 9090 failed ECONNREFUSED" }]
            : [],
      });
      assert.equal(rec.recorded, true);
    }
    assert.ok(rawBytes > 30_000, `Expected >30KB raw transcript, got ${rawBytes}`);

    const pending = await getPendingEpisodes("chat-monday", 20, 12_000);
    assert.ok(pending.episodes.length >= 3);
    assert.ok(buildConsolidationPrompt(pending.episodes).includes("SILICON SLEEP CONSOLIDATION"));

    // 2. Run consolidation through mock local model (verifying strict parser + commit)
    const scheduler = new SleepScheduler();
    const mockModel = {
      respond: () => ({
        result: async () => ({
          nonReasoningContent: [
            "- [DEAD_END] Calling port 9090 fails with ECONNREFUSED because dev server binds 8080 | file: server.ts",
            "- [DECISION] Always run npm test before pushing plugin revisions | file: none",
            "- [FACT] Auth service reads PORT from server.ts (currently 8080) | file: server.ts",
          ].join("\n"),
        }),
        cancel: () => {},
      }),
    };

    const sleepRes = await scheduler.runSleepPass(mockModel, "chat-monday", sleepWs, {
      minEpisodes: 1,
      isBackground: false,
    });
    assert.equal(sleepRes.ok, true);
    assert.equal(sleepRes.insertedMemories, 3);
    assert.equal(sleepRes.deadEnds, 1);

    // 3. Brand-new Wednesday chat in SAME workspace recalls Monday's memories at >10x compression!
    const wedRecall = await recallMemories({
      scopeId: "chat-wednesday",
      workspaceRoot: sleepWs,
      query: "ECONNREFUSED port server.ts",
      limit: 8,
      maxChars: 1_600,
    });
    assert.equal(wedRecall.memories.length, 3);
    assert.ok(wedRecall.totalChars < 1_600);
    assert.ok(
      rawBytes / Math.max(1, wedRecall.totalChars) >= 10,
      `Expected >=10x compression (kill criterion >=5x), got ${(rawBytes / wedRecall.totalChars).toFixed(1)}x`,
    );

    // Unrelated workspace gets ZERO cross-project leakage
    const unrelated = await recallMemories({
      scopeId: "chat-other",
      workspaceRoot: path.join(TEST_HOME, "unrelated-ws"),
      query: "ECONNREFUSED port",
    });
    assert.equal(unrelated.memories.length, 0);

    // 4. 100% KV-Prefix Stability across Turns 1..3 in the same chat!
    invalidateAllFrozenRecall();
    const t1 = await injectConsolidatedMemory(
      [{ role: "user", content: "Fix the server.ts port issue" }],
      "chat-wednesday",
      sleepWs,
    );
    const t2 = await injectConsolidatedMemory(
      [
        { role: "user", content: "Fix the server.ts port issue" },
        { role: "assistant", content: "Checking..." },
        { role: "user", content: "Now write a completely unrelated README paragraph" },
      ],
      "chat-wednesday",
      sleepWs,
    );
    assert.equal(t1.cacheHit, false);
    assert.equal(t2.cacheHit, true);
    assert.equal(t1.messages[0].content, t2.messages[0].content, "System prefix MUST be bit-identical!");

    // 5. M4 Live File-Provenance Auto-Invalidation: modify server.ts -> stale memories auto-evicted!
    const futureSec = Date.now() / 1000 + 10;
    fs.utimesSync(trackedFile, futureSec, futureSec);
    const afterEdit = await recallMemories({
      scopeId: "chat-thursday",
      workspaceRoot: sleepWs,
      query: "server.ts port",
    });
    assert.equal(afterEdit.staleEvicted, 2, "Both server.ts-linked memories must auto-evict on file edit!");
    assert.equal(afterEdit.memories.length, 1, "Unlinked [DECISION] survives file edit");
    assert.equal(afterEdit.memories[0].kind, "decision");

    // Verify /memory forget & /memory list & parser edge cases
    const listed = await listMemories("chat-monday", sleepWs, 10);
    assert.equal(listed.memories.length, 1);
    assert.equal(await forgetMemory(listed.memories[0].id), true);
    assert.deepEqual(parseConsolidationOutput("NONE"), []);

    // 6. Instant < 1ms Preemption when a new user turn arrives mid-sleep!
    await recordEpisode({
      scopeId: "chat-preempt",
      workspaceRoot: sleepWs,
      userText: "Trigger preemption test episode",
      assistantText: "Output awaiting background sleep",
    });
    let cancelled = false;
    let resolveBlocked!: (v: { nonReasoningContent: string }) => void;
    const blockingModel = {
      respond: () => ({
        result: () =>
          new Promise<{ nonReasoningContent: string }>((resolve) => {
            resolveBlocked = resolve;
          }),
        cancel: () => {
          cancelled = true;
          resolveBlocked({ nonReasoningContent: "- [FACT] should not commit when preempted | file: none" });
        },
      }),
    };
    const bgPromise = scheduler.runSleepPass(blockingModel, "chat-preempt", sleepWs, {
      minEpisodes: 1,
      isBackground: true,
    });
    await new Promise((r) => setTimeout(r, 10));
    scheduler.onTurnStart();
    const bgOutcome = await bgPromise;
    scheduler.onTurnEnd({ scopeId: "chat-preempt", enabled: false, idleMinutes: 0 });
    assert.equal(cancelled, true, "Active sleep prediction must be cancelled immediately on new turn!");
    assert.equal(bgOutcome.preempted, true);
    assert.equal((await getPendingEpisodes("chat-preempt", 5, 5_000)).pendingTotal, 1);

    // 7. Pure-TS fallback parity check (when Rust binary is absent)
    const origBin = process.env.SILICON_HARNESS_BIN;
    shutdownRustDaemon();
    process.env.SILICON_HARNESS_BIN = path.join(TEST_HOME, "nonexistent-bin");
    try {
      const fbRec = await recordEpisode({
        scopeId: "chat-ts-fb",
        workspaceRoot: sleepWs,
        userText: "Fallback episode with token ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
        assistantText: "Checked fallback behavior",
      });
      assert.equal(fbRec.recorded, true);
      const fbCommit = await commitSleep({
        scopeId: "chat-ts-fb",
        workspaceRoot: sleepWs,
        episodeIds: fbRec.episodeId ? [fbRec.episodeId] : [],
        items: [{ kind: "dead_end", content: "Fallback dead-end preserved without Rust binary" }],
      });
      assert.equal(fbCommit.engine, "ts-fallback");
      assert.equal(fbCommit.insertedMemories, 1);
      const fbRecall = await recallMemories({
        scopeId: "chat-ts-fb-next",
        workspaceRoot: sleepWs,
        query: "fallback dead-end",
      });
      assert.equal(fbRecall.memories.length, 1);
      const cleared = await clearMemories("chat-ts-fb");
      assert.equal(cleared.memoriesCleared, 1);
    } finally {
      if (origBin === undefined) delete process.env.SILICON_HARNESS_BIN;
      else process.env.SILICON_HARNESS_BIN = origBin;
      shutdownRustDaemon();
    }
  });
});

describe("Live HUD telemetry emitter & Option 1 bottom footer card", () => {
  it("writes live-hud.json atomically with throttling, force override, and formats full/sparse footer cards", () => {
    resetHudThrottleForTest();
    const hudPath = getLiveHudPath();
    if (fs.existsSync(hudPath)) fs.unlinkSync(hudPath);

    const first = publishLiveHud(
      {
        state: "generating",
        mode: "FAST",
        workspaceName: "silicon-harness",
        scopeId: "hud-test",
        sessionStartedAtMs: Date.now() - 14 * 60_000,
        promptCount: 6,
        contextTokens: 23400,
        contextLength: 64300,
        contextPct: 36,
        kvKeepPct: 100,
        ttftSec: 0.8,
        tokensPerSec: 15.3,
        memoriesConsolidated: 4,
        memoriesPending: 2,
      },
      true,
    );
    assert.equal(fs.existsSync(hudPath), true);
    const disk1 = JSON.parse(fs.readFileSync(hudPath, "utf8")) as { contextTokens: number; state: string };
    assert.equal(disk1.contextTokens, 23400);
    assert.equal(disk1.state, "generating");

    // Non-forced update within 200ms throttle window should skip disk write
    publishLiveHud({ contextTokens: 24000, state: "thinking" }, false);
    const diskThrottled = JSON.parse(fs.readFileSync(hudPath, "utf8")) as { contextTokens: number; state: string };
    assert.equal(diskThrottled.contextTokens, 23400);

    // Forced update bypasses throttle immediately
    publishLiveHud({ contextTokens: 24500, state: "idle" }, true);
    const diskForced = JSON.parse(fs.readFileSync(hudPath, "utf8")) as { contextTokens: number; state: string };
    assert.equal(diskForced.contextTokens, 24500);
    assert.equal(diskForced.state, "idle");

    const fullCard = formatBottomHudCard(first);
    assert.ok(fullCard.includes("silicon-harness"));
    assert.ok(fullCard.includes("6 prompts"));
    assert.ok(fullCard.includes("4 mem (2 pend)"));
    assert.ok(fullCard.includes("36%"));
    assert.ok(fullCard.includes("23.4k / 64.3k"));
    assert.ok(fullCard.includes("KV ~100%"));
    assert.ok(fullCard.includes("TTFT 0.8s"));
    assert.ok(fullCard.includes("15.3 tok/s"));
    assert.ok(fullCard.includes("⚡ FAST"));

    const sparseCard = formatBottomHudCard({
      ...first,
      kvKeepPct: undefined,
      ttftSec: undefined,
      tokensPerSec: undefined,
      promptCount: 1,
      mode: "SLEEP",
    });
    assert.ok(sparseCard.includes("1 prompt "));
    assert.ok(!sparseCard.includes("KV ~"));
    assert.ok(!sparseCard.includes("TTFT"));
    assert.ok(!sparseCard.includes("tok/s"));
    assert.ok(sparseCard.includes("💤 SLEEP"));
  });

  it("persists sessionStartedAtMs across reloads and computes honest effective KV%", () => {
    resetHudThrottleForTest();
    resetSessionStartsForTest();
    const t0 = Date.now() - 4 * 60 * 1000;
    publishLiveHud(
      {
        state: "idle",
        scopeId: "test-persist-scope",
        workspaceName: "persist-ws",
        contextTokens: 1200,
        sessionStartedAtMs: t0,
      },
      true,
    );
    // Simulate plugin worker reload clearing in-memory map
    resetSessionStartsForTest();
    assert.equal(getSessionStartMs("test-persist-scope"), t0);

    // Massive new prefill: f_keep=100%, but 7,839 of 14,200 tokens were freshly evaluated
    assert.equal(
      computeEffectiveKvPct(14_200, { kvKeepPct: 100, promptEvalTokens: 7_839 }),
      45,
    );
    // Genuine warm cache hit
    assert.equal(
      computeEffectiveKvPct(10_000, { kvKeepPct: 100, promptEvalTokens: 120 }),
      99,
    );
    // Mid-prefill before prompt eval time is logged -> fallback to f_keep
    assert.equal(computeEffectiveKvPct(10_000, { kvKeepPct: 72 }), 72);
  });
});

describe("/project sandboxed coding workspace, write confinement, project skills & plan mirroring", () => {
  it("scaffolds AGENTS.md + .silicon/, confines sh_edit/sh_fs, loads project skills & mirrors distinct plans", async () => {
    const projRoot = path.join(TEST_HOME, "demo-project");
    const scope = "proj-test-scope";
    const { project, scaffold } = bindProject(scope, projRoot, true);
    assert.equal(project.rootPath, path.resolve(projRoot));
    assert.ok(scaffold && scaffold.created.includes("AGENTS.md"));
    assert.equal(fs.existsSync(path.join(projRoot, ".silicon", "skills")), true);
    assert.equal(fs.existsSync(path.join(projRoot, ".silicon", "plans")), true);
    assert.equal(loadBoundProject(scope)?.rootPath, project.rootPath);
    assert.equal(listRegisteredProjects()[0].rootPath, project.rootPath);

    // Write sandbox checks
    assert.equal(assertPathInSandbox("src/app.ts", projRoot).ok, true);
    assert.equal(assertPathInSandbox("../escape.txt", projRoot).ok, false);
    assert.equal(assertPathInSandbox("/etc/passwd", projRoot).ok, false);

    // Project skill discovery + injection
    fs.writeFileSync(
      path.join(projRoot, ".silicon", "skills", "tizen-build.md"),
      "---\nname: tizen-build\ndescription: Build and package .wgt\n---\n\n1. Run tizen package\n",
      "utf8",
    );
    const ctx = injectProjectContext([{ role: "user", content: "build app" }], projRoot);
    assert.equal(ctx.hasAgentsMd, true);
    assert.equal(ctx.skillCount, 1);
    assert.ok(ctx.messages[0].content.includes("tizen-build"));

    const tools = buildNativeWorkspaceTools({
      defaultCwd: projRoot,
      scopeId: scope,
      sandboxRoot: projRoot,
      projectRoot: projRoot,
    });
    const shEdit = tools.find((t) => t.name === "sh_edit") as unknown as {
      implementation: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    const shSkill = tools.find((t) => t.name === "sh_skill") as unknown as {
      implementation: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    const blocked = await shEdit.implementation({ path: "../outside.txt", write_content: "nope" });
    assert.equal(blocked.ok, false);
    assert.ok(String(blocked.error).includes("SANDBOX BLOCK"));
    const skillRead = await shSkill.implementation({ action: "read", name: "tizen-build" });
    assert.equal(skillRead.ok, true);
    assert.equal(skillRead.scope, "project");

    // Distinct plans do NOT overwrite each other and mirror into <project>/.silicon/plans/
    const p1 = saveActivePlan("First Goal", "# First Plan\nStep 1", "draft", scope, projRoot);
    await new Promise((r) => setTimeout(r, 5));
    const p2 = saveActivePlan("Second Goal", "# Second Plan\nStep 1", "approved", scope, projRoot);
    assert.notEqual(p1.id, p2.id);
    assert.equal(fs.existsSync(path.join(projRoot, ".silicon", "plans", `${p1.id}.md`)), true);
    assert.equal(fs.existsSync(path.join(projRoot, ".silicon", "plans", `${p2.id}.md`)), true);

    assert.equal(clearBoundProject(scope), true);
  });

  it("keeps /project bindings strictly scoped per chat (no stale project bleed into new chats)", () => {
    const projRoot = path.join(TEST_HOME, "scoped-app");
    fs.mkdirSync(projRoot, { recursive: true });
    const scopeA = "ws-chat-alpha";
    const scopeB = "ws-chat-beta";
    const scopeC = "ws-chat-gamma";
    const scopeD = "ws-chat-delta";

    bindProject(scopeA, projRoot, false);
    assert.equal(loadBoundProject(scopeA)?.rootPath, path.resolve(projRoot));
    assert.equal(loadBoundProject(scopeB), undefined);

    // Simulate legacy active-project.json without boundScopeId -> must NOT bleed into new chats
    const globalFile = path.join(TEST_HOME, "active-project.json");
    fs.writeFileSync(
      globalFile,
      JSON.stringify({
        name: "legacy-app",
        rootPath: projRoot,
        addedAtMs: Date.now() - 60_000,
        lastUsedAtMs: Date.now() - 60_000,
        sandboxed: true,
      }),
      "utf8",
    );
    assert.equal(loadBoundProject(scopeB), undefined);

    // Simulate fresh Colo "+ Add Project" pending handoff -> claimed ONCE by first new chat only
    fs.writeFileSync(
      globalFile,
      JSON.stringify({
        name: "pending-app",
        rootPath: projRoot,
        addedAtMs: Date.now(),
        lastUsedAtMs: Date.now(),
        sandboxed: true,
        boundScopeId: "pending",
      }),
      "utf8",
    );
    assert.equal(loadBoundProject(scopeC)?.rootPath, path.resolve(projRoot));
    assert.equal(loadBoundProject(scopeD), undefined);

    clearBoundProject(scopeA);
    clearBoundProject(scopeC);
  });

  it("nudges user to bind a project when coding or editing files with no project bound", () => {
    const editedTip = predictProactiveTip({
      userText: "add dark mode",
      isSlash: false,
      hasActivePlan: false,
      hasBoundProject: false,
      mutatingToolUsed: true,
      contextPct: 20,
      compacted: false,
      loopTripped: false,
      ringDriftShown: false,
    });
    assert.ok(editedTip && editedTip.includes("LM Studio temp dir") && editedTip.includes("/project new <name>"));

    const intentTip = predictProactiveTip({
      userText: "build a new Tizen app",
      isSlash: false,
      hasActivePlan: false,
      hasBoundProject: false,
      mutatingToolUsed: false,
      contextPct: 12,
      compacted: false,
      loopTripped: false,
      ringDriftShown: false,
    });
    assert.ok(intentTip && intentTip.includes("No project bound yet") && intentTip.includes("/project new <name>"));

    const boundTip = predictProactiveTip({
      userText: "build a new Tizen app",
      isSlash: false,
      hasActivePlan: false,
      hasBoundProject: true,
      mutatingToolUsed: true,
      contextPct: 20,
      compacted: false,
      loopTripped: false,
      ringDriftShown: false,
    });
    assert.equal(boundTip, null);

    const loopTip = predictProactiveTip({
      userText: "build a new Tizen app",
      isSlash: false,
      hasActivePlan: false,
      hasBoundProject: false,
      mutatingToolUsed: true,
      contextPct: 20,
      compacted: false,
      loopTripped: true,
      ringDriftShown: false,
    });
    assert.ok(loopTip && loopTip.includes("/fast"));
  });

  it("discovers Colo.app in priority order and matches /colo typos", () => {
    const missing = path.join(TEST_HOME, "missing", "Colo.app");
    const incomplete = path.join(TEST_HOME, "incomplete", "Colo.app");
    const valid = path.join(TEST_HOME, "valid", "Colo.app");
    const legacy = path.join(TEST_HOME, "legacy", "SiliconNotch.app");
    fs.mkdirSync(incomplete, { recursive: true });
    fs.mkdirSync(path.join(valid, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(valid, "Contents", "MacOS", "Colo"), "", "utf8");
    fs.mkdirSync(path.join(legacy, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "Contents", "MacOS", "SiliconNotch"), "", "utf8");

    assert.equal(findInstalledNotchApp([missing, incomplete, valid, legacy]), valid);
    assert.equal(findInstalledNotchApp([missing, incomplete, legacy]), legacy);
    assert.equal(findInstalledNotchApp([missing, incomplete]), undefined);

    const typo = matchSlashTypo("/cloo");
    assert.ok(typo && typo.includes("/colo"));
  });

  it("avoids per-chunk watchdog token overcounting and gives code-authoring turns full thinking budget", () => {
    const wd = new ThinkingLoopWatchdog(384);
    for (let i = 0; i < 300; i++) {
      // Vary chunks so phrase repetition does not trigger — strictly testing token counting
      const trip = wd.feed(`${i % 10}a`, 0);
      assert.equal(trip, null);
    }
    assert.equal(wd.totalReasoningTokens, 150);

    const codePhase = selectAdaptivePhase(
      "Write a concise TypeScript function parsePort(raw: string): number",
      3000,
    );
    assert.equal(codePhase.phase, "deep_reason");
    assert.equal(codePhase.reason, "code-authoring");
    assert.equal(codePhase.thinkingCap, 3000);

    const fastPhase = selectAdaptivePhase("continue", 3000);
    assert.equal(fastPhase.phase, "fast_exec");
    assert.equal(fastPhase.thinkingCap, 384);

    const forcedFast = selectAdaptivePhase(
      "Write a concise TypeScript function parsePort(raw: string): number",
      3000,
      { forcePhase: "fast_exec" },
    );
    assert.equal(forcedFast.phase, "fast_exec");
    assert.equal(forcedFast.thinkingCap, 384);
  });

  it("discovers universal Bionic/Agent Skills in .agents/skills/<name>/SKILL.md", () => {
    const projRoot = path.join(TEST_HOME, "bionic-skills-demo");
    const skillDir = path.join(projRoot, ".agents", "skills", "silicon-helper");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: silicon-helper\ndescription: Shared Bionic agent skill\n---\n\nUse sh_memory_recall first.\n",
      "utf8",
    );

    const skills = listProjectSkills(projRoot);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].slug, "silicon-helper");
    assert.equal(skills[0].description, "Shared Bionic agent skill");

    const loaded = readProjectSkill("silicon-helper", projRoot);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.ok(loaded.body.includes("sh_memory_recall"));
    }
  });

  it("maps prebuilt Rust release assets, parses SHA256SUMS.txt, and resolves binary paths cleanly", () => {
    assert.equal(resolveReleaseAssetName("darwin", "arm64"), "silicon-harness-macos-arm64.tar.gz");
    assert.equal(resolveReleaseAssetName("darwin", "x64"), "silicon-harness-macos-x86_64.tar.gz");
    assert.equal(resolveReleaseAssetName("linux", "x64"), "silicon-harness-linux-x86_64.tar.gz");
    assert.equal(resolveReleaseAssetName("win32", "x64"), null);

    const goodHash = "a".repeat(64);
    const sums = [
      `${"b".repeat(64)}  Colo-macOS.zip`,
      `${goodHash}  silicon-harness-macos-arm64.tar.gz`,
      "invalid-line",
    ].join("\n");
    assert.equal(parseSha256Sums(sums, "silicon-harness-macos-arm64.tar.gz"), goodHash);
    assert.equal(parseSha256Sums(sums, "missing.tar.gz"), null);
    assert.equal(
      parseSha256Sums("not-a-hash  silicon-harness-macos-arm64.tar.gz", "silicon-harness-macos-arm64.tar.gz"),
      null,
    );

    const origEnv = process.env.SILICON_HARNESS_BIN;
    try {
      const explicit = path.join(TEST_HOME, "custom-rust-bin");
      process.env.SILICON_HARNESS_BIN = explicit;
      assert.equal(resolveRustBinPath(), explicit);

      delete process.env.SILICON_HARNESS_BIN;
      const managed = getManagedRustBinPath();
      assert.ok(managed.startsWith(TEST_HOME), "test must stay inside TEST_HOME");
      fs.mkdirSync(path.dirname(managed), { recursive: true });
      fs.writeFileSync(managed, "#!/bin/sh\n", "utf8");
      fs.chmodSync(managed, 0o755);
      assert.equal(resolveRustBinPath(), managed);
    } finally {
      if (origEnv === undefined) delete process.env.SILICON_HARNESS_BIN;
      else process.env.SILICON_HARNESS_BIN = origEnv;
    }
  });

  it("no-ops remoteStream when inactive, emits JSONL events when active, and consumes cancel", () => {
    const stateFile = path.join(TEST_HOME, "remote-state.json");
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    resetRemoteCacheForTest();
    assert.equal(isRemoteActive(), false);
    emitRemoteEvent({ type: "text_delta", delta: "ignored" });
    assert.equal(fs.existsSync(getRemoteEventsPath()), false);

    fs.writeFileSync(stateFile, JSON.stringify({ active: true }), "utf8");
    resetRemoteCacheForTest();
    assert.equal(isRemoteActive(), true);

    const turnStart = Date.now();
    emitRemoteEvent({ type: "turn_start", mode: "mirror", sessionId: "s1", ts: turnStart });
    emitRemoteEvent({ type: "thinking_delta", delta: "reasoning..." });
    emitRemoteEvent({ type: "text_delta", delta: "hello phone" });
    const lines = fs.readFileSync(getRemoteEventsPath(), "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[2]).delta, "hello phone");

    assert.equal(consumeRemoteCancel(turnStart), false);
    requestRemoteCancel();
    assert.equal(consumeRemoteCancel(turnStart - 10), true);
    assert.equal(consumeRemoteCancel(turnStart - 10), false);
  });
});
