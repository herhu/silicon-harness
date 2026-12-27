import * as assert from "node:assert/strict";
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
  injectLearnedMemory,
  loadRules,
  parseLearnExtraction,
  removeRuleByIndex,
  saveLearnedSkill,
} from "../src/learn";
import { ThinkingLoopWatchdog, formatToolResultForUi, wrapToolsForResilience } from "../src/loopGuard";
import {
  approveActivePlan,
  clearActivePlan,
  filterReadOnlyTools,
  injectPinnedPlan,
  loadActivePlan,
  saveActivePlan,
} from "../src/plan";

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-harness-test-home-"));

describe("filterReadOnlyTools (/plan fail-closed gating)", () => {
  const mkTool = (name: string): Tool => ({ name, description: name } as unknown as Tool);

  it("allows strictly local read-only tools and blocks mutating, network, and unknown tools", () => {
    const tools = [
      mkTool("read_file"),
      mkTool("readFile"), // camelCase
      mkTool("sh_read"),
      mkTool("sh_grep"),
      mkTool("sh_job"),
      mkTool("inspect_macho"),
      mkTool("fetch_url"), // network verb -> blocked
      mkTool("query_api"), // network verb -> blocked
      mkTool("read_and_delete"), // mutating wins -> blocked
      mkTool("sh_exec"),
      mkTool("sh_edit"),
      mkTool("sh_fs"),
      mkTool("terminal_execute"),
      mkTool("mystery_tool"), // unknown -> fail-closed blocked
    ];
    const { allowed, blockedNames } = filterReadOnlyTools(tools);
    const allowedSet = new Set(allowed.map((t) => t.name));
    assert.ok(allowedSet.has("read_file"));
    assert.ok(allowedSet.has("readFile"));
    assert.ok(allowedSet.has("sh_read"));
    assert.ok(allowedSet.has("sh_grep"));
    assert.ok(allowedSet.has("sh_job"));
    assert.ok(allowedSet.has("inspect_macho"));

    for (const blocked of [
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
});

describe("ThinkingLoopWatchdog & tool resilience", () => {
  it("detects phrase repetition, dithering spirals, and token caps", () => {
    const w1 = new ThinkingLoopWatchdog(3000);
    const repeated = "Wait, let me check the portalCode inside DomainCache again carefully.\n";
    w1.feed(repeated, 15);
    w1.feed(repeated, 15);
    const t1 = w1.feed(repeated, 15);
    assert.equal(t1?.reason, "phrase_repetition");

    const w2 = new ThinkingLoopWatchdog(3000);
    let t2 = null;
    for (let i = 0; i < 10 && !t2; i++) {
      t2 = w2.feed(`Wait, let me reconsider angle #${i}. Actually, wait.\n`, 60);
    }
    assert.equal(t2?.reason, "dithering_spiral");

    const w3 = new ThinkingLoopWatchdog(500);
    const t3 = w3.feed("Long unique reasoning step.\n", 510);
    assert.equal(t3?.reason, "token_budget");

    const wDisabled = new ThinkingLoopWatchdog(0);
    assert.equal(wDisabled.feed(repeated, 5000), null);
  });

  it("extracts head + tail in extractUsefulExcerpt", () => {
    const w = new ThinkingLoopWatchdog(10000);
    w.feed("HEAD_MARKER " + "x".repeat(1500) + " TAIL_MARKER\n", 400);
    const ex = w.extractUsefulExcerpt(400);
    assert.ok(ex.includes("HEAD_MARKER"));
    assert.ok(ex.includes("TAIL_MARKER"));
  });

  it("unwraps nested MCP JSON cleanly", () => {
    const nested = JSON.stringify([
      { type: "text", text: JSON.stringify({ exit_code: 0, stdout: "ok\nline2" }) },
    ]);
    assert.equal(formatToolResultForUi(nested), "exit_code: 0\nok\nline2");
  });

  it("catches MCP -32001 timeouts and blocks >=3 identical calls", async () => {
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
    const impl = (wrapped[0] as unknown as { implementation: (p: Record<string, unknown>, c: unknown) => Promise<string> }).implementation;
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

describe("Adaptive 2-Phase Router (/fast, /deep, auto)", () => {
  it("routes short execution turns to fast_exec and deep questions to deep_reason", () => {
    assert.equal(selectAdaptivePhase("run it", 3000).phase, "fast_exec");
    assert.equal(selectAdaptivePhase("Prove this theorem", 3000).phase, "deep_reason");
    assert.equal(selectAdaptivePhase("Fix the race condition", 3000).phase, "deep_reason");
    assert.equal(
      selectAdaptivePhase("continue", 3000, { forcePhase: "deep_reason" }).phase,
      "deep_reason",
    );
    assert.equal(
      selectAdaptivePhase("analyze everything", 3000, { forcePhase: "fast_exec" }).phase,
      "fast_exec",
    );
  });
});

describe("Compaction, /learn parsing, and Plan/Learn persistence", () => {
  let prevHome: string | undefined;

  before(() => {
    prevHome = process.env.HOME;
    process.env.HOME = TEST_HOME;
  });

  after(() => {
    if (prevHome !== undefined) process.env.HOME = prevHome;
    fs.rmSync(TEST_HOME, { recursive: true, force: true });
  });

  it("strips <think> and LM Studio synthetic markers", () => {
    const raw =
      "<think>hidden</think>First__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_abc123__Final answer";
    assert.equal(stripReasoningMarkers(raw), "Final answer");
  });

  it("compacts oversized tool outputs while preserving system prefix and recent tail", () => {
    const res = runTsFallbackCompact({
      messages: [
        { role: "system", content: "System instructions." },
        { role: "user", content: "Initial goal" },
        { role: "tool", name: "sh_exec", content: "A".repeat(40_000) },
        { role: "user", content: "Recent question" },
      ],
      context_length: 8192,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 512,
      force: false,
    });
    assert.equal(res.compacted, true);
    assert.equal(res.messages[0].role, "system");
    assert.equal(res.messages[res.messages.length - 1].content, "Recent question");
    assert.ok(res.tokens_after < res.tokens_before);
  });

  it("parses /learn extraction output cleanly", () => {
    const sample =
      "## Rules\n- Never commit API keys\n- None.\n\n## Skill: lms-push\nDescription: Push plugin\n1. npm test\n2. lms push";
    const parsed = parseLearnExtraction(sample);
    assert.deepEqual(parsed.rules, ["Never commit API keys"]);
    assert.equal(parsed.skills.length, 1);
    assert.equal(parsed.skills[0].name, "lms-push");
  });

  it("persists rules/plans atomically and preserves KV prefix order", () => {
    clearAllRules();
    clearActivePlan();
    addRule("Never skip tests");
    addRule("never skip tests"); // dedup
    assert.equal(loadRules().length, 1);

    saveLearnedSkill("demo-skill", "Run demo", "1. Echo ok");
    const draft = saveActivePlan("Ship tests", "## Goal\nShip tests", "draft");
    assert.equal(loadActivePlan()?.status, "draft");
    const approved = approveActivePlan();
    assert.equal(approved?.status, "approved");

    const injected = injectPinnedPlan(
      injectLearnedMemory([{ role: "user", content: "hello" }]),
      loadActivePlan(),
    );
    const sys = injected[0].content;
    assert.ok(sys.indexOf("[LEARNED PERMANENT RULES") < sys.indexOf("[PINNED IMPLEMENTATION PLAN"));
    assert.ok(draft.filePath.endsWith(".md"));

    const rem = removeRuleByIndex(1);
    assert.equal(rem.remaining, 0);
  });
});
