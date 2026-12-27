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
import { appendPolicyAudit, getAuditLogPath, verifyPolicyAuditChain } from "./audit";
import { type SchemaPinnedEntry, computeToolSchemaHash } from "./capabilities";
import { configSchematics } from "./config";
import {
  type CompactBridgePayload,
  type CompactBridgeResponse,
  type WireMessage,
  measureCompactionTokens,
  runTsFallbackCompact,
} from "./fallback";
import {
  addRuleAsync,
  buildLearnExtractionPrompt,
  clearAllRulesAsync,
  clearPendingProposal,
  getRulesFilePath,
  getSkillsDirPath,
  injectLearnedMemory,
  listLearnedSkills,
  loadGlobalRuleRecords,
  loadPendingProposal,
  loadRules,
  parseLearnExtraction,
  readLearnedSkillAsync,
  removeRuleByIndexAsync,
  saveLearnedSkill,
  savePendingProposal,
} from "./learn";
import { ThinkingLoopWatchdog, wrapToolsForResilience } from "./loopGuard";
import { buildNativeWorkspaceTools } from "./nativeTools";
import {
  approveActivePlanAsync,
  buildPlanGenerationInstruction,
  clearActivePlanAsync,
  evaluatePlanToolCallGuard,
  filterReadOnlyTools,
  injectPinnedPlan,
  loadActivePlanAsync,
  parseAllowedMcpList,
  saveActivePlanAsync,
} from "./plan";
import {
  callRustCompactAsync,
  callRustDaemon,
  getRustBridgeWarning,
  hasRustEngineAsync,
} from "./rustBridge";
import {
  clearExplicitScopePin,
  listScopedPlanIds,
  loadExplicitScopePin,
  loadScopePolicy,
  resolveChatScope,
  restoreGlobalRuleForScope,
  revokeGlobalRuleForScope,
  saveExplicitScopePin,
  saveScopePolicy,
} from "./scope";

