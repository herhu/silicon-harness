import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Chat,
  type LLM,
  type LLMPredictionStats,
  type PredictionLoopHandlerController,
  type Tool,
} from "@lmstudio/sdk";
import { type ExecutionPhase, selectAdaptivePhase } from "./adaptiveMode";
import { configSchematics } from "./config";
import {
  type CompactBridgePayload,
  type CompactBridgeResponse,
  type WireMessage,
  runTsFallbackCompact,
} from "./fallback";
import { callRustCompactAsync, hasRustEngine } from "./rustBridge";
import {
  addRule,
  buildLearnExtractionPrompt,
  clearAllRules,
  clearPendingProposal,
  getRulesFilePath,
  getSkillsDirPath,
  injectLearnedMemory,
  listLearnedSkills,
  loadPendingProposal,
  loadRules,
  parseLearnExtraction,
  removeRuleByIndex,
  saveLearnedSkill,
  savePendingProposal,
} from "./learn";
import { ThinkingLoopWatchdog, wrapToolsForResilience } from "./loopGuard";
import { buildNativeWorkspaceTools } from "./nativeTools";
import {
  approveActivePlan,
  buildPlanGenerationInstruction,
  clearActivePlan,
  filterReadOnlyTools,
  injectPinnedPlan,
  loadActivePlan,
  saveActivePlan,
} from "./plan";

async function compactMessages(payload: CompactBridgePayload): Promise<CompactBridgeResponse> {
  if (hasRustEngine()) {
    try {
      const parsed = await callRustCompactAsync<Omit<CompactBridgeResponse, "engine">>(
        payload as unknown as Record<string, unknown>,
      );
      return { ...parsed, engine: "rust" };
    } catch {
      // Fall back cleanly to pure-TS engine
    }
  }
  return runTsFallbackCompact(payload);
}

function toWireMessages(history: Chat): WireMessage[] {
  const out: WireMessage[] = [];
  for (const msg of history.getMessagesArray()) {
    const role = msg.getRole();
    const text = (msg.getText() ?? "").trim();

    const toolReqs = msg.getToolCallRequests();
    const toolRes = msg.getToolCallResults();

    if (role === "tool" || toolRes.length > 0) {
      if (toolRes.length > 0) {
        for (const r of toolRes) {
          const content =
            typeof r.content === "string" ? r.content : JSON.stringify(r.content ?? "");
          if (content.trim()) {
            out.push({
              role: "tool",
              name: "mcp_tool",
              tool_call_id: r.toolCallId,
              content,
            });
          }
        }
      } else if (text) {
        out.push({ role: "tool", name: "mcp_tool", content: text });
      }
      continue;
    }

    if (role === "assistant" && toolReqs.length > 0) {
      const reqSummary = toolReqs
        .map((r) => `[tool_call ${r.name}(${JSON.stringify(r.arguments ?? {})})]`)
        .join("\n");
      const combined = text ? `${text}\n${reqSummary}` : reqSummary;
      out.push({ role: "assistant", content: combined });
      continue;
    }

    if (!text) continue;
    if (role === "system" || role === "user" || role === "assistant") {
      out.push({ role, content: text });
    }
  }
  return out;
}

function buildChatFromWire(messages: WireMessage[]): Chat {
  const chat = Chat.empty();
  for (const m of messages) {
    const role = m.role === "tool" ? "user" : m.role;
    const content = m.role === "tool" ? `[Tool ${m.name ?? "output"}]\n${m.content}` : m.content;
    chat.append(role, content);
  }
  return chat;
}

async function countExactTokens(source: unknown, chat: Chat): Promise<number | undefined> {
  if (!isRealModel(source)) return undefined;
  try {
    const formatted = await source.applyPromptTemplate(chat);
    const count = await source.countTokens(formatted);
    if (Number.isFinite(count) && count >= 0) return count;
  } catch {
    // Graceful fallback to estimates
  }
  return undefined;
}

function renderBar(ratio: number, width = 10): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "<1s";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

function formatTok(n: number, exact: boolean): string {
  return `${exact ? "" : "~"}${n.toLocaleString()}`;
}

interface LiveSlotTelemetry {
  kvKeepPct?: number;
  tokPerSec?: number;
}

function readLiveSlotTelemetry(sinceOffset: number): LiveSlotTelemetry {
  try {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const logDir = path.join(os.homedir(), ".lmstudio", "server-logs", `${yyyy}-${mm}`);
    const logFile = path.join(logDir, `${yyyy}-${mm}-${dd}.1.log`);
    if (!fs.existsSync(logFile)) return {};
    const stat = fs.statSync(logFile);
    const start = Math.max(sinceOffset, stat.size - 8192);
    const len = Math.max(0, stat.size - start);
    if (len === 0) return {};
    const fd = fs.openSync(logFile, "r");
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      const chunk = buf.toString("utf8");
      const out: LiveSlotTelemetry = {};
      const keepMatches = [...chunk.matchAll(/f_keep\s*=\s*([0-9.]+)/g)];
      if (keepMatches.length > 0) {
        const lastKeep = Number.parseFloat(keepMatches[keepMatches.length - 1][1]);
        if (Number.isFinite(lastKeep)) out.kvKeepPct = Math.round(lastKeep * 100);
      }
      const speedMatches = [...chunk.matchAll(/\/\s*([0-9.]+)\s+tokens per second/g)];
      if (speedMatches.length > 0) {
        const lastSpeed = Number.parseFloat(speedMatches[speedMatches.length - 1][1]);
        if (Number.isFinite(lastSpeed)) out.tokPerSec = Math.round(lastSpeed);
      }
      return out;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {};
  }
}

function currentLogByteOffset(): number {
  try {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const logFile = path.join(
      os.homedir(),
      ".lmstudio",
      "server-logs",
      `${yyyy}-${mm}`,
      `${yyyy}-${mm}-${dd}.1.log`,
    );
    return fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  } catch {
    return 0;
  }
}

function isRealModel(source: unknown): source is LLM {
  return (
    typeof source === "object" &&
    source !== null &&
    "getContextLength" in source &&
    "act" in source
  );
}

