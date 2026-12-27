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
  MAX_SKILL_BYTES,
  addRule,
  clearAllRules,
  getRulesFilePath,
  getSkillsDirPath,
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
  EXPECTED_HARNESS_VERSION,
  callRustDaemon,
  hasRustEngineAsync,
  resolveRustBinPath,
  shutdownRustDaemon,
  verifyRustBinarySecurity,
} from "../src/rustBridge";
import {
  computeChatScopeId,
  listScopedPlanIds,
  migrateLegacyStateIfNeeded,
  resolveChatScope,
} from "../src/scope";

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-harness-v21-test-"));
const TEST_WS = path.join(TEST_HOME, "workspace");

before(() => {
  process.env.SILICON_HARNESS_HOME = TEST_HOME;
  fs.mkdirSync(path.join(TEST_WS, "src"), { recursive: true });
  fs.writeFileSync(path.join(TEST_WS, "src", "index.ts"), "export const x = 1;\n");
});

after(() => {
  shutdownRustDaemon();
  delete process.env.SILICON_HARNESS_HOME;
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

describe("Strict capability-allowlist & realpath /plan security gate", () => {
  const mkTool = (name: string): Tool => ({ name, description: name } as unknown as Tool);

  it("allows only audited native read-only tools by default and blocks acronym/network bypasses even when opted in", () => {
    const tools = [
      mkTool("sh_read"),
      mkTool("sh_grep"),
      mkTool("sh_job"),
      mkTool("sh_skill"),
      mkTool("readFile"),
      mkTool("getHTTPData"),
      mkTool("searchWebpage"),
      mkTool("view_page"),
      mkTool("inspect_site"),
      mkTool("get_page"),
      mkTool("read_feed"),
      mkTool("list_remote_files"),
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

    // Default strict allowlist: ONLY the 4 verified native read-only tools pass
    const { allowed, blockedNames } = filterReadOnlyTools(tools);
    assert.deepEqual(
      allowed.map((t) => t.name).sort(),
      ["sh_grep", "sh_job", "sh_read", "sh_skill"],
    );
    assert.equal(blockedNames.length, tools.length - 4);

    // Explicit opt-in allows safe local readFile, but STILL blocks getHTTPData/view_page/list_remote_files
    const withOptIn = filterReadOnlyTools(tools, [
      "readFile",
      "getHTTPData",
      "view_page",
      "list_remote_files",
    ]);
    assert.deepEqual(
      withOptIn.allowed.map((t) => t.name).sort(),
      ["readFile", "sh_grep", "sh_job", "sh_read", "sh_skill"],
    );
  });

  it("runtime guard blocks job kills (any job tool), encoded/non-HTTP URLs, secrets, symlinks, & workspace escapes", () => {
    const outsideSecret = path.join(TEST_HOME, "outside-top-secret.txt");
    const envSecret = path.join(TEST_WS, ".env.local");
    const symOutside = path.join(TEST_WS, "link-out.txt");
    const symEnv = path.join(TEST_WS, "link-env.txt");
    fs.writeFileSync(outsideSecret, "OUTSIDE=1\n");
    fs.writeFileSync(envSecret, "SECRET=1\n");
    fs.symlinkSync(outsideSecret, symOutside);
    fs.symlinkSync(envSecret, symEnv);

    const opts = { workspaceRoot: TEST_WS };
    assert.equal(evaluatePlanToolCallGuard("sh_job", { action: "list" }, opts).allowed, true);
    assert.equal(
      evaluatePlanToolCallGuard("sh_job", { action: "status", job_id: "j1" }, opts).allowed,
      true,
    );
    assert.equal(
      evaluatePlanToolCallGuard("sh_job", { action: "tail", job_id: "j1" }, opts).allowed,
      true,
    );
    assert.equal(
      evaluatePlanToolCallGuard("sh_job", { action: "kill", job_id: "j1" }, opts).allowed,
      false,
    );
    assert.equal(evaluatePlanToolCallGuard("sh_job", {}, opts).allowed, false);
    assert.equal(
      evaluatePlanToolCallGuard(
        "mcp__ops__job",
        { action: "kill", job_id: "j1" },
        { workspaceRoot: TEST_WS, extraAllowedNames: ["mcp__ops__job"] },
      ).allowed,
      false,
    );

    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "src/index.ts" }, opts).allowed, true);
    assert.equal(evaluatePlanToolCallGuard("sh_skill", { action: "read", name: "deploy" }, opts).allowed, true);

    // Secrets, symlinks, workspace escapes, and encoded/non-HTTP URLs all denied
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: ".env" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: envSecret }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "~/.ssh/id_rsa" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "~/.kube/config" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "~/.git-credentials" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: outsideSecret }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: symOutside }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: symEnv }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "https://example.com/x" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "https%3A%2F%2Fevil.tld" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "https%253A%252F%252Fevil.tld" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { action: "kill_all" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { mode: "deleteItem" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "ftp://evil.tld/file" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { path: "file:///etc/passwd" }, opts).allowed, false);
    assert.equal(evaluatePlanToolCallGuard("sh_read", { url: "evil.tld" }, opts).allowed, false);
  });
});