async function compactMessages(payload: CompactBridgePayload): Promise<CompactBridgeResponse> {
  if (await hasRustEngineAsync()) {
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

function safeGetWorkingDirectory(ctl: PredictionLoopHandlerController): string | undefined {
  try {
    const dir = ctl.getWorkingDirectory();
    return typeof dir === "string" && dir.trim() ? dir.trim() : undefined;
  } catch {
    return undefined;
  }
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

async function countExactTokens(
  source: unknown,
  chat: Chat,
  toolSchemas: unknown[] = [],
): Promise<number | undefined> {
  if (!isRealModel(source)) return undefined;
  try {
    const formatted = await source.applyPromptTemplate(chat);
    const fullText =
      toolSchemas.length > 0
        ? `${formatted}\n<tools>${JSON.stringify(toolSchemas)}</tools>`
        : formatted;
    const count = await source.countTokens(fullText);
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

function resolveLatestServerLogFile(): string | undefined {
  try {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const logDir = path.join(os.homedir(), ".lmstudio", "server-logs", `${yyyy}-${mm}`);
    if (!fs.existsSync(logDir)) return undefined;
    const prefix = `${yyyy}-${mm}-${dd}.`;
    const candidates = fs
      .readdirSync(logDir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".log"))
      .map((f) => {
        const full = path.join(logDir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return candidates[0]?.full;
  } catch {
    return undefined;
  }
}

function readLiveSlotTelemetry(sinceOffset: number): LiveSlotTelemetry {
  try {
    const logFile = resolveLatestServerLogFile();
    if (!logFile) return {};
    const stat = fs.statSync(logFile);
    const start = stat.size >= sinceOffset ? Math.max(sinceOffset, stat.size - 8192) : Math.max(0, stat.size - 8192);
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
    const logFile = resolveLatestServerLogFile();
    return logFile ? fs.statSync(logFile).size : 0;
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
 * Bounded anti-loop recovery pass:
 * - Preserves tools (blue UI cards) AND enforces argument-aware `guardToolCall` in `/plan` mode.
 * - Watches recovery itself with a tight `ThinkingLoopWatchdog` cap (max 768 tok) so recovery never spins.
 */
async function runThinkingLoopRecovery(
  source: LLM,
  baseMessages: WireMessage[],
  watchdog: ThinkingLoopWatchdog,
  ctl: PredictionLoopHandlerController,
  options: {
    tools: Tool[];
    isReadOnlyPlanMode: boolean;
    scopeId: string;
    workspaceRoot?: string;
    pinnedExternalTools?: SchemaPinnedEntry[];
    toolRegistry?: Map<string, Tool>;
    recordToolBlock?: (
      callId: number,
      block: ReturnType<typeof ctl.createContentBlock>,
      reqId?: string,
    ) => void;
  },
): Promise<string> {
  const trip = watchdog.trip;
  if (!trip || ctl.abortSignal.aborted) return "";

  const recStatus = ctl.createStatus({
    status: "loading",
    text: `⚡ Thinking loop broken (${trip.detail}) — ${options.tools.length > 0 ? "executing next step directly..." : "generating final answer directly..."}`,
  });

  const excerpt = watchdog.extractUsefulExcerpt(1600);
  const recoveryChat = buildChatFromWire(baseMessages);
  recoveryChat.append(
    "user",
    `[ANTI-LOOP RECOVERY — DO NOT OVERTHINK OR REPEAT YOURSELF]\n` +
      `Your previous internal reasoning got stuck in a loop and was interrupted.\n` +
      `Useful notes already established:\n${excerpt}\n\n` +
      (options.tools.length > 0
        ? `Execute your next tool call immediately OR output your concise final answer right now with zero further <think> loops.`
        : `Output your concise, direct final answer right now with zero meta-commentary or further self-doubt.`),
  );

  let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
  const mainBlock = () => (activeBlock ??= ctl.createContentBlock());
  let finalText = "";

  const recoveryAbort = new AbortController();
  ctl.onAborted(() => recoveryAbort.abort());
  const recoveryWatchdog = new ThinkingLoopWatchdog(768);

  if (options.tools.length > 0) {
    const toolPluginMap = buildToolPluginMap(options.tools);
    try {
      await source.act(recoveryChat, options.tools, {
        signal: recoveryAbort.signal,
        allowParallelToolExecution: true,
        contextOverflowPolicy: "stopAtLimit",
        guardToolCall: options.isReadOnlyPlanMode
          ? (_roundIndex, _callId, controller) => {
              const req = controller.toolCallRequest;
              const verdict = evaluatePlanToolCallGuard(
                req.name,
                req.arguments as Record<string, unknown> | undefined,
                {
                  workspaceRoot: options.workspaceRoot,
                  pinnedExternalTools: options.pinnedExternalTools,
                  toolRegistry: options.toolRegistry,
                },
              );
              appendPolicyAudit({
                scopeId: options.scopeId,
                event: "plan_guard_recovery",
                tool: req.name,
                capability: verdict.capability ?? "unknown",
                verdict: verdict.allowed ? "ALLOW" : "DENY",
                reason: verdict.reason ?? "allowed",
              });
              if (verdict.allowed) {
                controller.allow();
              } else {
                ctl.createStatus({
                  status: "error",
                  text: `🔒 ${verdict.reason}`,
                });
                controller.deny(verdict.reason ?? "Blocked in read-only /plan mode.");
              }
            }
          : undefined,
        onRoundStart: (roundIndex) => {
          if (roundIndex > 0) activeBlock = undefined;
        },
        onPredictionCompleted: (res) => {
          const text = (res.nonReasoningContent || res.content || "").trim();
          if (text) finalText = text;
        },
        onPredictionFragment: (frag) => {
          if (recoveryAbort.signal.aborted) return;
          if (frag.reasoningType === "none") {
            finalText += frag.content;
            mainBlock().appendText(frag.content, { tokensCount: frag.tokensCount });
          } else if (frag.reasoningType === "reasoning") {
            const tripped = recoveryWatchdog.feed(
              cleanStreamReasoningChunk(frag.content),
              frag.tokensCount,
            );
            if (tripped) recoveryAbort.abort();
          }
        },
        onToolCallRequestFinalized: (_roundIndex, callId, info) => {
          if (recoveryAbort.signal.aborted) return;
          const b = mainBlock();
          options.recordToolBlock?.(callId, b, info.toolCallRequest.id);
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
      if (!recoveryWatchdog.trip) throw err;
    }
  } else {
    const pred = source.respond(recoveryChat, {
      maxTokens: 2048,
      contextOverflowPolicy: "stopAtLimit",
      onPredictionFragment: (frag) => {
        if (recoveryAbort.signal.aborted) return;
        if (frag.reasoningType === "none") {
          finalText += frag.content;
          mainBlock().appendText(frag.content, { tokensCount: frag.tokensCount });
        } else if (frag.reasoningType === "reasoning") {
          const tripped = recoveryWatchdog.feed(
            cleanStreamReasoningChunk(frag.content),
            frag.tokensCount,
          );
          if (tripped) {
            recoveryAbort.abort();
            void pred.cancel();
          }
        }
      },
    });
    recoveryAbort.signal.addEventListener("abort", () => void pred.cancel(), { once: true });
    try {
      await pred.result();
    } catch (err) {
      if (!recoveryWatchdog.trip) throw err;
    }
  }

  try {
    recStatus.setState({
      status: "done",
      text: recoveryWatchdog.trip
        ? `⚡ Recovery stopped at secondary thinking cap (${recoveryWatchdog.trip.detail})`
        : `⚡ Recovered from thinking loop (${trip.detail})`,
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
  const workspaceRoot = safeGetWorkingDirectory(ctl);
  const persistedPin = loadExplicitScopePin(workspaceRoot);
  const resolvedScope = resolveChatScope(
    wireMessages,
    workspaceRoot,
    path.join(os.homedir(), ".lmstudio", "conversations"),
    persistedPin,
  );
  const scopeId = resolvedScope.scopeId;
  const parsedAllowlist = parseAllowedMcpList(cfg.get("planAllowedMcpTools"));
  const pinnedExternalPlanTools = parsedAllowlist.pinned;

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
  let loadedSkillBody: { slug: string; body: string } | undefined;

  if (isSlash) {
    const parts = lastText.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const sub = (parts[1] ?? "").toLowerCase();
    const priorMessages = wireMessages.slice(0, -1);

    if (cmd === "/fast" || cmd === "/deep") {
      forcedPhase = cmd === "/fast" ? "fast_exec" : "deep_reason";
      effectiveUserText = lastText.replace(/^\/(?:fast|deep)\b/i, "").trim() || "continue";
    }

    if (cmd === "/audit") {
      const verifyRes = verifyPolicyAuditChain(scopeId);
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-audit" },
      });
      block.appendText(
        `Tamper-Evident Policy Audit Chain (scope: ${scopeId}):\n` +
          `• Status: ${verifyRes.valid ? "✅ VALID (cryptographic chain intact)" : `❌ TAMPERED at seq ${verifyRes.brokenAtSeq} (${verifyRes.error})`}\n` +
          `• Entries: ${verifyRes.entries}\n` +
          `• Head SHA-256: \`${verifyRes.headHash}\`\n` +
          `• File: ${getAuditLogPath(scopeId)}`,
      );
      return;
    }

    if (cmd === "/scope") {
      const targetScope = parts[1]?.trim();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-scope" },
      });
      if (targetScope && /^(?:unpin|reset|clear)$/i.test(targetScope)) {
        clearExplicitScopePin(workspaceRoot);
        block.appendText(
          `🔓 Cleared persisted explicit scope pin for ${workspaceRoot ?? "(global default)"}.`,
        );
      } else if (targetScope) {
        const clean = saveExplicitScopePin(targetScope, workspaceRoot);
        block.appendText(
          `✅ Explicit scope pinned to \`${clean}\` (persisted across restarts & compaction).\n` +
            `• Future \`/plan\`, \`/learn\`, and \`/skill\` turns will stay pinned to \`${clean}\`.\n` +
            `• Run \`/scope unpin\` to clear the persisted pin.\n` +
            `• Active workspace root: ${workspaceRoot ?? "(none set in LM Studio)"}`,
        );
      } else {
        const scopes = listScopedPlanIds();
        const listText =
          scopes.length > 0
            ? scopes
                .map(
                  (s) =>
                    `• ${s.scopeId}${s.scopeId === scopeId ? " (THIS CHAT)" : ""} [${s.status.toUpperCase()}] — ${s.goal}`,
                )
                .join("\n")
            : "(no scoped plans on disk yet)";
        block.appendText(
          `Active Scope: \`${scopeId}\` (source: ${resolvedScope.source})\n` +
            `• Workspace root: ${workspaceRoot ?? "(none set in LM Studio)"}\n` +
            (resolvedScope.warning ? `• ⚠️ ${resolvedScope.warning}\n` : "") +
            `• Run \`/scope <project-name>\` to pin an explicit scope ID for this chat.\n\n` +
            `Saved Scoped Plans:\n${listText}`,
        );
      }
      return;
    }

    if (cmd === "/skill") {
      const skillName = parts.slice(1).join(" ").trim();
      if (!skillName || skillName === "list") {
        const skills = listLearnedSkills(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-skill" },
        });
        block.appendText(
          skills.length > 0
            ? `Learned Skills (${skills.length}, scope: ${scopeId}):\n` +
                skills
                  .map((s) => `• ${s.slug} [${s.scope}] — ${s.description || s.filePath}`)
                  .join("\n") +
                `\n\nRun \`/skill <name>\` to load a bounded skill body into this turn (or the model can call \`sh_skill\`).`
            : `No learned skills yet in ${getSkillsDirPath(scopeId, false)} or ${getSkillsDirPath(undefined, true)}. Run \`/learn\` to extract reusable skills.`,
        );
        return;
      }
      const res = await readLearnedSkillAsync(skillName, scopeId);
      if (!res.ok) {
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-skill" },
        });
        block.appendText(`Skill not found: ${res.error}`);
        return;
      }
      loadedSkillBody = { slug: res.slug, body: res.body };
      ctl.createStatus({
        status: "done",
        text: `📚 Loaded ${res.scope} skill '${res.slug}' (~${Math.ceil(res.body.length / 4)} tok) for this turn`,
      });
      effectiveUserText = `Apply the loaded skill '${res.slug}' to our current task.`;
    }

    if (cmd === "/help") {
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Silicon Harness v3.1.0 — Slash Command Palette (scope: ${scopeId} · ${resolvedScope.source}):\n` +
          `• /scope [name]          — Inspect or pin an explicit scope ID for this chat\n` +
          `• /plan <goal>           — Capability + schema-pinned blueprint (requires workspaceRoot; fail-closed)\n` +
          `• /plan show|scope|hashes— Show plan, list scopes, or print MCP tool@sha256 schema digests\n` +
          `• /plan approve          — Unlock execution tools for this chat (alias: /approve)\n` +
          `• /plan clear            — Clear this chat's plan\n` +
          `• /audit [verify]        — Verify hash-chained tamper-evident policy audit log for this chat\n` +
          `• /learn                 — Extract Rules & Skills proposal (scoped to this chat)\n` +
          `• /learn [--global] <r>  — Save a rule immediately (scoped by default, --global for all chats)\n` +
          `• /learn save [--global] — Persist pending rules & skills (injection-scanned + quota-checked)\n` +
          `• /learn revoke-global <id|N> — Revoke a single global rule for this chat (/learn restore-global <id|N>)\n` +
          `• /learn mute-global     — Revoke all global rules & skills for this chat (/learn unmute-global)\n` +
          `• /learn list | remove | clear\n` +
          `• /skill <name|list>     — Load bounded (16 KB) skill body on demand (also via sh_skill tool)\n` +
          `• /compact [--deep]      — Prune old tool bloat (or --deep native summary)\n` +
          `• /rescue [--deep]       — Reset a 100%-stuck UI context ring in a fresh session\n` +
          `• /fast | /deep <prompt> — Override thinking budget for this turn\n` +
          `• /status                — Tokenizer count, scope, OS sandbox, plan, memory & audit status`,
      );
      return;
    }

    if (cmd === "/approve" || (cmd === "/plan" && sub === "approve")) {
      const approved = await approveActivePlanAsync(scopeId);
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      if (!approved) {
        block.appendText(
          `No active draft plan found in scope \`${scopeId}\`. Run \`/plan <goal>\` first.`,
        );
      } else {
        block.appendText(
          `✅ Plan APPROVED for scope \`${scopeId}\` — execution tools unlocked!\n` +
            `• Goal: ${approved.goal}\n` +
            `• File: ${approved.filePath}\n` +
            `• Pinned in Frozen KV Prefix (survives /compact & /rescue).`,
        );
      }
      return;
    }

    if (cmd === "/plan" && sub === "scope") {
      const scopes = listScopedPlanIds();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      const listText =
        scopes.length > 0
          ? scopes
              .map(
                (s) =>
                  `• ${s.scopeId}${s.scopeId === scopeId ? " (THIS CHAT)" : ""} [${s.status.toUpperCase()}] — ${s.goal}`,
              )
              .join("\n")
          : "(no scoped plans on disk yet)";
      block.appendText(`Active chat scope: \`${scopeId}\`\n\nSaved Scoped Plans:\n${listText}`);
      return;
    }

    if (cmd === "/plan" && sub === "show") {
      const active = await loadActivePlanAsync(scopeId);
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      if (!active) {
        block.appendText(
          `No active pinned plan in scope \`${scopeId}\`. Run \`/plan <goal>\` to draft a read-only blueprint.`,
        );
      } else {
        const badge =
          active.status === "approved"
            ? "APPROVED (Execution Unlocked)"
            : "DRAFT (Read-Only Mode — run /plan approve to unlock tools)";
        block.appendText(
          `Pinned Plan [${badge}] (scope: ${scopeId})\n` +
            `• File: ${active.filePath}\n\n` +
            `${active.markdown}`,
        );
      }
      return;
    }

    if (cmd === "/plan" && sub === "hashes") {
      let tmpSession: { tools: Tool[]; [Symbol.dispose](): void } | undefined;
      try {
        if (isRealModel(source)) {
          tmpSession = (await ctl.startToolUseSession()) as unknown as {
            tools: Tool[];
            [Symbol.dispose](): void;
          };
        }
        const mcpTools = tmpSession?.tools ?? [];
        const lines = mcpTools.map(
          (t) => `• ${t.name}@${computeToolSchemaHash(t).slice(0, 16)}`,
        );
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-plan" },
        });
        block.appendText(
          lines.length > 0
            ? `Connected MCP Tool Schema Hashes (paste into \`planAllowedMcpTools\` to pin):\n${lines.join("\n")}`
            : "No external MCP tools connected in this chat.",
        );
      } finally {
        try {
          tmpSession?.[Symbol.dispose]();
        } catch {
          // Ignore
        }
      }
      return;
    }

    if (cmd === "/plan" && sub === "clear") {
      const cleared = await clearActivePlanAsync(scopeId);
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-plan" },
      });
      block.appendText(
        cleared
          ? `Cleared active pinned plan for scope \`${scopeId}\` and returned to normal mode.`
          : `No active pinned plan in scope \`${scopeId}\` to clear.`,
      );
      return;
    }

    if (cmd === "/learn") {
      const isGlobal = parts.includes("--global");
      const filteredParts = parts.filter((p) => p !== "--global");
      const cleanSub = (filteredParts[1] ?? "").toLowerCase();
      const restText = filteredParts.slice(1).join(" ").trim();

      if (cleanSub === "revoke-global" || cleanSub === "restore-global") {
        const targetArg = (filteredParts[2] ?? "").trim();
        const globalRecs = loadGlobalRuleRecords();
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        if (!targetArg) {
          block.appendText(
            `Usage: \`/learn ${cleanSub} <g-id | number>\` (see IDs via \`/learn list\`).`,
          );
          return;
        }
        let targetId = targetArg.toLowerCase();
        const asNum = Number.parseInt(targetArg, 10);
        if (Number.isFinite(asNum) && asNum >= 1 && asNum <= globalRecs.length) {
          targetId = globalRecs[asNum - 1].id;
        }
        const updated =
          cleanSub === "revoke-global"
            ? revokeGlobalRuleForScope(scopeId, targetId)
            : restoreGlobalRuleForScope(scopeId, targetId);
        appendPolicyAudit({
          scopeId,
          event: "global_rule_revocation",
          tool: "silicon-learn",
          capability: "policy",
          verdict: "INFO",
          reason: `${cleanSub} ${targetId} (revoked=${updated.revokedGlobalRuleIds.length})`,
        });
        block.appendText(
          cleanSub === "revoke-global"
            ? `🔇 Revoked global rule \`${targetId}\` for scope \`${scopeId}\` (${updated.revokedGlobalRuleIds.length} revoked).`
            : `🔊 Restored global rule \`${targetId}\` for scope \`${scopeId}\` (${updated.revokedGlobalRuleIds.length} revoked).`,
        );
        return;
      }

      if (cleanSub === "mute-global" || cleanSub === "unmute-global") {
        const mute = cleanSub === "mute-global";
        saveScopePolicy(scopeId, { muteGlobalRules: mute, muteGlobalSkills: mute });
        appendPolicyAudit({
          scopeId,
          event: "global_memory_policy",
          tool: "silicon-learn",
          capability: "policy",
          verdict: "INFO",
          reason: mute ? "muted global rules & skills for this scope" : "unmuted global rules & skills",
        });
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          mute
            ? `🔇 Global rules & skills REVOKED for scope \`${scopeId}\`. Only this chat's scoped rules/skills will be injected.`
            : `🔊 Global rules & skills RE-ENABLED for scope \`${scopeId}\`.`,
        );
        return;
      }

      if (cleanSub === "list" || cleanSub === "show") {
        const globalRecs = loadGlobalRuleRecords();
        const scopedRules = scopeId !== "default" ? loadRules(scopeId, false) : [];
        const skills = listLearnedSkills(scopeId);
        const pending = loadPendingProposal(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        const scopedText =
          scopedRules.length > 0
            ? scopedRules.map((r, i) => `  ${i + 1}. ${r}`).join("\n")
            : "  (none yet for this chat)";
        const policy = loadScopePolicy(scopeId);
        const revokedSet = new Set(policy.revokedGlobalRuleIds);
        const globalText =
          globalRecs.length > 0
            ? globalRecs
                .map((rec, i) => {
                  const revTag = revokedSet.has(rec.id) ? " [REVOKED IN THIS CHAT]" : "";
                  const modelTag = rec.originModel ? ` | model:${rec.originModel}` : "";
                  return `  ${i + 1}. [${rec.id} | origin:${rec.originScope}${modelTag} | ${rec.addedAt}] ${rec.text}${revTag}`;
                })
                .join("\n")
            : "  (none yet — use `/learn --global <rule>`)";
        const skillsText =
          skills.length > 0
            ? skills
                .map((s) => `  • ${s.slug} [${s.scope}]${s.description ? ` — ${s.description}` : ""}`)
                .join("\n")
            : "  (none yet)";
        const pendingNote = pending
          ? `\n• Pending proposal (${scopeId}): ${pending.rules.length} rule(s), ${pending.skills.length} skill(s) — run \`/learn save\` (or \`/learn save --global\`).`
          : "";
        block.appendText(
          `Silicon Learned Memory (scope: ${scopeId} · ${resolvedScope.source}):\n` +
            `• Project/Chat Rules (${scopedRules.length}) [${getRulesFilePath(scopeId, false)}]:\n${scopedText}\n` +
            `• Global Rules (${globalRecs.length}) [${getRulesFilePath(undefined, true)}]:\n${globalText}\n` +
            `• Skills (${skills.length}) [scoped: ${getSkillsDirPath(scopeId, false)} | global: ${getSkillsDirPath(undefined, true)}]:\n${skillsText}${pendingNote}`,
        );
        return;
      }

      if (cleanSub === "save" || cleanSub === "approve") {
        const pending = loadPendingProposal(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        if (!pending || (pending.rules.length === 0 && pending.skills.length === 0)) {
          block.appendText(
            `No pending \`/learn\` proposal in scope \`${scopeId}\`. Run \`/learn\` or \`/learn <rule>\`.`,
          );
          return;
        }
        let addedRules = 0;
        let targetFile = getRulesFilePath(scopeId, isGlobal);
        for (const r of pending.rules) {
          const res = await addRuleAsync(r, scopeId, isGlobal, {
            originScope: scopeId,
            originChat: resolvedScope.scopeId,
            originModel: modelId || undefined,
            source: "extracted",
          });
          targetFile = res.filePath;
          if (res.added) addedRules++;
        }
        const savedSkills: string[] = [];
        for (const s of pending.skills) {
          const saved = saveLearnedSkill(s.name, s.description, s.body, scopeId, isGlobal);
          savedSkills.push(
            saved.backupPath ? `${saved.filePath} (backup: ${saved.backupPath})` : saved.filePath,
          );
        }
        clearPendingProposal(scopeId);
        const scopeLabel = isGlobal ? "GLOBAL (all chats)" : `SCOPED (${scopeId})`;
        const skillLine =
          savedSkills.length > 0 ? `\n• Saved ${savedSkills.length} skill(s): ${savedSkills.join(", ")}` : "";
        block.appendText(
          `✅ Learned memory persisted [${scopeLabel}]!\n` +
            `• Added ${addedRules} rule(s) to ${targetFile}${skillLine}`,
        );
        return;
      }

      if (cleanSub === "remove" || cleanSub === "delete" || cleanSub === "rm") {
        const idx = Number.parseInt(filteredParts[2] ?? "", 10);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        if (!Number.isFinite(idx) || idx < 1) {
          block.appendText("Usage: `/learn remove [--global] <number>` (see numbers via `/learn list`).");
          return;
        }
        const res = await removeRuleByIndexAsync(idx, scopeId, isGlobal);
        block.appendText(
          res.removed
            ? `Removed ${isGlobal ? "global" : "scoped"} rule #${idx}: "${res.removed}" (${res.remaining} remaining).`
            : `No rule found at #${idx} (${res.remaining} total).`,
        );
        return;
      }

      if (cleanSub === "clear") {
        const removedCount = await clearAllRulesAsync(scopeId, isGlobal);
        clearPendingProposal(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          `Cleared ${removedCount} ${isGlobal ? "global" : "scoped"} rule(s) from ${getRulesFilePath(scopeId, isGlobal)}.`,
        );
        return;
      }

      if (restText.length > 0) {
        const res = await addRuleAsync(restText, scopeId, isGlobal, {
          originScope: scopeId,
          originChat: resolvedScope.scopeId,
          originModel: modelId || undefined,
          source: "manual",
        });
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        const label = isGlobal ? "GLOBAL (all chats)" : `SCOPED (${scopeId})`;
        block.appendText(
          res.added
            ? `✅ Rule learned [${label}] (${res.total} total) in ${res.filePath}:\n• ${restText}`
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
        contextOverflowPolicy: "truncateMiddle",
      });
      ctl.onAborted(() => void pred.cancel());
      const res = await pred;
      const rawOutput = (res.nonReasoningContent || res.content || "").trim();
      const proposal = parseLearnExtraction(rawOutput);
      savePendingProposal(proposal, scopeId);

      status.setState({
        status: "done",
        text: `Proposed ${proposal.rules.length} rule(s) & ${proposal.skills.length} skill(s) for scope ${scopeId}`,
      });

      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-learn" },
      });
      block.appendText(
        `Learning Proposal [scope: ${scopeId}] (NOT saved yet — review first):\n\n` +
          `${proposal.rawMarkdown || "(No reusable rules or skills detected in this chat.)"}\n\n` +
          `---\n` +
          `Run \`/learn save\` (scoped to this chat) or \`/learn save --global\` (all chats), or ignore to discard.`,
      );
      return;
    }

    if (cmd === "/plan") {
      isPlanCreationTurn = true;
      planGoal = lastText.replace(/^\/plan\b/i, "").trim();
    }

    if (cmd === "/status" || cmd === "/usage") {
      const activePlan = await loadActivePlanAsync(scopeId);
      const mem = injectLearnedMemory(priorMessages, scopeId);
      const messagesWithPlan = injectPinnedPlan(mem.messages, activePlan);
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
          ? "Pure Rust Tokio daemon (v3.1.0, SHA-256 verified, env-scrubbed)"
          : "TypeScript built-in fallback";
      const sandboxRes = await callRustDaemon<{ backend?: string; osEnforced?: boolean }>({
        op: "sandbox_status",
      });
      const sandboxLine = sandboxRes?.backend
        ? `${sandboxRes.backend} (OS-enforced: ${sandboxRes.osEnforced ? "YES" : "NO"})`
        : "in_process_confined (TS fallback)";
      const auditRes = verifyPolicyAuditChain(scopeId);
      const scopePolicy = loadScopePolicy(scopeId);
      const planLine = activePlan
        ? `${activePlan.status.toUpperCase()} (${activePlan.status === "draft" ? "Read-Only" : "Execution"}) — ${activePlan.filePath}`
        : "none";
      const loopCap = cfg.get("maxThinkingTokens");
      const bridgeWarn = getRustBridgeWarning();

      const driftLine =
        rawPct >= 80 && rawPct - normPct >= 10 ? `\n• ${buildRingDriftNote(rawPct, normPct)}` : "";
      const warnLine = bridgeWarn ? `\n• ⚠️ ${bridgeWarn}` : "";
      const scopeWarnLine = resolvedScope.warning ? `\n• ⚠️ ${resolvedScope.warning}` : "";

      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Silicon Harness v3.1.0 Status (scope: ${scopeId} · ${resolvedScope.source}):\n` +
          `• Model: ${modelId || "unknown"} (context: ${contextLength.toLocaleString()} tok)\n` +
          `• Workspace root: ${workspaceRoot ?? "(none set — /plan path reads fail-closed)"}\n` +
          `• Engine: ${engineLabel}\n` +
          `• OS Sandbox: ${sandboxLine}\n` +
          `• Audit Chain: ${auditRes.valid ? `VALID (${auditRes.entries} entries, head ${auditRes.headHash.slice(0, 12)}…)` : `TAMPERED at seq ${auditRes.brokenAtSeq}`}\n` +
          `• Active Plan (scoped): ${planLine}\n` +
          `• Learned Memory: ${mem.scopedCount} chat rule(s), ${mem.globalCount} global rule(s)${scopePolicy.muteGlobalRules ? " [MUTED]" : ""}, ${mem.skillCount} skill(s)${mem.truncated ? " [TRUNCATED at 6K chars]" : ""}${mem.conflicts.length > 0 ? ` [${mem.conflicts.length} conflict(s)]` : ""}\n` +
          `• Loop Guard: ${loopCap > 0 ? `ON (cap ${loopCap.toLocaleString()} reasoning tok + phrase/dither/MCP timeout shield)` : "OFF (MCP timeout shield still ON)"}\n` +
          `• Visible transcript: ${formatTok(rawTok, exactRaw !== undefined)} tok (${rawPct}%)\n` +
          `• Prompt sent to model (excl. tool schemas): ${formatTok(normTok, isExact)} tok ${renderBar(normTok / contextLength)} ${normPct}%${isExact ? " (tokenizer counted)" : ""}\n` +
          `• Knobs: auto=${cfg.get("autoCompact")} | trigger=${cfg.get("triggerPercent")}% | keep_recent=${cfg.get("keepRecentTokens")} tok${driftLine}${scopeWarnLine}${warnLine}\n` +
          `• Type /help for all slash commands.`,
      );
      return;
    }

    if (cmd === "/compact" || cmd === "/compress" || cmd === "/rescue") {
      const forceDeep = parts.includes("--deep");
      const isRescue = cmd === "/rescue";
      const activePlan = await loadActivePlanAsync(scopeId);
      const mem = injectLearnedMemory(priorMessages, scopeId);
      const baseWithPlan = injectPinnedPlan(mem.messages, activePlan);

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

      const activeToolSchemas = buildNativeWorkspaceTools({ defaultCwd: workspaceRoot, scopeId }).map(
        (t) => ({ name: t.name, description: t.description }),
      );
      const tokenAudit = await measureCompactionTokens(baseWithPlan, resp.messages, {
        toolSchemas: activeToolSchemas,
        nativeModelTokenizer: (msgs, tools) =>
          countExactTokens(source, buildChatFromWire(msgs), tools),
      });
      const tokBefore = tokenAudit.tokensBefore;
      const tokAfter = tokenAudit.tokensAfter;
      const isExact = tokenAudit.exact;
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
      const accountingParts: string[] = [];
      if (resp.report?.pruned_messages) accountingParts.push(`pruned=${resp.report.pruned_messages}`);
      if (resp.report?.summarized_messages) accountingParts.push(`summarized=${resp.report.summarized_messages}`);
      if (resp.report?.dropped_messages) accountingParts.push(`dropped=${resp.report.dropped_messages}`);
      const droppedNote =
        accountingParts.length > 0
          ? `\n• Message accounting: ${accountingParts.join(", ")}${resp.report?.used_emergency_rescue ? " (emergency cap active; original objective preserved)" : ""}.`
          : "";
      const planPreservedLine = activePlan
        ? `\n• Scoped plan (${activePlan.status.toUpperCase()}, ${scopeId}) preserved in Frozen KV Prefix.`
        : "";
      const rescueNote = resp.rescued_conversation_path
        ? `\n• Fresh low-context LM Studio session created: ${resp.rescued_conversation_path}\n  (Switch to it in the left sidebar — original goal & scope \`${scopeId}\` carry over!)`
        : rawPct >= 80 && rawPct - afterPct >= 10
          ? `\n• ${buildRingDriftNote(rawPct, afterPct)}`
          : "";

      block.appendText(
        `Silicon Harness Compact (${resp.report?.strategy ?? "hybrid_three_tier"}):\n` +
          `• Tokens${isExact ? " (tokenizer counted, excl. tool schemas)" : ""}: ${formatTok(tokBefore, isExact)} → ${formatTok(tokAfter, isExact)} tok ${renderBar(tokAfter / contextLength)} ${afterPct}% (saved ${savedTok.toLocaleString()} tok, ${Math.round(resp.report?.latency_ms ?? 0)}ms, llm_calls=${resp.report?.llm_calls ?? 0})` +
          droppedNote +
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
    const activePlan = await loadActivePlanAsync(scopeId);
    const isReadOnlyPlanMode = isPlanCreationTurn || activePlan?.status === "draft";

    const mcpTools = toolSession?.tools ?? [];
    const nativeTools = cfg.get("nativeWorkspaceTools")
      ? buildNativeWorkspaceTools({ defaultCwd: workspaceRoot, scopeId })
      : [];
    const rawTools = [...nativeTools, ...mcpTools];
    const toolRegistry = new Map<string, Tool>(rawTools.map((t) => [t.name, t]));
    let effectiveTools = rawTools;
    let blockedToolNames: string[] = [];

    if (isReadOnlyPlanMode) {
      if (parsedAllowlist.rejectedUnhashed.length > 0) {
        ctl.createStatus({
          status: "error",
          text: `🔒 Rejected unhashed planAllowedMcpTools entries (${parsedAllowlist.rejectedUnhashed.join(", ")}). Run /plan hashes to pin '<name>@<sha256>'.`,
        });
      }
      const gated = filterReadOnlyTools(rawTools, pinnedExternalPlanTools);
      effectiveTools = gated.allowed;
      blockedToolNames = gated.blockedNames;

      const blockedPreview =
        blockedToolNames.length > 0
          ? ` (${blockedToolNames.slice(0, 4).join(", ")}${blockedToolNames.length > 4 ? ", …" : ""})`
          : "";
      const wsBadge = workspaceRoot
        ? ` · confined to ${path.basename(workspaceRoot)}`
        : " · NO WORKSPACE (path reads fail-closed)";
      ctl.createStatus({
        status: "done",
        text: isPlanCreationTurn
          ? `🔒 PLAN MODE [${scopeId}${wsBadge}] (Capability + Schema-Hash Gate): ${effectiveTools.length} read-only tools · ${blockedToolNames.length} blocked${blockedPreview}`
          : `🔒 PLAN MODE [${scopeId}${wsBadge}] (Draft · Capability Gate): ${effectiveTools.length} tools · ${blockedToolNames.length} blocked (run /plan approve to unlock)`,
      });
    }
    if (resolvedScope.warning && isPlanCreationTurn) {
      ctl.createStatus({ status: "error", text: `⚠️ ${resolvedScope.warning}` });
    }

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

    const phase = selectAdaptivePhase(effectiveUserText, cfg.get("maxThinkingTokens"), {
      isPlanTurn: isPlanCreationTurn,
      hasActiveApprovedPlan: activePlan?.status === "approved",
      forcePhase: forcedPhase,
    });

    let hudStatus: ReturnType<typeof ctl.createStatus> | undefined;
    const setHudText = (status: "loading" | "done" | "error", text: string) => {
      try {
        if (!hudStatus) {
          hudStatus = ctl.createStatus({ status, text });
        } else {
          hudStatus.setState({ status, text });
        }
      } catch {
        // Ignore
      }
    };

    const toolPluginMap = buildToolPluginMap(effectiveTools);
    const resilientTools = wrapToolsForResilience(effectiveTools, ctl, {
      maxIdenticalCalls: 3,
      onToolStatus: (text) => setHudText("loading", text),
      onSecretsRedacted: (toolName, count, kinds) => {
        appendPolicyAudit({
          scopeId,
          event: "secret_redaction",
          tool: toolName,
          capability: "secret_redaction",
          verdict: "REDACTED",
          reason: `Redacted ${count} secret(s): ${kinds.join(", ")}`,
          redactions: count,
        });
        ctl.createStatus({
          status: "done",
          text: `🛡️ Redacted ${count} secret(s) (${kinds.join(", ")}) from '${toolName}' before model context`,
        });
      },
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

    // Prefix-Stability Ordering: Global Rules -> Scoped Project/Chat Rules -> Pinned Plan -> History
    const memResult = injectLearnedMemory(
      isPlanCreationTurn ? wireMessages.slice(0, -1) : wireMessages,
      scopeId,
    );
    if (memResult.truncated) {
      ctl.createStatus({
        status: "error",
        text: "⚠️ Learned rules exceeded 6,000-char KV budget — trailing rules omitted. Run /learn list and /learn remove <N>.",
      });
    }
    const bridgeWarn = getRustBridgeWarning();
    if (bridgeWarn) {
      ctl.createStatus({ status: "error", text: `⚠️ ${bridgeWarn}` });
    }

    let preparedWire: WireMessage[];
    if (isPlanCreationTurn) {
      const allowedNames = resilientTools.map((t) => t.name).filter(Boolean);
      preparedWire = [
        ...memResult.messages,
        {
          role: "user",
          content: buildPlanGenerationInstruction(planGoal, allowedNames),
        },
      ];
    } else {
      preparedWire = injectPinnedPlan(memResult.messages, activePlan);
      if (loadedSkillBody && preparedWire.length > 0) {
        const lastIdx = preparedWire.length - 1;
        preparedWire = [
          ...preparedWire.slice(0, lastIdx),
          {
            role: "user",
            content: `[LOADED SKILL: ${loadedSkillBody.slug}]\n${loadedSkillBody.body}\n\n${effectiveUserText}`,
          },
        ];
      } else if (phase.tailDirective && preparedWire.length > 0) {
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

    if (compactResp.report?.dropped_messages && compactResp.report.dropped_messages > 0) {
      ctl.createStatus({
        status: "done",
        text: `⚠️ Emergency compaction omitted ${compactResp.report.dropped_messages} older middle message(s) (original objective preserved).`,
      });
    }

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
      const kvStr = lastKvKeepPct !== undefined ? ` · KV ~${lastKvKeepPct}%` : "";
      const speedStr = tel.tokPerSec !== undefined ? ` · ~${tel.tokPerSec} tok/s` : "";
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
      const kvStr = lastKvKeepPct !== undefined ? ` · KV ~${lastKvKeepPct}%` : "";

      const ttftSec =
        verifiedStats?.timeToFirstTokenSec ?? Math.max(0.1, (Date.now() - prefillStartMs) / 1000);
      const ttftStr = ` · TTFT ${ttftSec < 10 ? `${ttftSec.toFixed(1)}s` : formatEta(ttftSec)}`;

      const savedStr =
        savedTok >= 250 ? ` (saved ${savedTok.toLocaleString()} tok vs transcript)` : "";
      const verifiedStr =
        enginePromptTok !== undefined
          ? ` · engine prompt: ${enginePromptTok.toLocaleString()} tok`
          : hasExactTok
            ? " · tokenizer counted"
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

    const maybePersistPlan = async () => {
      if (ctl.abortSignal.aborted) return;
      const trimmed = generatedOutput.trim();
      if (!trimmed) return;

      if (isPlanCreationTurn) {
        const saved = await saveActivePlanAsync(
          planGoal || "Conversation Plan",
          trimmed,
          "draft",
          scopeId,
        );
        try {
          ctl.createStatus({
            status: "done",
            text: `📋 Plan saved for scope ${scopeId} (${saved.filePath}). Refine in chat or type /plan approve to unlock execution.`,
          });
        } catch {
          // Ignore
        }
      } else if (
        activePlan?.status === "draft" &&
        (trimmed.includes("## Ordered Execution Steps") || trimmed.includes("## Goal"))
      ) {
        const updated = await saveActivePlanAsync(activePlan.goal, trimmed, "draft", scopeId);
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
      await maybePersistPlan();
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
        const recovered = await runThinkingLoopRecovery(source, compactResp.messages, watchdog, ctl, {
          tools: [],
          isReadOnlyPlanMode,
          scopeId,
          workspaceRoot,
          pinnedExternalTools: pinnedExternalPlanTools,
          toolRegistry,
        });
        if (recovered) generatedOutput = recovered;
      }

      await maybePersistPlan();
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
        guardToolCall: isReadOnlyPlanMode
          ? (_roundIndex, _callId, controller) => {
              const req = controller.toolCallRequest;
              const verdict = evaluatePlanToolCallGuard(
                req.name,
                req.arguments as Record<string, unknown> | undefined,
                {
                  workspaceRoot,
                  pinnedExternalTools: pinnedExternalPlanTools,
                  toolRegistry,
                },
              );
              appendPolicyAudit({
                scopeId,
                event: "plan_guard",
                tool: req.name,
                capability: verdict.capability ?? "unknown",
                verdict: verdict.allowed ? "ALLOW" : "DENY",
                reason: verdict.reason ?? "allowed",
              });
              if (verdict.allowed) {
                controller.allow();
              } else {
                ctl.createStatus({
                  status: "error",
                  text: `🔒 ${verdict.reason}`,
                });
                controller.deny(verdict.reason ?? "Blocked in read-only /plan mode.");
              }
            }
          : undefined,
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
      const recovered = await runThinkingLoopRecovery(source, compactResp.messages, watchdog, ctl, {
        tools: resilientTools,
        isReadOnlyPlanMode,
        scopeId,
        workspaceRoot,
        pinnedExternalTools: pinnedExternalPlanTools,
        toolRegistry,
        recordToolBlock,
      });
      if (recovered) generatedOutput = recovered;
    }

    markPrefillDone();
    await maybePersistPlan();
    maybeShowRingDriftNote();
  } finally {
    try {
      toolSession?.[Symbol.dispose]();
    } catch {
      // Ignore cleanup errors on abort
    }
  }
}