function cleanStreamReasoningChunk(text: string): string {
  return text.replace(/__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_[0-9a-fA-F]+__/g, "");
}

function buildRingDriftNote(rawPct: number, sentPct: number): string {
  return (
    `ℹ️ LM Studio's bottom-right ring counts the visible transcript (${rawPct}%), ` +
    `not what the model sees (${sentPct}%). Run /rescue anytime to reset the ring in a new session.`
  );
}

function buildToolPluginMap(tools: Tool[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const t of tools) {
    const anyT = t as unknown as { name?: string; pluginIdentifier?: string };
    if (anyT.name && anyT.pluginIdentifier) {
      map.set(anyT.name, anyT.pluginIdentifier);
    }
  }
  return map;
}

/**
 * Runs a fast anti-loop recovery pass after the ThinkingLoopWatchdog breaks a runaway `<think>` loop.
 * When tools are available, uses `source.act(...)` so the model executes real blue tool cards
 * instead of printing raw `<tool_call>` XML as plain text!
 */
async function runThinkingLoopRecovery(
  source: LLM,
  baseMessages: WireMessage[],
  watchdog: ThinkingLoopWatchdog,
  ctl: PredictionLoopHandlerController,
  tools: Tool[] = [],
  recordToolBlock?: (callId: number, block: ReturnType<typeof ctl.createContentBlock>, reqId?: string) => void,
): Promise<string> {
  const trip = watchdog.trip;
  if (!trip || ctl.abortSignal.aborted) return "";

  const recStatus = ctl.createStatus({
    status: "loading",
    text: `⚡ Thinking loop broken (${trip.detail}) — ${tools.length > 0 ? "executing next step directly..." : "generating final answer directly..."}`,
  });

  const excerpt = watchdog.extractUsefulExcerpt(1400);
  const recoveryChat = buildChatFromWire(baseMessages);
  recoveryChat.append(
    "user",
    `[ANTI-LOOP RECOVERY — DO NOT OVERTHINK OR REPEAT YOURSELF]\n` +
      `Your previous internal reasoning got stuck in a loop and was interrupted.\n` +
      `Useful notes already established:\n${excerpt}\n\n` +
      (tools.length > 0
        ? `Execute your next tool call immediately OR output your concise final answer right now with zero further <think> loops.`
        : `Output your concise, direct final answer right now with zero meta-commentary or further self-doubt.`),
  );

  let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
  const mainBlock = () => (activeBlock ??= ctl.createContentBlock());
  let finalText = "";

  if (tools.length > 0) {
    const toolPluginMap = buildToolPluginMap(tools);
    await source.act(recoveryChat, tools, {
      signal: ctl.abortSignal,
      repeatPenalty: 1.15,
      temperature: 0.6,
      contextOverflowPolicy: "stopAtLimit",
      onRoundStart: (roundIndex) => {
        if (roundIndex > 0) activeBlock = undefined;
      },
      onPredictionCompleted: (res) => {
        const text = (res.nonReasoningContent || res.content || "").trim();
        if (text) finalText = text;
      },
      onPredictionFragment: (frag) => {
        if (ctl.abortSignal.aborted) return;
        if (frag.reasoningType === "none") {
          finalText += frag.content;
          mainBlock().appendText(frag.content, { tokensCount: frag.tokensCount });
        }
      },
      onToolCallRequestFinalized: (_roundIndex, callId, info) => {
        if (ctl.abortSignal.aborted) return;
        const b = mainBlock();
        recordToolBlock?.(callId, b, info.toolCallRequest.id);
        b.appendToolRequest({
          callId,
          toolCallRequestId: info.toolCallRequest.id,
          name: info.toolCallRequest.name,
          parameters: info.toolCallRequest.arguments ?? {},
          pluginIdentifier: toolPluginMap.get(info.toolCallRequest.name),
        });
      },
    });
  } else {
    const pred = source.respond(recoveryChat, {
      repeatPenalty: 1.15,
      temperature: 0.6,
      maxTokens: 2048,
      contextOverflowPolicy: "stopAtLimit",
      onPredictionFragment: (frag) => {
        if (ctl.abortSignal.aborted) return;
        if (frag.reasoningType === "none") {
          finalText += frag.content;
          mainBlock().appendText(frag.content, { tokensCount: frag.tokensCount });
        }
      },
    });
    ctl.onAborted(() => void pred.cancel());
    await pred.result();
  }

  try {
    recStatus.setState({
      status: "done",
      text: `⚡ Recovered from thinking loop (${trip.detail})`,
    });
  } catch {
    // Ignore
  }
  return finalText.trim();
}

export async function predictionLoopHandler(
  ctl: PredictionLoopHandlerController,
): Promise<void> {
  try {
    await runHandler(ctl);
  } catch (error) {
    if (ctl.abortSignal.aborted) return;
    try {
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      const msg = error instanceof Error ? error.message : String(error);
      block.appendText(`silicon-harness error: ${msg.split(/\r?\n/)[0].slice(0, 300)}`);
    } catch {
      // Controller already closed
    }
  }
}