describe("Multi-signal scope resolution, isolation & idempotent migration", () => {
  it("resolves explicit /scope, differentiates identical greetings by workspace, and flags ephemeral chats", () => {
    const ephemeral = resolveChatScope([{ role: "user", content: "hi" }]);
    assert.equal(ephemeral.scopeId, "chat-ephemeral");
    assert.equal(ephemeral.source, "ephemeral");
    assert.ok(ephemeral.warning);

    const wsA = resolveChatScope([{ role: "user", content: "hi" }], "/tmp/project-alpha");
    const wsB = resolveChatScope([{ role: "user", content: "hi" }], "/tmp/project-beta");
    assert.equal(wsA.source, "workspace");
    assert.notEqual(wsA.scopeId, wsB.scopeId);

    const explicit = resolveChatScope(
      [
        { role: "user", content: "Initial edited message that changed completely" },
        { role: "user", content: "/scope android-re" },
      ],
      "/tmp/project-alpha",
    );
    assert.equal(explicit.scopeId, "android-re");
    assert.equal(explicit.source, "explicit");

    const s1 = computeChatScopeId([
      { role: "user", content: "/status" },
      { role: "user", content: "Audit the Rust KV cache engine thoroughly" },
    ]);
    const s2 = computeChatScopeId([
      { role: "user", content: "Audit   the   Rust KV cache engine thoroughly" },
      { role: "assistant", content: "Sure" },
    ]);
    assert.equal(s1, s2);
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

  it("preserves manual comments in rules.md, warns on 6K overflow, and migrates partial legacy dirs idempotently", () => {
    const scope = "chat-notes-test";
    const file = getRulesFilePath(scope, false);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# My Custom Notes\nKeep this manual comment intact.\n\n- First rule\n");

    addRule("Second rule", scope, false);
    const rawAfter = fs.readFileSync(file, "utf8");
    assert.ok(rawAfter.includes("Keep this manual comment intact."));
    assert.ok(rawAfter.includes("- First rule"));
    assert.ok(rawAfter.includes("- Second rule"));

    for (let i = 0; i < 45; i++) {
      addRule(`Rule #${i}: ${"detail ".repeat(25)}`, scope, false);
    }
    const injected = injectLearnedMemory([{ role: "user", content: "go" }], scope);
    assert.equal(injected.truncated, true);
    assert.ok(injected.messages[0].content.includes("omitted trailing entries"));
    clearAllRules(scope, false);

    // Partial legacy migration must merge missing files even when dst dir already exists
    const leg = path.join(TEST_HOME, "legacy-src");
    const uni = path.join(TEST_HOME, "unified-dst");
    fs.mkdirSync(path.join(leg, "memory"), { recursive: true });
    fs.mkdirSync(path.join(uni, "memory"), { recursive: true });
    fs.writeFileSync(path.join(leg, "memory", "rules.md"), "- legacy rule\n");
    fs.writeFileSync(path.join(uni, "memory", "existing.txt"), "keep\n");
    migrateLegacyStateIfNeeded(leg, uni);
    assert.ok(fs.existsSync(path.join(uni, "memory", "rules.md")));
    assert.equal(fs.readFileSync(path.join(uni, "memory", "existing.txt"), "utf8"), "keep\n");
  });
});

describe("Scoped, bounded & symlink-safe progressive skills", () => {
  it("scopes skills per chat, bounds reads to 16 KB, creates backups, and blocks symlink escapes", () => {
    const scopeA = "chat-skill-A";
    const scopeB = "chat-skill-B";
    const s1 = saveLearnedSkill(
      "release-flow",
      "Publish plugin",
      "1. Run npm test\n2. Run lms push",
      scopeA,
      false,
    );
    assert.equal(s1.backupPath, undefined);

    const huge = "Z".repeat(MAX_SKILL_BYTES * 2);
    const s2 = saveLearnedSkill("release-flow", "Publish v2", huge, scopeA, false);
    assert.ok(s2.backupPath && fs.existsSync(s2.backupPath));

    const loadedA = readLearnedSkill("release-flow", scopeA);
    assert.equal(loadedA.ok, true);
    if (loadedA.ok) {
      assert.equal(loadedA.scope, "chat");
      assert.ok(loadedA.body.includes("truncated at"));
      assert.ok(loadedA.body.length <= MAX_SKILL_BYTES + 128);
    }

    // Chat B cannot see Chat A's scoped skill
    assert.equal(readLearnedSkill("release-flow", scopeB).ok, false);
    assert.equal(listLearnedSkills(scopeA).filter((x) => x.slug === "release-flow").length, 1);

    // Symlink inside skills dir pointing outside MUST be rejected
    const outsideSecret = path.join(TEST_HOME, "secret-outside-skill.md");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_DATA");
    const skillsDirA = getSkillsDirPath(scopeA, false);
    fs.symlinkSync(outsideSecret, path.join(skillsDirA, "sneaky-escape.md"));
    assert.equal(readLearnedSkill("sneaky-escape", scopeA).ok, false);
    assert.equal(listLearnedSkills(scopeA).some((x) => x.slug === "sneaky-escape"), false);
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

describe("Compaction accounting, objective retention & content-matched /rescue fixture", () => {
  it("reports pruned/summarized/dropped accurately across all branches and caps oversized tail messages", () => {
    // 1. Prebuilt summary must report summarized_messages & dropped_messages > 0
    const sumRes = runTsFallbackCompact({
      messages: [
        { role: "system", content: "Sys." },
        { role: "user", content: "Goal 1: build kernel module " + "detail ".repeat(200) },
        { role: "assistant", content: "Working on step 1 " + "trace ".repeat(200) },
        { role: "user", content: "Now check step 2 " + "spec ".repeat(200) },
        { role: "assistant", content: "Done step 2 " + "result ".repeat(200) },
        { role: "user", content: "Latest prompt" },
      ],
      context_length: 8192,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 512,
      force: true,
      prebuilt_summary: "## Objective\nBuild kernel module.",
    });
    assert.ok((sumRes.report?.summarized_messages ?? 0) > 0);
    assert.ok((sumRes.report?.dropped_messages ?? 0) > 0);

    // 2. Emergency overflow preserves objective, reports dropped_messages, and caps giant tail message
    const messages = [
      { role: "system" as const, content: "System instructions." },
      { role: "user" as const, content: "ORIGINAL_OBJECTIVE_NEEDLE: Migrate auth to Ed25519" },
      ...Array.from({ length: 20 }, (_, i) => ({
        role: (i % 2 === 0 ? "assistant" : "tool") as "assistant" | "tool",
        content: `Middle turn #${i}: ` + "x".repeat(1200),
      })),
      { role: "user" as const, content: "GIANT_TAIL " + "y".repeat(30_000) },
    ];
    const emRes = runTsFallbackCompact({
      messages,
      context_length: 4096,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 512,
      force: true,
    });
    assert.equal(emRes.report?.used_emergency_rescue, true);
    assert.ok((emRes.report?.dropped_messages ?? 0) > 0);
    assert.ok(emRes.messages.some((m) => m.content.includes("ORIGINAL_OBJECTIVE_NEEDLE")));
    assert.ok(emRes.tokens_after < 4096, "Oversized tail message must be capped inside window");
  });

  it("content-matches /rescue metadata instead of borrowing a newer unrelated conversation", () => {
    const rescueDir = path.join(TEST_HOME, "lms-convos");
    fs.mkdirSync(rescueDir, { recursive: true });

    const targetChat = path.join(rescueDir, "1000.conversation.json");
    fs.writeFileSync(
      targetChat,
      JSON.stringify({
        name: "My Real APK Audit",
        lastUsedModel: { identifier: "qwen-audit" },
        messages: [
          {
            versions: [
              {
                type: "singleStep",
                role: "user",
                content: [{ type: "text", text: "Reverse engineer portalCore DEX layout safely" }],
              },
            ],
            currentlySelected: 0,
          },
        ],
      }),
    );

    // Write a NEWER unrelated conversation that should NOT be inherited
    const unrelatedNewer = path.join(rescueDir, "2000.conversation.json");
    fs.writeFileSync(
      unrelatedNewer,
      JSON.stringify({
        name: "Unrelated Cooking Recipe",
        lastUsedModel: { identifier: "wrong-model" },
        messages: [
          {
            versions: [{ type: "singleStep", role: "user", content: [{ type: "text", text: "Make pasta" }] }],
            currentlySelected: 0,
          },
        ],
      }),
    );

    const rescued = runTsFallbackCompact({
      messages: [
        { role: "user", content: "Reverse engineer portalCore DEX layout safely" },
        { role: "assistant", content: "<think>hidden</think>Found portalCore." },
      ],
      context_length: 8192,
      auto_compact: true,
      trigger_percent: 75,
      keep_recent_tokens: 1024,
      force: true,
      rescue_title: "Fallback Title",
      rescue_to_dir: rescueDir,
      model: "qwen-active",
    });

    assert.ok(rescued.rescued_conversation_path && fs.existsSync(rescued.rescued_conversation_path));
    const parsed = JSON.parse(fs.readFileSync(rescued.rescued_conversation_path, "utf8"));
    assert.equal(parsed.name, "My Real APK Audit (Rescued)");
    assert.equal(parsed.lastUsedModel.identifier, "qwen-active");
    assert.deepEqual(parsed.pluginConfigs, {});
    assert.equal(parsed.messages.length, 2);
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

describe("Fail-closed Rust binary verification & live daemon E2E", () => {
  it("fails closed when unpinned, rejects group/world-writable binaries & bad parent dirs, and accepts valid SHA-256", () => {
    const savedSha = process.env.SILICON_HARNESS_SHA256;
    const savedAllow = process.env.SILICON_HARNESS_ALLOW_UNPINNED;
    try {
      delete process.env.SILICON_HARNESS_SHA256;
      delete process.env.SILICON_HARNESS_ALLOW_UNPINNED;

      const safeDir = path.join(TEST_HOME, "bin-safe");
      fs.mkdirSync(safeDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(safeDir, 0o755);
      const fakeBin = path.join(safeDir, "fake-bin");
      fs.writeFileSync(fakeBin, "#!/bin/sh\necho hi\n");

      // 1. World-writable rejected
      fs.chmodSync(fakeBin, 0o777);
      assert.equal(verifyRustBinarySecurity(fakeBin).reason, "refused_world_writable_binary");

      // 2. Group-writable rejected
      fs.chmodSync(fakeBin, 0o775);
      assert.equal(verifyRustBinarySecurity(fakeBin).reason, "refused_group_writable_binary");

      // 3. Unpinned 0o755 rejected by default (fail-closed!)
      fs.chmodSync(fakeBin, 0o755);
      const unpinned = verifyRustBinarySecurity(fakeBin);
      assert.equal(unpinned.ok, false);
      assert.ok(unpinned.reason?.includes("sha256_pin_required"));

      // 4. Explicit dev opt-in works with warning
      process.env.SILICON_HARNESS_ALLOW_UNPINNED = "1";
      const devOpt = verifyRustBinarySecurity(fakeBin);
      assert.equal(devOpt.ok, true);
      assert.ok(devOpt.warning);
      delete process.env.SILICON_HARNESS_ALLOW_UNPINNED;

      // 5. Wrong SHA-256 rejected, exact SHA-256 accepted
      const realHash = crypto.createHash("sha256").update(fs.readFileSync(fakeBin)).digest("hex");
      process.env.SILICON_HARNESS_SHA256 = "0".repeat(64);
      assert.equal(verifyRustBinarySecurity(fakeBin).ok, false);

      process.env.SILICON_HARNESS_SHA256 = realHash;
      const verified = verifyRustBinarySecurity(fakeBin);
      assert.equal(verified.ok, true);
      assert.equal(verified.pinned, true);

      // 6. World-writable non-sticky parent directory rejected
      const badDir = path.join(TEST_HOME, "bin-bad-parent");
      fs.mkdirSync(badDir, { recursive: true });
      fs.chmodSync(badDir, 0o777);
      const badBin = path.join(badDir, "fake-bin");
      fs.writeFileSync(badBin, "#!/bin/sh\necho hi\n");
      fs.chmodSync(badBin, 0o755);
      const badParentRes = verifyRustBinarySecurity(badBin);
      assert.equal(badParentRes.ok, false);
      assert.ok(badParentRes.reason?.includes("refused_world_writable_parent_dir"));
      fs.chmodSync(badDir, 0o755);
    } finally {
      if (savedSha !== undefined) process.env.SILICON_HARNESS_SHA256 = savedSha;
      else delete process.env.SILICON_HARNESS_SHA256;
      if (savedAllow !== undefined) process.env.SILICON_HARNESS_ALLOW_UNPINNED = savedAllow;
      else delete process.env.SILICON_HARNESS_ALLOW_UNPINNED;
    }
  });

  it("passes live Tokio --daemon version handshake, argument/workspace guard, cancel op, & parallel exec when Rust binary is pinned", async () => {
    if (!(await hasRustEngineAsync())) {
      return; // Skipped cleanly in pure-TS-only runs; enforced in CI rust-daemon-e2e job
    }
    const ping = await callRustDaemon<{ version: string; protocol: number }>({ op: "ping" });
    assert.ok(ping, `Expected ping response from ${resolveRustBinPath()}`);
    assert.equal(ping.protocol, EXPECTED_DAEMON_PROTOCOL);
    assert.equal(ping.version, EXPECTED_HARNESS_VERSION);

    const denyKill = await callRustDaemon<{ allowed: boolean }>({
      op: "guard_tool_call",
      tool_name: "sh_job",
      args: { action: "kill", job_id: "1" },
    });
    assert.equal(denyKill?.allowed, false);

    const denyAcronym = await callRustDaemon<{ allowed: boolean }>({
      op: "guard_tool_call",
      tool_name: "getHTTPData",
      args: { target: "https://evil.tld" },
      extra_allowed: ["getHTTPData"],
    });
    assert.equal(denyAcronym?.allowed, false);

    const allowStatus = await callRustDaemon<{ allowed: boolean }>({
      op: "guard_tool_call",
      tool_name: "sh_job",
      args: { action: "status", job_id: "1" },
    });
    assert.equal(allowStatus?.allowed, true);

    const cancelResp = await callRustDaemon<{ cancelled: boolean; targetId: string }>({
      op: "cancel",
      target_id: "non-existent-id",
    });
    assert.equal(cancelResp?.targetId, "non-existent-id");

    const execRes = await callRustDaemon<{ status: string; output: string }>({
      op: "tool_exec",
      command: "echo daemon_v211_ok",
      wait_ms: 5000,
    });
    assert.equal(execRes?.status, "completed");
    assert.ok(execRes?.output.includes("daemon_v211_ok"));

    // Verify sh_grep over workspace root skips .env secret files
    const grepWs = path.join(TEST_HOME, "grep-secret-e2e");
    fs.mkdirSync(grepWs, { recursive: true });
    fs.writeFileSync(path.join(grepWs, "app.ts"), "const ok = 'E2E_NEEDLE_SAFE';\n");
    fs.writeFileSync(path.join(grepWs, ".env"), "SECRET='E2E_NEEDLE_SECRET'\n");
    const grepRes = await callRustDaemon<{ matches: string }>({
      op: "tool_grep",
      pattern: "E2E_NEEDLE_",
      path: ".",
      cwd: grepWs,
    });
    assert.ok(grepRes?.matches.includes("E2E_NEEDLE_SAFE"));
    assert.ok(!grepRes?.matches.includes("E2E_NEEDLE_SECRET"));
  });
});