async function runHandler(ctl: PredictionLoopHandlerController): Promise<void> {
  const cfg = ctl.getPluginConfig(configSchematics);
  const source = await ctl.tokenSource();
  const history = await ctl.pullHistory();
  const wireMessages = toWireMessages(history);

  let contextLength = 32768;
  let modelId = "";
  if (isRealModel(source)) {
    modelId = source.identifier ?? "";
    try {
      const len = await source.getContextLength();
      if (len > 0) contextLength = len;
    } catch {
      // Fallback to 32768
    }
  }

  const lastMsg = wireMessages[wireMessages.length - 1];
  const lastText = lastMsg?.role === "user" ? lastMsg.content.trim() : "";
  const isSlash = lastText.startsWith("/");

  let isPlanCreationTurn = false;
  let planGoal = "";
  let forcedPhase: ExecutionPhase | undefined;
  let effectiveUserText = lastText;

  if (isSlash) {
    const parts = lastText.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const sub = (parts[1] ?? "").toLowerCase();
    const priorMessages = wireMessages.slice(0, -1);

    if (cmd === "/fast" || cmd === "/deep") {
      forcedPhase = cmd === "/fast" ? "fast_exec" : "deep_reason";
      effectiveUserText = lastText.replace(/^\/(?:fast|deep)\b/i, "").trim() || "continue";
    }

    if (cmd === "/help") {
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Silicon Harness — Slash Command Palette (0 token cost):\n` +
          `• /plan <goal>        — Read-only blueprint mode (blocks mutating tools, pins plan across /compact & /rescue)\n` +
          `• /plan show          — Show active pinned plan & file path\n` +
          `• /plan approve       — Unlock execution tools while keeping plan pinned (alias: /approve)\n` +
          `• /plan clear         — Clear active pinned plan\n` +
          `• /learn              — Extract reusable Rules & Skills from this chat (review before saving)\n` +
          `• /learn <rule>       — Save a permanent rule immediately (0 LLM calls, pinned across all chats)\n` +
          `• /learn save         — Persist the pending /learn proposal\n` +
          `• /learn list         — Show all learned Rules & Skills\n` +
          `• /learn remove <N>   — Remove rule #N  |  /learn clear — Clear all rules\n` +
          `• /compact [--deep]   — Tier-1 prune (or --deep native summary)\n` +
          `• /rescue [--deep]    — Reset a 100%-stuck UI context ring in a fresh LM Studio session\n` +
          `• /fast <prompt>      — Force FAST_EXEC (384-tok thinking cap) for this turn\n` +
          `• /deep <prompt>      — Force DEEP_REASON (full thinking cap) for this turn\n` +
          `• /status             — Exact model-tokenizer usage, plan, learned memory & loop guard status`,
      );
      return;
    }

    if (cmd === "/approve" || (cmd === "/plan" && sub === "approve")) {
      const approved = approveActivePlan();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      if (!approved) {
        block.appendText(
          "No active draft plan found. Run `/plan <goal>` first to generate a read-only blueprint.",
        );
      } else {
        block.appendText(
          `✅ Plan APPROVED — execution tools are now unlocked!\n` +
            `• Goal: ${approved.goal}\n` +
            `• File: ${approved.filePath}\n` +
            `• Pinned in Frozen KV Prefix (survives /compact & /rescue automatically).\n` +
            `Send your next message (e.g. "execute step 1") to begin.`,
        );
      }
      return;
    }

    if (cmd === "/plan" && sub === "show") {
      const active = loadActivePlan();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      if (!active) {
        block.appendText(
          "No active pinned plan. Run `/plan <goal>` to create a read-only architectural plan.",
        );
      } else {
        const badge =
          active.status === "approved"
            ? "APPROVED (Execution Unlocked)"
            : "DRAFT (Read-Only Mode — run /plan approve to unlock tools)";
        block.appendText(
          `Pinned Plan [${badge}]\n` + `• File: ${active.filePath}\n\n` + `${active.markdown}`,
        );
      }
      return;
    }

    if (cmd === "/plan" && sub === "clear") {
      const cleared = clearActivePlan();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      block.appendText(
        cleared
          ? "Cleared active pinned plan and returned to normal execution mode."
          : "No active pinned plan to clear.",
      );
      return;
    }

    if (cmd === "/learn") {
      const restText = lastText.replace(/^\/learn\b/i, "").trim();

      if (sub === "list" || sub === "show") {
        const rules = loadRules();
        const skills = listLearnedSkills();
        const pending = loadPendingProposal();
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        const rulesText =
          rules.length > 0
            ? rules.map((r, i) => `  ${i + 1}. ${r}`).join("\n")
            : "  (none yet — run `/learn` or `/learn <rule>`)";
        const skillsText =
          skills.length > 0
            ? skills
                .map((s) => `  • ${s.name}${s.description ? ` — ${s.description}` : ""} (${s.filePath})`)
                .join("\n")
            : "  (none yet)";
        const pendingNote = pending
          ? `\n• Pending proposal waiting: ${pending.rules.length} rule(s), ${pending.skills.length} skill(s) — run \`/learn save\` to persist.`
          : "";
        block.appendText(
          `Silicon Learned Memory:\n` +
            `• Rules (${rules.length}) [${getRulesFilePath()}]:\n${rulesText}\n` +
            `• Skills (${skills.length}) [${getSkillsDirPath()}]:\n${skillsText}${pendingNote}\n` +
            `• Commands: /learn, /learn <rule>, /learn save, /learn list, /learn remove <N>, /learn clear`,
        );
        return;
      }

      if (sub === "save" || sub === "approve") {
        const pending = loadPendingProposal();
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        if (!pending || (pending.rules.length === 0 && pending.skills.length === 0)) {
          block.appendText(
            "No pending `/learn` proposal to save. Run `/learn` to extract lessons from this chat, or `/learn <rule>` to save a rule directly.",
          );
          return;
        }
        let addedRules = 0;
        for (const r of pending.rules) {
          if (addRule(r).added) addedRules++;
        }
        const savedSkillPaths: string[] = [];
        for (const s of pending.skills) {
          savedSkillPaths.push(saveLearnedSkill(s.name, s.description, s.body));
        }
        clearPendingProposal();
        const skillLine =
          savedSkillPaths.length > 0
            ? `\n• Saved ${savedSkillPaths.length} skill(s): ${savedSkillPaths.join(", ")}`
            : "";
        block.appendText(
          `✅ Learned memory persisted!\n` +
            `• Added ${addedRules} new rule(s) to ${getRulesFilePath()} (total: ${loadRules().length})${skillLine}\n` +
            `• Permanent rules are now pinned in the Frozen KV Prefix across all chats, /compact, and /rescue.`,
        );
        return;
      }

      if (sub === "remove" || sub === "delete" || sub === "rm") {
        const idx = Number.parseInt(parts[2] ?? "", 10);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        if (!Number.isFinite(idx) || idx < 1) {
          block.appendText("Usage: `/learn remove <number>` (see numbers via `/learn list`).");
          return;
        }
        const res = removeRuleByIndex(idx);
        block.appendText(
          res.removed
            ? `Removed rule #${idx}: "${res.removed}" (${res.remaining} rule(s) remaining).`
            : `No rule found at #${idx} (currently ${res.remaining} rule(s)).`,
        );
        return;
      }

      if (sub === "clear") {
        const removedCount = clearAllRules();
        clearPendingProposal();
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          `Cleared ${removedCount} learned rule(s) from ${getRulesFilePath()}. (Saved skill files in ${getSkillsDirPath()} were kept.)`,
        );
        return;
      }

      if (restText.length > 0) {
        const res = addRule(restText);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          res.added
            ? `✅ Rule learned & pinned (${res.total} total) in ${res.filePath}:\n• ${restText}\n(Active across all chats, /compact, and /rescue.)`
            : `Rule already exists in ${res.filePath} (${res.total} total).`,
        );
        return;
      }

      if (!isRealModel(source)) {
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          "Auto-extraction requires a loaded LLM. Use `/learn <rule>` to save a rule directly with 0 LLM calls.",
        );
        return;
      }

      const status = ctl.createStatus({
        status: "loading",
        text: "Analyzing conversation for reusable rules & skills...",
      });

      const prePrune = await compactMessages({
        messages: priorMessages,
        context_length: contextLength,
        auto_compact: true,
        trigger_percent: cfg.get("triggerPercent"),
        keep_recent_tokens: cfg.get("keepRecentTokens"),
        force: true,
        force_deep: false,
        model: modelId,
      });

      const learnChat = buildChatFromWire(prePrune.messages);
      learnChat.append("user", buildLearnExtractionPrompt());

      const pred = source.respond(learnChat, {
        maxTokens: 1000,
        temperature: 0.2,
        repeatPenalty: 1.12,
        contextOverflowPolicy: "truncateMiddle",
      });
      ctl.onAborted(() => void pred.cancel());
      const res = await pred;
      const rawOutput = (res.nonReasoningContent || res.content || "").trim();
      const proposal = parseLearnExtraction(rawOutput);
      savePendingProposal(proposal);

      status.setState({
        status: "done",
        text: `Proposed ${proposal.rules.length} rule(s) & ${proposal.skills.length} skill(s) — review & run /learn save`,
      });

      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-learn" },
      });
      block.appendText(
        `Learning Proposal (NOT saved yet — review first):\n\n` +
          `${proposal.rawMarkdown || "(No reusable rules or skills detected in this chat.)"}\n\n` +
          `---\n` +
          `Run \`/learn save\` to persist into ${getRulesFilePath()} (and ~/.silicon-harness/memory/skills/), or ignore to discard.`,
      );
      return;
    }

    if (cmd === "/plan") {
      isPlanCreationTurn = true;
      planGoal = lastText.replace(/^\/plan\b/i, "").trim();
    }

    if (cmd === "/status" || cmd === "/usage") {
      const activePlan = loadActivePlan();
      const learnedRulesCount = loadRules().length;
      const learnedSkillsCount = listLearnedSkills().length;
      const messagesWithPlan = injectPinnedPlan(injectLearnedMemory(priorMessages), activePlan);
      const resp = await compactMessages({
        messages: messagesWithPlan,
        context_length: contextLength,
        auto_compact: false,
        trigger_percent: cfg.get("triggerPercent"),
        keep_recent_tokens: cfg.get("keepRecentTokens"),
        force: false,
        model: modelId,
      });

      const exactRaw = await countExactTokens(source, buildChatFromWire(priorMessages));
      const exactNormalized = await countExactTokens(source, buildChatFromWire(resp.messages));
      const rawTok = exactRaw ?? resp.tokens_before;
      const normTok = exactNormalized ?? resp.tokens_after;
      const isExact = exactNormalized !== undefined;
      const rawPct = Math.round((rawTok / contextLength) * 100);
      const normPct = Math.round((normTok / contextLength) * 100);
      const engineLabel =
        resp.engine === "rust"
          ? "Rust silicon-harness (native)"
          : "TypeScript built-in (zero-dependency)";
      const planLine = activePlan
        ? `${activePlan.status.toUpperCase()} (${activePlan.status === "draft" ? "Read-Only" : "Execution"}) — ${activePlan.filePath}`
        : "none";
      const loopCap = cfg.get("maxThinkingTokens");

      const driftLine =
        rawPct >= 80 && rawPct - normPct >= 10
          ? `\n• ${buildRingDriftNote(rawPct, normPct)}`
          : "";

      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Silicon Harness Status:\n` +
          `• Model: ${modelId || "unknown"} (context: ${contextLength.toLocaleString()} tok)\n` +
          `• Engine: ${engineLabel}\n` +
          `• Active Plan: ${planLine}\n` +
          `• Learned Memory: ${learnedRulesCount} rule(s), ${learnedSkillsCount} skill(s) (${getRulesFilePath()})\n` +
          `• Loop Guard: ${loopCap > 0 ? `ON (cap ${loopCap.toLocaleString()} reasoning tok + phrase/dither/MCP timeout shield)` : "OFF (MCP timeout shield still ON)"}\n` +
          `• Visible transcript: ${formatTok(rawTok, exactRaw !== undefined)} tok (${rawPct}%)\n` +
          `• Real prompt (sent to model): ${formatTok(normTok, isExact)} tok ${renderBar(normTok / contextLength)} ${normPct}%${isExact ? " (model tokenizer verified)" : ""}\n` +
          `• Knobs: auto=${cfg.get("autoCompact")} | trigger=${cfg.get("triggerPercent")}% | keep_recent=${cfg.get("keepRecentTokens")} tok${driftLine}\n` +
          `• Type /help for all slash commands.`,
      );
      return;
    }

    if (cmd === "/compact" || cmd === "/compress" || cmd === "/rescue") {
      const forceDeep = parts.includes("--deep");
      const isRescue = cmd === "/rescue";
      const activePlan = loadActivePlan();
      const baseWithPlan = injectPinnedPlan(injectLearnedMemory(priorMessages), activePlan);

      const status = ctl.createStatus({
        status: "loading",
        text: forceDeep
          ? "Running native SDK deep summary (collapsing to ~6K tok)..."
          : isRescue
            ? "Rescuing chat into a fresh low-context LM Studio session..."
            : "Running HybridThreeTier compaction...",
      });

      let prebuiltSummary: string | undefined;
      if (forceDeep && isRealModel(source)) {
        const prePrune = await compactMessages({
          messages: baseWithPlan,
          context_length: contextLength,
          auto_compact: true,
          trigger_percent: cfg.get("triggerPercent"),
          keep_recent_tokens: cfg.get("keepRecentTokens"),
          force: true,
          force_deep: false,
          model: modelId,
        });
        const sumChat = buildChatFromWire(prePrune.messages);
        sumChat.append(
          "user",
          "[COMPACTION REQUEST — DO NOT CALL TOOLS]\n" +
            "Produce ONE concise technical handoff summarizing everything accomplished so far so we can reset the context window cleanly.\n" +
            "Preserve ALL exact file paths, URLs, SHA-256 hashes, ports, commands, numbers, and negative constraints.\n" +
            "Use these exact Markdown sections:\n" +
            "## Objective\n## Constraints & Rules\n## Verified Facts & Artifacts\n## Work State & Next Move",
        );
        const pred = source.respond(sumChat, {
          maxTokens: 1200,
          temperature: 0.15,
          repeatPenalty: 1.12,
          contextOverflowPolicy: "truncateMiddle",
        });
        ctl.onAborted(() => void pred.cancel());
        const res = await pred;
        prebuiltSummary = (res.nonReasoningContent || res.content || "").trim();
      }

      const resp = await compactMessages({
        messages: baseWithPlan,
        context_length: contextLength,
        auto_compact: true,
        trigger_percent: cfg.get("triggerPercent"),
        keep_recent_tokens: cfg.get("keepRecentTokens"),
        force: true,
        force_deep: forceDeep && !prebuiltSummary,
        prebuilt_summary: prebuiltSummary,
        rescue_title: isRescue ? "Rescued Chat" : undefined,
        rescue_to_dir: isRescue
          ? path.join(os.homedir(), ".lmstudio", "conversations")
          : undefined,
        model: modelId,
      });

      const exactBefore = await countExactTokens(source, buildChatFromWire(priorMessages));
      const exactAfter = await countExactTokens(source, buildChatFromWire(resp.messages));
      const tokBefore = exactBefore ?? resp.tokens_before;
      const tokAfter = exactAfter ?? resp.tokens_after;
      const isExact = exactBefore !== undefined && exactAfter !== undefined;
      const rawPct = Math.round((tokBefore / contextLength) * 100);
      const afterPct = Math.round((tokAfter / contextLength) * 100);
      const savedTok = Math.max(0, tokBefore - tokAfter);
      const savedPct = tokBefore > 0 ? Math.round((savedTok / tokBefore) * 100) : 0;

      status.setState({
        status: "done",
        text: `Compacted ${formatTok(tokBefore, isExact)} → ${formatTok(tokAfter, isExact)} tok ${renderBar(tokAfter / contextLength)} ${afterPct}% (-${savedPct}%) in ${Math.round(resp.report?.latency_ms ?? 0)}ms`,
      });

      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      const archiveLine =
        resp.engine === "rust"
          ? `\n• Verbatim history archived in ~/.harness-compact/lineage.sqlite`
          : `\n• Engine: built-in TypeScript fallback (install Rust silicon-harness for SQLite FTS5 archive)`;
      const planPreservedLine = activePlan
        ? `\n• Pinned plan (${activePlan.status.toUpperCase()}) preserved in Frozen KV Prefix.`
        : "";
      const rescueNote = resp.rescued_conversation_path
        ? `\n• Fresh low-context LM Studio session created: ${resp.rescued_conversation_path}\n  (Switch to it in the left sidebar — your model, plugins, learned rules & pinned plan carry over!)`
        : rawPct >= 80 && rawPct - afterPct >= 10
          ? `\n• ${buildRingDriftNote(rawPct, afterPct)}`
          : "";

      block.appendText(
        `Silicon Harness Compact (${resp.report?.strategy ?? "hybrid_three_tier"}):\n` +
          `• Tokens${isExact ? " (model tokenizer verified)" : ""}: ${formatTok(tokBefore, isExact)} → ${formatTok(tokAfter, isExact)} tok ${renderBar(tokAfter / contextLength)} ${afterPct}% (saved ${savedTok.toLocaleString()} tok, ${Math.round(resp.report?.latency_ms ?? 0)}ms, llm_calls=${resp.report?.llm_calls ?? 0})` +
          archiveLine +
          planPreservedLine +
          rescueNote,
      );
      return;
    }
  }

  let toolSession: { tools: Tool[]; [Symbol.dispose](): void } | undefined;
  if (isRealModel(source)) {
    try {
      toolSession = (await ctl.startToolUseSession()) as unknown as {
        tools: Tool[];
        [Symbol.dispose](): void;
      };
    } catch {
      toolSession = undefined;
    }
  }

  try {
    const activePlan = loadActivePlan();
    const isReadOnlyPlanMode = isPlanCreationTurn || activePlan?.status === "draft";

    const mcpTools = toolSession?.tools ?? [];
    const nativeTools = cfg.get("nativeWorkspaceTools") ? buildNativeWorkspaceTools() : [];
    const rawTools = [...nativeTools, ...mcpTools];
    let effectiveTools = rawTools;
    let blockedToolNames: string[] = [];

    if (isReadOnlyPlanMode) {
      const gated = filterReadOnlyTools(rawTools);
      effectiveTools = gated.allowed;
      blockedToolNames = gated.blockedNames;

      const blockedPreview =
        blockedToolNames.length > 0
          ? ` (${blockedToolNames.slice(0, 4).join(", ")}${blockedToolNames.length > 4 ? ", …" : ""})`
          : "";
      ctl.createStatus({
        status: "done",
        text: isPlanCreationTurn
          ? `🔒 PLAN MODE (Read-Only): ${effectiveTools.length} read-only tools enabled · ${blockedToolNames.length} mutating tools blocked${blockedPreview}`
          : `🔒 PLAN MODE (Draft · Read-Only): ${effectiveTools.length} read-only tools · ${blockedToolNames.length} mutating blocked (run /plan approve to unlock)`,
      });
    }

    // Track active tool-call blocks by callId so we can populate their blue UI Result card cleanly
    const toolBlocks = new Map<
      number,
      { block: ReturnType<typeof ctl.createContentBlock>; reqId?: string }
    >();
    const recordToolBlock = (
      callId: number,
      block: ReturnType<typeof ctl.createContentBlock>,
      reqId?: string,
    ) => {
      toolBlocks.set(callId, { block, reqId });
    };

    // Adaptive 2-Phase Router: FAST_EXEC (384 thinking cap) vs DEEP_REASON (full cap)
    // Respects user preset sampling (`temperature` / `repeatPenalty`) and supports /fast & /deep overrides.
    const phase = selectAdaptivePhase(effectiveUserText, cfg.get("maxThinkingTokens"), {
      isPlanTurn: isPlanCreationTurn,
      hasActiveApprovedPlan: activePlan?.status === "approved",
      forcePhase: forcedPhase,
    });

    // Live Under-the-Hood Telemetry HUD (shows phase, round, tok/s, thinking progress, and tool timer)
    let hudStatus: ReturnType<typeof ctl.createStatus> | undefined;
    const setHudText = (status: "loading" | "done" | "error", text: string) => {
      try {
        if (!hudStatus) {
          hudStatus = ctl.createStatus({ status, text });
        } else {
          hudStatus.setState({ status, text });
        }
      } catch {
        // Ignore if controller closed
      }
    };

    // Wrap every tool with Identical Tool-Call Loop Guard + Live Tool Timer + Device-Reconnect Pause + MCP Shield + Pretty Result Card
    const toolPluginMap = buildToolPluginMap(effectiveTools);
    const resilientTools = wrapToolsForResilience(effectiveTools, ctl, {
      maxIdenticalCalls: 3,
      onToolStatus: (text) => setHudText("loading", text),
      onToolResult: (callId, formattedUiText) => {
        if (callId === undefined) return;
        const entry = toolBlocks.get(callId);
        if (!entry) return;
        entry.block.appendToolResult({
          callId,
          toolCallRequestId: entry.reqId,
          content: formattedUiText,
        });
      },
    });

    // Prefix-Stability Ordering: Learned Permanent Rules → Pinned Plan → Conversation History
    let preparedWire: WireMessage[];
    if (isPlanCreationTurn) {
      const priorOnly = injectLearnedMemory(wireMessages.slice(0, -1));
      const allowedNames = resilientTools.map((t) => t.name).filter(Boolean);
      preparedWire = [
        ...priorOnly,
        {
          role: "user",
          content: buildPlanGenerationInstruction(planGoal, allowedNames),
        },
      ];
    } else {
      preparedWire = injectPinnedPlan(injectLearnedMemory(wireMessages), activePlan);
      if (phase.tailDirective && preparedWire.length > 0) {
        const lastIdx = preparedWire.length - 1;
        if (preparedWire[lastIdx].role === "user") {
          preparedWire = [
            ...preparedWire.slice(0, lastIdx),
            {
              ...preparedWire[lastIdx],
              content: `${preparedWire[lastIdx].content}\n\n${phase.tailDirective}`,
            },
          ];
        }
      }
    }

    const compactResp = await compactMessages({
      messages: preparedWire,
      context_length: contextLength,
      auto_compact: cfg.get("autoCompact"),
      trigger_percent: cfg.get("triggerPercent"),
      keep_recent_tokens: cfg.get("keepRecentTokens"),
      force: false,
      model: modelId,
    });

    if (ctl.abortSignal.aborted) return;

    const view = buildChatFromWire(compactResp.messages);

    const [exactRawTok, exactSentTok] = await Promise.all([
      countExactTokens(source, history),
      countExactTokens(source, view),
    ]);
    if (ctl.abortSignal.aborted) return;

    const rawTok = exactRawTok ?? compactResp.tokens_before;
    const sentTok = exactSentTok ?? compactResp.tokens_after;
    const hasExactTok = exactSentTok !== undefined;
    const rawPct = Math.round((rawTok / contextLength) * 100);
    const sentPct = Math.round((sentTok / contextLength) * 100);

    const prefillStartMs = Date.now();
    const logStartOffset = currentLogByteOffset();
    const prefillLabel = compactResp.compacted
      ? `Silicon Harness (${formatTok(rawTok, exactRawTok !== undefined)} → ${formatTok(sentTok, hasExactTok)} tok, ${sentPct}%) — prefilling [░░░░░░░░░░] 0%`
      : `Silicon Harness (${formatTok(sentTok, hasExactTok)} tok, ${sentPct}%) — prefilling [░░░░░░░░░░] 0%`;
    const prefillStatus = ctl.createStatus({
      status: "loading",
      text: prefillLabel,
    });
    let prefillDone = false;
    let lastKvKeepPct: number | undefined;
    let verifiedStats: LLMPredictionStats | undefined;

    const updatePrefillProgress = (progress: number) => {
      if (prefillDone || ctl.abortSignal.aborted) return;
      const p = Math.max(0, Math.min(1, progress));
      const elapsedSec = (Date.now() - prefillStartMs) / 1000;
      const etaStr = p > 0.03 ? ` · ETA ~${formatEta((elapsedSec / p) * (1 - p))}` : "";
      const tel = readLiveSlotTelemetry(logStartOffset);
      if (tel.kvKeepPct !== undefined) lastKvKeepPct = tel.kvKeepPct;
      const kvStr = lastKvKeepPct !== undefined ? ` · KV reuse ${lastKvKeepPct}%` : "";
      const speedStr = tel.tokPerSec !== undefined ? ` · ${tel.tokPerSec} tok/s` : "";
      try {
        prefillStatus.setState({
          status: "loading",
          text: `Prefilling ${formatTok(sentTok, hasExactTok)} tok ${renderBar(p)} ${Math.round(p * 100)}%${speedStr}${kvStr}${etaStr}`,
        });
      } catch {
        // Ignore
      }
    };

    const renderFinalReceipt = (stats?: LLMPredictionStats) => {
      if (stats) verifiedStats = stats;
      const enginePromptTok = verifiedStats?.promptTokensCount;
      const effectiveTok = enginePromptTok ?? sentTok;
      const effectivePct = Math.round((effectiveTok / contextLength) * 100);
      const savedTok = Math.max(0, rawTok - effectiveTok);

      const tel = readLiveSlotTelemetry(logStartOffset);
      if (tel.kvKeepPct !== undefined) lastKvKeepPct = tel.kvKeepPct;
      const kvStr = lastKvKeepPct !== undefined ? ` · KV reuse ${lastKvKeepPct}%` : "";

      const ttftSec =
        verifiedStats?.timeToFirstTokenSec ?? Math.max(0.1, (Date.now() - prefillStartMs) / 1000);
      const ttftStr = ` · TTFT ${ttftSec < 10 ? `${ttftSec.toFixed(1)}s` : formatEta(ttftSec)}`;

      const savedStr =
        savedTok >= 250 ? ` (saved ${savedTok.toLocaleString()} tok vs transcript)` : "";
      const verifiedStr =
        enginePromptTok !== undefined
          ? ` · llama.cpp verified: ${enginePromptTok.toLocaleString()} tok`
          : hasExactTok
            ? " · tokenizer verified"
            : "";
      const planBadge = activePlan
        ? activePlan.status === "approved"
          ? " · 📋 Plan: APPROVED"
          : " · 🔒 Plan: DRAFT"
        : isPlanCreationTurn
          ? " · 🔒 Plan: DRAFT"
          : "";

      const displayTok =
        enginePromptTok !== undefined
          ? enginePromptTok.toLocaleString()
          : formatTok(sentTok, hasExactTok);

      try {
        prefillStatus.setState({
          status: "done",
          text: `Real context: ${displayTok} / ${contextLength.toLocaleString()} tok ${renderBar(effectiveTok / contextLength)} ${effectivePct}%${savedStr}${verifiedStr}${kvStr}${ttftStr}${planBadge} · ${phase.phase === "fast_exec" ? "⚡ FAST_EXEC" : "🧠 DEEP_REASON"}`,
        });
      } catch {
        // Ignore
      }
    };

    const markPrefillDone = () => {
      if (!prefillDone) {
        prefillDone = true;
        renderFinalReceipt();
      }
    };

    let driftNoteShown = false;
    const maybeShowRingDriftNote = () => {
      if (driftNoteShown || ctl.abortSignal.aborted) return;
      const effectiveTok = verifiedStats?.promptTokensCount ?? sentTok;
      const effectivePct = Math.round((effectiveTok / contextLength) * 100);
      if (rawPct >= 80 && rawPct - effectivePct >= 10) {
        driftNoteShown = true;
        try {
          ctl.createStatus({
            status: "done",
            text: buildRingDriftNote(rawPct, effectivePct),
          });
        } catch {
          // Ignore
        }
      }
    };

    const loopAbort = new AbortController();
    ctl.onAborted(() => {
      loopAbort.abort();
      if (!prefillDone) {
        prefillDone = true;
        try {
          prefillStatus.setState({ status: "canceled", text: "Prefill canceled" });
        } catch {
          // Ignore
        }
      }
    });

    const watchdog = new ThinkingLoopWatchdog(phase.thinkingCap);
    let generatedOutput = "";
    let currentRound = 1;
    let genTokInRound = 0;
    let genStartMs = Date.now();
    let lastHudUpdateMs = 0;

    const updateGenHud = (isThinking: boolean) => {
      const now = Date.now();
      if (now - lastHudUpdateMs < 1200) return;
      lastHudUpdateMs = now;
      const elapsedSec = Math.max(0.5, (now - genStartMs) / 1000);
      const tps = (genTokInRound / elapsedSec).toFixed(1);
      const modeTag = phase.phase === "fast_exec" ? "⚡ FAST_EXEC" : "🧠 DEEP";
      const capStr = phase.thinkingCap > 0 ? `/${phase.thinkingCap.toLocaleString()}` : "";
      const detail = isThinking
        ? `Thinking ${watchdog.totalReasoningTokens.toLocaleString()}${capStr} tok`
        : `Generating ${genTokInRound} tok`;
      setHudText("loading", `${modeTag} · Round ${currentRound} · ${detail} · ${tps} tok/s`);
    };

    const maybePersistPlan = () => {
      if (ctl.abortSignal.aborted) return;
      const trimmed = generatedOutput.trim();
      if (!trimmed) return;

      if (isPlanCreationTurn) {
        const saved = saveActivePlan(planGoal || "Conversation Plan", trimmed, "draft");
        try {
          ctl.createStatus({
            status: "done",
            text: `📋 Plan saved (${saved.filePath}) & pinned to Frozen KV Prefix (survives /compact & /rescue). Refine in chat or type /plan approve to unlock execution.`,
          });
        } catch {
          // Ignore
        }
      } else if (
        activePlan?.status === "draft" &&
        (trimmed.includes("## Ordered Execution Steps") || trimmed.includes("## Goal"))
      ) {
        const updated = saveActivePlan(activePlan.goal, trimmed, "draft");
        try {
          ctl.createStatus({
            status: "done",
            text: `📋 Draft plan updated (${updated.filePath}). Type /plan approve when ready to unlock execution.`,
          });
        } catch {
          // Ignore
        }
      }
    };

    if (!isRealModel(source)) {
      const block = ctl.createContentBlock();
      await source.respond(view, {
        signal: ctl.abortSignal,
        onPredictionFragment: (frag) => {
          markPrefillDone();
          generatedOutput += frag.content;
          block.appendText(frag.content);
        },
      });
      markPrefillDone();
      maybePersistPlan();
      maybeShowRingDriftNote();
      return;
    }

    if (resilientTools.length === 0) {
      let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
      let thinkingBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
      const mainBlock = () => (activeBlock ??= ctl.createContentBlock());

      const pred = source.respond(view, {
        contextOverflowPolicy: "stopAtLimit",
        onPromptProcessingProgress: (progress) => updatePrefillProgress(progress),
        onPredictionFragment: (fragment) => {
          markPrefillDone();
          if (loopAbort.signal.aborted) return;
          genTokInRound += Math.max(1, fragment.tokensCount || 1);
          if (fragment.reasoningType === "none") {
            thinkingBlock = undefined;
            generatedOutput += fragment.content;
            mainBlock().appendText(fragment.content, { tokensCount: fragment.tokensCount });
            updateGenHud(false);
          } else {
            thinkingBlock ??= ctl.createContentBlock({
              includeInContext: false,
              style: { type: "thinking" },
            });
            const cleanThink = cleanStreamReasoningChunk(fragment.content);
            if (cleanThink) {
              thinkingBlock.appendText(cleanThink, { tokensCount: fragment.tokensCount });
            }
            if (fragment.reasoningType === "reasoning") {
              const tripped = watchdog.feed(cleanThink, fragment.tokensCount);
              updateGenHud(true);
              if (tripped) {
                loopAbort.abort();
                void pred.cancel();
              }
            }
          }
        },
      });
      loopAbort.signal.addEventListener("abort", () => void pred.cancel(), { once: true });

      try {
        const res = await pred.result();
        if (!watchdog.trip) {
          generatedOutput = (res.nonReasoningContent || res.content || generatedOutput).trim();
          prefillDone = true;
          renderFinalReceipt(res.stats);
          setHudText(
            "done",
            `${phase.phase === "fast_exec" ? "⚡ FAST_EXEC" : "🧠 DEEP"} done · ${res.stats?.predictedTokensCount ?? genTokInRound} tok @ ${(res.stats?.tokensPerSecond ?? 0).toFixed(1)} tok/s`,
          );
        }
      } catch (err) {
        if (!watchdog.trip) throw err;
      }

      if (watchdog.trip && !ctl.abortSignal.aborted) {
        markPrefillDone();
        const recovered = await runThinkingLoopRecovery(source, compactResp.messages, watchdog, ctl);
        if (recovered) generatedOutput = recovered;
      }

      maybePersistPlan();
      maybeShowRingDriftNote();
      return;
    }

    let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
    let thinkingBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
    const mainBlock = () => (activeBlock ??= ctl.createContentBlock());

    try {
      await source.act(view, resilientTools, {
        signal: loopAbort.signal,
        allowParallelToolExecution: true,
        contextOverflowPolicy: "stopAtLimit",
        onPromptProcessingProgress: (roundIndex, progress) => {
          if (roundIndex === 0) {
            updatePrefillProgress(progress);
          } else {
            setHudText(
              "loading",
              `${phase.phase === "fast_exec" ? "⚡ FAST_EXEC" : "🧠 DEEP"} · Round ${roundIndex + 1} prefilling ${Math.round(progress * 100)}%...`,
            );
          }
        },
        onPredictionCompleted: (predictionResult) => {
          prefillDone = true;
          const text = (predictionResult.nonReasoningContent || predictionResult.content || "").trim();
          if (text) generatedOutput = text;
          renderFinalReceipt(predictionResult.stats);
          const s = predictionResult.stats;
          setHudText(
            "done",
            `${phase.phase === "fast_exec" ? "⚡ FAST_EXEC" : "🧠 DEEP"} · Round ${currentRound} · ${s?.predictedTokensCount ?? genTokInRound} tok @ ${(s?.tokensPerSecond ?? 0).toFixed(1)} tok/s`,
          );
        },
        handleInvalidToolRequest: (error, request) => {
          markPrefillDone();
          if (ctl.abortSignal.aborted) return;
          const firstLine = (error.message || String(error)).split(/\r?\n/)[0].slice(0, 200);
          ctl.createStatus({
            status: "error",
            text: `Invalid tool call${request ? ` (${request.name})` : ""}: ${firstLine}`,
          });
          if (!request) {
            return undefined;
          }
          return `Tool call error: ${firstLine}. Fix arguments and retry.`;
        },
        onRoundStart: (roundIndex) => {
          currentRound = roundIndex + 1;
          genTokInRound = 0;
          genStartMs = Date.now();
          if (roundIndex > 0) {
            activeBlock = undefined;
            setHudText(
              "loading",
              `${phase.phase === "fast_exec" ? "⚡ FAST_EXEC" : "🧠 DEEP"} · Round ${currentRound} starting...`,
            );
          }
        },
        onPredictionFragment: (fragment) => {
          markPrefillDone();
          if (loopAbort.signal.aborted) return;
          genTokInRound += Math.max(1, fragment.tokensCount || 1);
          if (fragment.reasoningType === "none") {
            thinkingBlock = undefined;
            mainBlock().appendText(fragment.content, { tokensCount: fragment.tokensCount });
            updateGenHud(false);
          } else {
            thinkingBlock ??= ctl.createContentBlock({
              includeInContext: false,
              style: { type: "thinking" },
            });
            const cleanThink = cleanStreamReasoningChunk(fragment.content);
            if (cleanThink) {
              thinkingBlock.appendText(cleanThink, { tokensCount: fragment.tokensCount });
            }
            if (fragment.reasoningType === "reasoning") {
              const tripped = watchdog.feed(cleanThink, fragment.tokensCount);
              updateGenHud(true);
              if (tripped) {
                loopAbort.abort();
              }
            }
          }
        },
        onToolCallRequestFinalized: (_roundIndex, callId, info) => {
          markPrefillDone();
          if (loopAbort.signal.aborted) return;
          const b = mainBlock();
          recordToolBlock(callId, b, info.toolCallRequest.id);
          b.appendToolRequest({
            callId,
            toolCallRequestId: info.toolCallRequest.id,
            name: info.toolCallRequest.name,
            parameters: info.toolCallRequest.arguments ?? {},
            pluginIdentifier: toolPluginMap.get(info.toolCallRequest.name),
          });
        },
      });
    } catch (err) {
      if (!watchdog.trip) throw err;
    }

    if (watchdog.trip && !ctl.abortSignal.aborted) {
      markPrefillDone();
      const recovered = await runThinkingLoopRecovery(
        source,
        compactResp.messages,
        watchdog,
        ctl,
        resilientTools,
        recordToolBlock,
      );
      if (recovered) generatedOutput = recovered;
    }

    markPrefillDone();
    maybePersistPlan();
    maybeShowRingDriftNote();
  } finally {
    try {
      toolSession?.[Symbol.dispose]();
    } catch {
      // Ignore cleanup errors on abort
    }
  }
}
