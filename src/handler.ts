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
  EXPLORE_FOLLOWUP_TIP,
  EXPLORE_SAMPLING,
  type ParsedExploreCommand,
  buildDeepConvergePrompt,
  buildDeepDivergePrompt,
  buildFusePrompt,
  buildSinglePassExplorePrompt,
  parseExploreCommand,
} from "./explore";
import {
  type CompactBridgePayload,
  type CompactBridgeResponse,
  type WireMessage,
  runTsFallbackCompact,
} from "./fallback";
import {
  type HudMode,
  type LiveSlotTelemetry,
  computeEffectiveKvPct,
  formatBottomHudCard,
  getSessionStartMs,
  publishLiveHud,
} from "./hud";
import {
  computeSystemPrefixHash,
  computeToolFingerprint,
  getLastKvDiagnosis,
  recordAndDiagnoseKvTurn,
  sortToolsDeterministically,
} from "./kvGuard";
import { applyLazyMcpGateway } from "./toolGateway";
import {
  addRule,
  buildLearnExtractionPrompt,
  clearAllRules,
  clearPendingProposal,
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
} from "./learn";
import {
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  ThinkingLoopWatchdog,
  describeToolAction,
  summarizeToolArgs,
  wrapToolsForResilience,
} from "./loopGuard";
import { buildNativeWorkspaceTools } from "./nativeTools";
import {
  approveActivePlan,
  buildPlanGenerationInstruction,
  clearActivePlan,
  evaluatePlanToolCallGuard,
  filterReadOnlyTools,
  injectPinnedPlan,
  loadActivePlan,
  parseAllowedMcpList,
  saveActivePlan,
} from "./plan";
import {
  ensureNotchLaunched,
  findInstalledNotchApp,
  installNotchApp,
  isNotchRunning,
  quitNotchApp,
} from "./notch";
import {
  bindProject,
  clearBoundProject,
  findProjectAgentsFile,
  injectProjectContext,
  listProjectSkills,
  listRegisteredProjects,
  loadBoundProject,
  undoProjectEdits,
} from "./project";
import {
  consumeRemoteCancel,
  createRemoteDeltaBatcher,
  emitRemoteEvent,
  readRemoteState,
  requestRemoteCancel,
} from "./remoteStream";
import { callRustDaemon, getRustDaemonInfo, hasRustEngine } from "./rustBridge";
import { ensureRustEngineInstalled, getRustInstallStatus } from "./rustInstaller";
import {
  clearExplicitScopePin,
  listScopedPlanIds,
  loadExplicitScopePin,
  resolveChatScope,
  saveExplicitScopePin,
  saveScopePolicy,
} from "./scope";
import {
  type ToolEpisodeEvent,
  clearMemories,
  forgetMemory,
  getPendingEpisodes,
  injectConsolidatedMemory,
  listMemories,
  recordEpisode,
  sleepScheduler,
} from "./sleep";
import { matchSlashTypo, predictProactiveTip } from "./suggestions";

function readHarnessVersion(): string {
  for (const candidate of [
    path.resolve(__dirname, "../package.json"),
    path.resolve(__dirname, "package.json"),
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return "4.7.0";
}

const HARNESS_VERSION = readHarnessVersion();

/**
 * Compacts messages over the warm persistent Rust Tokio daemon (`op: "compact"`, ~0.15 ms),
 * falling back seamlessly to built-in TypeScript if the Rust binary is not installed.
 */
async function compactMessages(payload: CompactBridgePayload): Promise<CompactBridgeResponse> {
  if (hasRustEngine()) {
    const res = await callRustDaemon<Omit<CompactBridgeResponse, "engine">>({
      op: "compact",
      ...payload,
    });
    if (res && Array.isArray(res.messages)) {
      return { ...res, engine: "rust" };
    }
  }
  return runTsFallbackCompact(payload);
}

function isRealModel(source: unknown): source is LLM {
  return (
    typeof source === "object" &&
    source !== null &&
    typeof (source as LLM).getContextLength === "function" &&
    typeof (source as LLM).act === "function"
  );
}

function safeGetWorkingDirectory(ctl: PredictionLoopHandlerController): string | undefined {
  try {
    const wd = ctl.getWorkingDirectory();
    return wd?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function cleanStreamReasoningChunk(text: string): string {
  return text.replace(/LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_[a-f0-9]+/gi, "");
}

function toWireMessages(history: Chat): WireMessage[] {
  const out: WireMessage[] = [];
  for (const msg of history) {
    const role = msg.getRole();
    const text = msg.getText();
    if (role === "system" || role === "user" || role === "assistant" || role === "tool") {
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
    // Graceful fallback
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
  return `${m}m ${s % 60}s`;
}

function formatTok(n: number, exact: boolean): string {
  return `${exact ? "" : "~"}${n.toLocaleString()}`;
}

interface LmsRingStats {
  ringTokens: number;
  strippedThinkTokens: number;
}

function readLmsSelectedRingStats(): LmsRingStats | undefined {
  try {
    const lmDir = path.join(os.homedir(), ".lmstudio");
    const cfgPath = path.join(lmDir, ".internal", "conversation-config.json");
    if (!fs.existsSync(cfgPath)) return undefined;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { selectedConversation?: unknown };
    const selected = cfg.selectedConversation;
    if (
      typeof selected !== "string" ||
      !selected.endsWith(".conversation.json") ||
      selected.includes("/") ||
      selected.includes("\\") ||
      selected.includes("..")
    ) {
      return undefined;
    }
    const convPath = path.join(lmDir, "conversations", selected);
    if (!fs.existsSync(convPath)) return undefined;
    const stat = fs.statSync(convPath);
    if (stat.size > 12 * 1024 * 1024) return undefined;
    const parsed = JSON.parse(fs.readFileSync(convPath, "utf8")) as {
      tokenCount?: unknown;
      messages?: Array<{
        currentlySelected?: number;
        versions?: Array<{
          steps?: Array<{
            style?: { type?: string };
            content?: Array<{ tokensCount?: number }>;
          }>;
        }>;
      }>;
    };
    const ringTokens =
      typeof parsed.tokenCount === "number" && parsed.tokenCount > 0 ? parsed.tokenCount : 0;
    if (ringTokens <= 0) return undefined;

    let strippedThinkTokens = 0;
    for (const msg of parsed.messages ?? []) {
      const versions = msg.versions ?? [];
      const idx = msg.currentlySelected ?? 0;
      const active = versions[idx] ?? versions[0];
      for (const step of active?.steps ?? []) {
        if (step.style?.type !== "thinking") continue;
        for (const part of step.content ?? []) {
          if (typeof part.tokensCount === "number" && part.tokensCount > 0) {
            strippedThinkTokens += part.tokensCount;
          }
        }
      }
    }
    return { ringTokens, strippedThinkTokens };
  } catch {
    return undefined;
  }
}

function resolveLatestServerLogFile(): string | undefined {
  try {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const dir = path.join(os.homedir(), ".lmstudio", "server-logs", `${yyyy}-${mm}`);
    if (!fs.existsSync(dir)) return undefined;
    const prefix = `${yyyy}-${mm}-${dd}.`;
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".log"))
      .map((f) => ({ full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return candidates[0]?.full;
  } catch {
    return undefined;
  }
}

function currentLogByteOffset(): number {
  const logFile = resolveLatestServerLogFile();
  if (!logFile) return 0;
  try {
    return fs.statSync(logFile).size;
  } catch {
    return 0;
  }
}

function readLiveSlotTelemetry(startByteOffset = 0): LiveSlotTelemetry {
  const logFile = resolveLatestServerLogFile();
  if (!logFile) return {};
  try {
    const stat = fs.statSync(logFile);
    const maxRead = 65_536;
    const readFrom =
      startByteOffset > 0 && stat.size > startByteOffset
        ? Math.max(startByteOffset, stat.size - maxRead)
        : Math.max(0, stat.size - maxRead);
    const bytesToRead = stat.size - readFrom;
    if (bytesToRead <= 0) return {};

    const fd = fs.openSync(logFile, "r");
    let tail = "";
    try {
      const buf = Buffer.allocUnsafe(bytesToRead);
      const n = fs.readSync(fd, buf, 0, bytesToRead, readFrom);
      tail = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const out: LiveSlotTelemetry = {};
    const keepMatches = [...tail.matchAll(/f_keep\s*=\s*([0-9.]+)/g)];
    if (keepMatches.length > 0) {
      const pct = Math.round(Number.parseFloat(keepMatches[keepMatches.length - 1][1]) * 100);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) out.kvKeepPct = pct;
    }
    const evalMatches = [
      ...tail.matchAll(/prompt eval time\s*=\s*([0-9.]+)\s*ms\s*\/\s*(\d+)\s*tokens/gi),
    ];
    if (evalMatches.length > 0) {
      const last = evalMatches[evalMatches.length - 1];
      const evalMs = Number.parseFloat(last[1]);
      const evalTok = Number.parseInt(last[2], 10);
      if (Number.isFinite(evalMs) && evalMs >= 0) out.promptEvalMs = evalMs;
      if (Number.isFinite(evalTok) && evalTok > 0) out.promptEvalTokens = evalTok;
    }
    const speedMatches = [...tail.matchAll(/([0-9]+(?:\.[0-9]+)?)\s*tokens\/sec/gi)];
    if (speedMatches.length > 0) {
      const spd = Math.round(Number.parseFloat(speedMatches[speedMatches.length - 1][1]));
      if (Number.isFinite(spd) && spd > 0 && spd < 50_000) out.tokPerSec = spd;
    }
    return out;
  } catch {
    return {};
  }
}

function buildRingDriftNote(rawPct: number, sentPct: number): string {
  return `ℹ️ LM Studio's bottom-right ring counts the visible transcript (${rawPct}%), not what the model actually sees (${sentPct}%). Run /rescue anytime to open a fresh low-context session.`;
}

function buildToolPluginMap(tools: Tool[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const t of tools) {
    const anyT = t as unknown as { name?: string; pluginIdentifier?: string };
    if (anyT.name && anyT.pluginIdentifier) map.set(anyT.name, anyT.pluginIdentifier);
  }
  return map;
}

/**
 * Builds a Qwen/ChatML-safe recovery chat preserving strict `user -> assistant -> user` alternation.
 * Prevents raw `<tool_call>` XML text leaks caused by back-to-back `user` messages.
 */
export function buildLoopRecoveryMessages(
  baseMessages: WireMessage[],
  excerpt: string,
  hasTools: boolean,
): WireMessage[] {
  const out = baseMessages.map((m) => ({ ...m }));
  const lastRole = out[out.length - 1]?.role;
  const assistantNotes = excerpt.trim()
    ? `Partial analysis before interruption:\n${excerpt.trim()}`
    : "I have reviewed the context and am ready to take the next concrete action.";

  if (lastRole === "user" || lastRole === "tool") {
    out.push({ role: "assistant", content: assistantNotes });
  }
  out.push({
    role: "user",
    content: hasTools
      ? "Stop deliberating. Call the next required tool now OR give your concise final answer directly."
      : "Stop deliberating. Give your concise, direct final answer now.",
  });
  return out;
}

async function runThinkingLoopRecovery(
  source: LLM,
  baseMessages: WireMessage[],
  watchdog: ThinkingLoopWatchdog,
  ctl: PredictionLoopHandlerController,
  options: {
    tools: Tool[];
    isReadOnlyPlanMode: boolean;
    workspaceRoot?: string;
    allowedMcpTools?: string[];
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
    text: `⚡ Thinking loop broken (${trip.detail}) — ${options.tools.length > 0 ? "executing next step..." : "generating answer..."}`,
  });

  const excerpt = watchdog.extractUsefulExcerpt(1600);
  const recoveryWire = buildLoopRecoveryMessages(baseMessages, excerpt, options.tools.length > 0);
  const recoveryChat = buildChatFromWire(recoveryWire);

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
                  allowedMcpTools: options.allowedMcpTools,
                },
              );
              if (verdict.allowed) controller.allow();
              else {
                ctl.createStatus({ status: "error", text: `🔒 ${verdict.reason}` });
                controller.deny(verdict.reason ?? "Blocked in read-only /plan mode.");
              }
            }
          : undefined,
        handleInvalidToolRequest: (error, request) => {
          const firstLine = (error.message || String(error)).split(/\r?\n/)[0].slice(0, 200);
          if (!request) return undefined;
          return `Tool call error (${request.name}): ${firstLine}. Fix arguments and retry.`;
        },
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
            if (recoveryWatchdog.feed(cleanStreamReasoningChunk(frag.content), frag.tokensCount)) {
              recoveryAbort.abort();
            }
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
          if (recoveryWatchdog.feed(cleanStreamReasoningChunk(frag.content), frag.tokensCount)) {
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
        ? `⚡ Recovery stopped at secondary cap (${recoveryWatchdog.trip.detail})`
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
      const msg = error instanceof Error ? error.message : String(error);
      const errBlock = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      errBlock.appendText(`Silicon Harness error: ${msg}`);
    } catch {
      // Ignore
    }
  }
}

async function runHandler(ctl: PredictionLoopHandlerController): Promise<void> {
  // Instant < 1 ms preemption of any background sleep pass BEFORE touching the GPU!
  sleepScheduler.onTurnStart();
  let sleepSource: LLM | undefined;
  let sleepScope = "default";
  let sleepWs: string | undefined;
  let sleepEnabled = true;
  let sleepIdleMin = 10;

  try {
  const cfg = ctl.getPluginConfig(configSchematics);
  if (cfg.get("autoLaunchNotch")) {
    ensureNotchLaunched();
  }
  if (cfg.get("autoDownloadRustEngine") && !hasRustEngine()) {
    void ensureRustEngineInstalled(HARNESS_VERSION);
  }
  sleepEnabled = cfg.get("sleepConsolidation");
  sleepIdleMin = cfg.get("sleepIdleMinutes");
  const source = await ctl.tokenSource();
  if (isRealModel(source)) sleepSource = source;
  const history = await ctl.pullHistory();
  const wireMessages = toWireMessages(history);
  const rawWorkingDir = safeGetWorkingDirectory(ctl);
  const resolvedScope = resolveChatScope(
    wireMessages,
    rawWorkingDir,
    loadExplicitScopePin(rawWorkingDir),
  );
  const scopeId = resolvedScope.scopeId;
  const remoteTurnStartedAtMs = Date.now();
  const lastWireContent = String(wireMessages[wireMessages.length - 1]?.content ?? "").trim();
  const earlyRemoteAckSent = !lastWireContent.startsWith("/");
  if (earlyRemoteAckSent) {
    emitRemoteEvent({
      type: "turn_start",
      mode: "mirror",
      sessionId: scopeId,
      ts: remoteTurnStartedAtMs,
    });
  }
  sleepScope = scopeId;
  let boundProject = loadBoundProject(scopeId);
  let workspaceRoot = boundProject?.rootPath ?? rawWorkingDir;
  sleepWs = workspaceRoot;
  const allowedMcpTools = parseAllowedMcpList(cfg.get("planAllowedMcpTools"));

  let contextLength = 32768;
  let modelId = "";
  if (isRealModel(source)) {
    modelId = source.identifier ?? "";
    try {
      const len = await source.getContextLength();
      if (len > 0) contextLength = len;
    } catch {
      // Fallback
    }
  }

  const lastMsg = wireMessages[wireMessages.length - 1];
  const lastText = lastMsg?.role === "user" ? lastMsg.content.trim() : "";
  const isSlash = lastText.startsWith("/");

  let isPlanCreationTurn = false;
  let planGoal = "";
  let exploreCmd: ParsedExploreCommand | undefined;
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

    if (cmd === "/explore" || cmd === "/diverge") {
      forcedPhase = "deep_reason";
      exploreCmd = parseExploreCommand(lastText);
      effectiveUserText =
        exploreCmd.topic ||
        exploreCmd.fuseTargets ||
        "Go deeper with non-obvious, unconventional mechanisms.";
    }

    if (cmd === "/scope") {
      const targetScope = parts[1]?.trim();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-scope" },
      });
      if (targetScope && /^(?:unpin|reset|clear)$/i.test(targetScope)) {
        clearExplicitScopePin(workspaceRoot);
        block.appendText(`🔓 Cleared explicit scope pin.`);
      } else if (targetScope) {
        const clean = saveExplicitScopePin(targetScope, workspaceRoot);
        block.appendText(
          `✅ Explicit scope pinned to \`${clean}\` (persisted across restarts).\n• Run \`/scope unpin\` to clear.`,
        );
      } else {
        const scopes = listScopedPlanIds();
        const listText =
          scopes.length > 0
            ? scopes
                .map((s) => `• ${s.scopeId}${s.scopeId === scopeId ? " (THIS CHAT)" : ""} [${s.status.toUpperCase()}] — ${s.goal}`)
                .join("\n")
            : "(no scoped plans yet)";
        block.appendText(
          `Active Scope: \`${scopeId}\` (${resolvedScope.source})\n` +
            `• Workspace: ${workspaceRoot ?? "(none)"}\n` +
            `• Pin anytime: \`/scope <project-name>\`\n\nSaved Plans:\n${listText}`,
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
                skills.map((s) => `• ${s.slug} [${s.scope}] — ${s.description || s.filePath}`).join("\n")
            : `No learned skills yet. Run \`/learn\` to extract reusable workflows.`,
        );
        return;
      }
      const res = readLearnedSkill(skillName, scopeId);
      if (!res.ok) {
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-skill" },
        });
        block.appendText(`⚠️ ${res.error}`);
        return;
      }
      loadedSkillBody = { slug: res.slug, body: res.body };
      effectiveUserText = `Follow the loaded skill '${res.slug}' for the current task.`;
    }

    if (cmd === "/help") {
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Silicon Harness v${HARNESS_VERSION} (scope: ${scopeId} · ${resolvedScope.source}):\n\n` +
          `• /plan <goal>           — Read-only planning mode (blocks mutating tools)\n` +
          `• /plan approve          — Unlock execution tools & pin plan\n` +
          `• /plan show | clear     — Inspect or clear this chat's plan\n` +
          `• /project [path|new name|init|undo|clear] — Sandboxed coding project & AGENTS.md\n` +
          `• /colo [open|install|quit|status] — macOS Dynamic Island HUD companion (/notch alias)\n` +
          `• /remote [status|stop]  — Inspect or stop 1:1 Remote Control (QR inside Colo → Remote)\n` +
          `• /explore [--deep] <topic> — Latent synthesis (auto XTC + Min-P; --deep = 2-pass)\n` +
          `• /explore fuse 1+2      — Collide winners into one architecture ready for /plan\n` +
          `• /sleep                 — Consolidate pending episodes into durable memory now\n` +
          `• /memory [list|forget|clear] — Inspect or manage sleep-consolidated memory\n` +
          `• /scope [name|unpin]    — Inspect or pin scope ID for this workspace\n` +
          `• /learn <rule>          — Save scoped rule instantly (add --global for all chats)\n` +
          `• /learn                 — Auto-extract rules & skills for review (/learn save)\n` +
          `• /learn list|remove|clear|mute-global|unmute-global\n` +
          `• /skill <name|list>     — Load a learned skill body\n` +
          `• /compact [--deep]      — Compact context (0-LLM prune or deep summary)\n` +
          `• /rescue [--deep]       — Open fresh low-context LM Studio session\n` +
          `• /fast | /deep <prompt> — Override thinking cap for this turn\n` +
          `• /status                — Live engine, context & memory status`,
      );
      return;
    }

    if (cmd === "/colo" || cmd === "/notch") {
      const notchSub = (parts[1] ?? "status").toLowerCase();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "colo" },
      });

      if (notchSub === "install") {
        const status = ctl.createStatus({
          status: "loading",
          text: "Compiling & installing Colo.app (~4s)...",
        });
        const res = await installNotchApp();
        status.setState({
          status: res.ok ? "done" : "error",
          text: res.ok ? "Colo installed & launched" : "Colo install failed",
        });
        block.appendText(
          res.ok
            ? `✅ Colo installed at \`${res.appPath ?? "~/Applications/Colo.app"}\` and launched with Follow LM Studio & Bionic enabled.\n• Auto-quits cleanly when both LM Studio and Bionic close.`
            : `⚠️ ${res.message}`,
        );
        return;
      }

      if (notchSub === "open" || notchSub === "start") {
        if (process.platform !== "darwin") {
          block.appendText("Colo is macOS-only (macOS 14+). Enable Bottom HUD Footer Card in plugin settings.");
          return;
        }
        const res = ensureNotchLaunched(true);
        if (res.launched) {
          block.appendText(`✅ Launched Colo (\`${res.appPath}\`) with Follow LM Studio & Bionic enabled.`);
        } else if (res.alreadyRunning) {
          block.appendText(`ℹ️ Colo is already running (\`${res.appPath}\`).`);
        } else {
          block.appendText(
            `Colo.app is not installed yet.\n` +
              `• Run \`/colo install\` to compile & install locally (~4s, zero Gatekeeper popup).`,
          );
        }
        return;
      }

      if (notchSub === "quit" || notchSub === "stop") {
        const stopped = quitNotchApp();
        block.appendText(stopped ? "🛑 Colo stopped." : "ℹ️ Colo was not running.");
        return;
      }

      const appPath = findInstalledNotchApp();
      const running = isNotchRunning();
      const autoLaunch = cfg.get("autoLaunchNotch") ? "on" : "off";
      block.appendText(
        `Colo (macOS Dynamic Island HUD):\n` +
          `• Platform: ${process.platform === "darwin" ? "macOS ✓" : `${process.platform} (unsupported; use Bottom HUD Footer Card)`}\n` +
          `• Installed: ${appPath ? `\`${appPath}\`` : "not installed — run `/colo install`"}\n` +
          `• Status: ${running ? "running ✓" : "stopped"}\n` +
          `• Auto-launch: ${autoLaunch} (Follow LM Studio & Bionic auto-quit enabled by default)\n\n` +
          `Commands: \`/colo open\` · \`/colo install\` · \`/colo quit\` *(alias: \`/notch\`)*`,
      );
      return;
    }

    if (cmd === "/remote") {
      const sub = (parts[1] ?? "status").toLowerCase();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-remote" },
      });
      if (sub === "stop" || sub === "cancel") {
        requestRemoteCancel();
        block.appendText("🛑 Requested stop for active remote/mirrored generation.");
        return;
      }
      const st = readRemoteState();
      if (!st || !st.active) {
        block.appendText(
          "Colo Remote (1:1) is currently **off**.\n" +
            "• Open **Colo → Remote** at the top of your Mac to turn it on and scan the QR code.",
        );
        return;
      }
      const paired = st.paired ? `yes (\`${String(st.pairedDevice ?? "phone")}\`)` : "waiting for QR scan";
      block.appendText(
        `Colo Remote (1:1):\n` +
          `• Status: active ✓\n` +
          `• Transport: ${String(st.transport ?? "lan")}\n` +
          `• Effective mode: ${String(st.effectiveMode ?? "mirror")}\n` +
          `• Paired: ${paired}\n` +
          `• URL: \`${String(st.url ?? "")}\`\n` +
          `• Blocked 2nd-device attempts: ${Number(st.blockedAttempts ?? 0)}`,
      );
      return;
    }

    if (cmd === "/project") {
      const rest = lastText.replace(/^\/project\b/i, "").trim();
      const projSub = (parts[1] ?? "").toLowerCase();
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-project" },
      });

      if (projSub === "clear" || projSub === "unbind") {
        clearBoundProject(scopeId);
        publishLiveHud(
          {
            projectRoot: undefined,
            projectSandboxed: false,
            hasAgentsMd: false,
            projectSkillsCount: 0,
            statusLine: "Project unbound",
          },
          true,
        );
        block.appendText(`🔓 Unbound project sandbox from \`${scopeId}\`.`);
        return;
      }

      if (projSub === "undo" || projSub === "revert") {
        const targetRoot = boundProject?.rootPath ?? workspaceRoot;
        if (!targetRoot) {
          block.appendText("No project bound. Run `/project <path>` or `/project new <name>` first.");
          return;
        }
        const res = undoProjectEdits(targetRoot);
        block.appendText(res.ok ? `↩️ ${res.message}` : `⚠️ ${res.message}`);
        return;
      }

      if (!rest || projSub === "status" || projSub === "list") {
        const recent = listRegisteredProjects();
        const activeAgents = findProjectAgentsFile(boundProject?.rootPath ?? workspaceRoot);
        const activeSkills = listProjectSkills(boundProject?.rootPath ?? workspaceRoot);
        const recentText =
          recent.length > 0
            ? recent
                .slice(0, 8)
                .map((p) => `• ${p.name}${p.rootPath === boundProject?.rootPath ? " (ACTIVE)" : ""} — ${p.rootPath}`)
                .join("\n")
            : "  (none yet — add from Silicon Notch or run `/project new <name>`)";
        block.appendText(
          `Project Sandbox (scope: ${scopeId}):\n` +
            `• Active: ${boundProject ? `${boundProject.name} (${boundProject.rootPath}) [SANDBOXED]` : "(none)"}\n` +
            `• AGENTS.md: ${activeAgents ?? "not found (run `/project init`)"}\n` +
            `• Project Skills: ${activeSkills.length}\n\n` +
            `Recent Projects:\n${recentText}\n\n` +
            `Usage: \`/project new <name>\` · \`/project <path>\` · \`/project init\` · \`/project undo\` · \`/project clear\``,
        );
        return;
      }

      const isNew = projSub === "new";
      const isInit = projSub === "init";
      const targetArg = isNew
        ? parts.slice(2).join(" ").trim()
        : isInit
          ? parts.slice(2).join(" ").trim() || boundProject?.rootPath || workspaceRoot || ""
          : rest;

      if (!targetArg) {
        block.appendText("Usage: `/project new <name>` or `/project <path-to-folder>`");
        return;
      }

      const { project, scaffold } = bindProject(scopeId, targetArg, isNew || isInit);
      boundProject = project;
      workspaceRoot = project.rootPath;
      const hasAgents = Boolean(findProjectAgentsFile(project.rootPath));
      const skillCount = listProjectSkills(project.rootPath).length;
      publishLiveHud(
        {
          workspaceName: project.name,
          scopeId,
          projectRoot: project.rootPath,
          projectSandboxed: true,
          hasAgentsMd: hasAgents,
          projectSkillsCount: skillCount,
          statusLine: `Project · ${project.name}`,
        },
        true,
      );
      block.appendText(
        `✅ Bound sandboxed project **${project.name}**\n` +
          `• Root: ${project.rootPath}\n` +
          `• Write sandbox: ON (\`sh_edit\` & \`sh_fs\` confined inside root)` +
          (scaffold && scaffold.created.length > 0
            ? `\n• Scaffolded: ${scaffold.created.join(", ")}`
            : hasAgents
              ? `\n• AGENTS.md detected (auto-loaded in Frozen KV Prefix)`
              : `\n• Tip: run \`/project init\` to scaffold AGENTS.md, .silicon/skills & .silicon/plans`),
      );
      return;
    }

    if (cmd === "/plan" || cmd === "/approve") {
      if (cmd === "/approve" || sub === "approve" || sub === "go" || sub === "execute") {
        const approved = approveActivePlan(scopeId, boundProject?.rootPath ?? workspaceRoot);
        if (approved) {
          publishLiveHud({ planStatus: "approved", statusLine: "Plan approved" }, true);
        }
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-plan" },
        });
        block.appendText(
          approved
            ? `✅ Plan APPROVED [${scopeId}] — execution tools unlocked!\n• Goal: ${approved.goal}\n• Saved: ${approved.filePath}`
            : `No active plan in scope \`${scopeId}\`. Create one with \`/plan <goal>\`.`,
        );
        return;
      }

      if (sub === "clear" || sub === "cancel" || sub === "reset") {
        const cleared = clearActivePlan(scopeId);
        if (cleared) {
          publishLiveHud({ planStatus: "none", statusLine: "Plan cleared" }, true);
        }
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-plan" },
        });
        block.appendText(cleared ? `Cleared active plan for \`${scopeId}\`.` : `No active plan in \`${scopeId}\`.`);
        return;
      }

      if (sub === "show" || sub === "status" || (!sub && cmd === "/plan")) {
        const active = loadActivePlan(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-plan" },
        });
        block.appendText(
          active
            ? `Active Plan [${active.status.toUpperCase()} · ${scopeId}] (${active.filePath}):\n\n${active.markdown}`
            : `No active plan in \`${scopeId}\`. Start one with \`/plan <goal>\`.`,
        );
        return;
      }

      isPlanCreationTurn = true;
      planGoal = lastText.replace(/^\/plan\s*/i, "").trim();
    }

    if (cmd === "/learn") {
      const isGlobal = parts.includes("--global");
      const filtered = parts.filter((p) => p !== "--global");
      const cleanSub = (filtered[1] ?? "").toLowerCase();
      const restText = filtered.slice(1).join(" ").trim();

      if (cleanSub === "mute-global" || cleanSub === "unmute-global") {
        const mute = cleanSub === "mute-global";
        saveScopePolicy(scopeId, { muteGlobalRules: mute, muteGlobalSkills: mute });
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(mute ? `🔇 Global rules muted for \`${scopeId}\`.` : `🔊 Global rules enabled for \`${scopeId}\`.`);
        return;
      }

      if (cleanSub === "list" || cleanSub === "show") {
        const globalRules = loadRules(undefined, true);
        const scopedRules = scopeId !== "default" ? loadRules(scopeId, false) : [];
        const skills = listLearnedSkills(scopeId);
        const pending = loadPendingProposal(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          `Learned Memory (scope: ${scopeId}):\n` +
            `• Scoped Rules (${scopedRules.length}):\n${scopedRules.length ? scopedRules.map((r, i) => `  ${i + 1}. ${r}`).join("\n") : "  (none)"}\n` +
            `• Global Rules (${globalRules.length}):\n${globalRules.length ? globalRules.map((r, i) => `  ${i + 1}. ${r}`).join("\n") : "  (none)"}\n` +
            `• Skills (${skills.length}):\n${skills.length ? skills.map((s) => `  • ${s.slug} [${s.scope}] — ${s.description}`).join("\n") : "  (none)"}` +
            (pending ? `\n• Pending proposal: ${pending.rules.length} rule(s), ${pending.skills.length} skill(s) — run \`/learn save\`.` : ""),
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
          block.appendText(`No pending \`/learn\` proposal in \`${scopeId}\`.`);
          return;
        }
        let added = 0;
        let targetFile = getRulesFilePath(scopeId, isGlobal);
        for (const r of pending.rules) {
          const res = addRule(r, scopeId, isGlobal);
          targetFile = res.filePath;
          if (res.added) added++;
        }
        const savedSkills = pending.skills.map((s) => saveLearnedSkill(s.name, s.description, s.body, scopeId, isGlobal).filePath);
        clearPendingProposal(scopeId);
        block.appendText(
          `✅ Saved ${added} rule(s) to ${targetFile}` +
            (savedSkills.length ? `\n• Skills: ${savedSkills.join(", ")}` : ""),
        );
        return;
      }

      if (cleanSub === "remove" || cleanSub === "delete" || cleanSub === "rm") {
        const idx = Number.parseInt(filtered[2] ?? "", 10);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        if (!Number.isFinite(idx) || idx < 1) {
          block.appendText("Usage: `/learn remove [--global] <number>`");
          return;
        }
        const res = removeRuleByIndex(idx, scopeId, isGlobal);
        block.appendText(res.removed ? `Removed #${idx}: "${res.removed}" (${res.remaining} left).` : `No rule at #${idx}.`);
        return;
      }

      if (cleanSub === "clear") {
        const count = clearAllRules(scopeId, isGlobal);
        clearPendingProposal(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(`Cleared ${count} rule(s).`);
        return;
      }

      if (restText.length > 0) {
        const res = addRule(restText, scopeId, isGlobal);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText(
          res.added
            ? `✅ Learned [${isGlobal ? "GLOBAL" : scopeId}] (${res.total} total): ${restText}`
            : `Rule already saved (${res.total} total).`,
        );
        return;
      }

      if (!isRealModel(source)) {
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-learn" },
        });
        block.appendText("Load a model for auto-extraction, or use `/learn <rule>` directly.");
        return;
      }

      const status = ctl.createStatus({ status: "loading", text: "Extracting reusable rules & skills..." });
      const extractChat = buildChatFromWire(priorMessages);
      extractChat.append("user", buildLearnExtractionPrompt());
      const pred = source.respond(extractChat, {
        maxTokens: 900,
        contextOverflowPolicy: "truncateMiddle",
      });
      ctl.onAborted(() => void pred.cancel());
      const res = await pred;
      const rawOut = (res.nonReasoningContent || res.content || "").trim();
      const proposal = parseLearnExtraction(rawOut);
      savePendingProposal(proposal, scopeId);
      status.setState({ status: "done", text: `Proposed ${proposal.rules.length} rule(s) & ${proposal.skills.length} skill(s)` });
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-learn" },
      });
      block.appendText(
        `Proposed Memory (${scopeId}) — NOT saved yet:\n\n${rawOut || "(none)"}\n\n` +
          `• \`/learn save\` to save for this chat, or \`/learn save --global\` for all chats.`,
      );
      return;
    }

    if (cmd === "/sleep" || cmd === "/memory") {
      if (cmd === "/sleep" || sub === "sleep" || sub === "consolidate") {
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-memory" },
        });
        if (!isRealModel(source)) {
          block.appendText("Load a local model first to run `/sleep` consolidation.");
          return;
        }
        const status = ctl.createStatus({
          status: "loading",
          text: "🧠 Sleep consolidation: distilling pending episodes into durable facts & dead-ends...",
        });
        const res = await sleepScheduler.runSleepPass(source, scopeId, workspaceRoot, {
          minEpisodes: 1,
          isBackground: false,
        });
        if (!res.ok) {
          status.setState({ status: "done", text: `🧠 Sleep skipped: ${res.skippedReason ?? "nothing pending"}` });
          block.appendText(`ℹ️ ${res.skippedReason ?? "No pending episodes to consolidate."}`);
          return;
        }
        const sec = (res.latencyMs / 1000).toFixed(1);
        status.setState({
          status: "done",
          text: `🧠 Consolidated ${res.consolidatedEpisodes} ep(s) → +${res.insertedMemories} new, ${res.reinforcedMemories} reinforced (${res.deadEnds} dead-end) in ${sec}s`,
        });
        block.appendText(
          `Sleep consolidation complete (${res.engine === "rust" ? "Rust SQLite FTS5" : "TS fallback"}):\n` +
            `• Episodes consolidated: ${res.consolidatedEpisodes}\n` +
            `• Memories saved: +${res.insertedMemories} new, ${res.reinforcedMemories} reinforced (${res.deadEnds} dead-end)\n` +
            `• Active memories in scope: ${res.totalActiveMemories}\n` +
            `• Run \`/memory\` to inspect or start a new chat in this workspace to see instant recall.`,
        );
        return;
      }

      if (sub === "forget" || sub === "delete" || sub === "rm") {
        const id = Number.parseInt(parts[2] ?? "", 10);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-memory" },
        });
        if (!Number.isFinite(id) || id < 1) {
          block.appendText("Usage: `/memory forget <id>` (run `/memory` to see IDs).");
          return;
        }
        const removed = await forgetMemory(id);
        block.appendText(removed ? `🗑️ Forgot consolidated memory #${id}.` : `No active memory with ID #${id}.`);
        return;
      }

      if (sub === "clear" || sub === "reset") {
        const cleared = await clearMemories(scopeId);
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-memory" },
        });
        block.appendText(
          `🧹 Cleared ${cleared.memoriesCleared} consolidated memor${cleared.memoriesCleared === 1 ? "y" : "ies"} and ${cleared.episodesCleared} pending episode(s) in \`${scopeId}\`.`,
        );
        return;
      }

      const list = await listMemories(scopeId, workspaceRoot, 25);
      const lastSleep = list.lastSleepAt
        ? new Date(list.lastSleepAt * 1000).toLocaleString()
        : "never";
      const rows =
        list.memories.length > 0
          ? list.memories
              .map((m) => {
                const tag =
                  m.kind === "dead_end"
                    ? "[DEAD-END]"
                    : m.kind === "decision"
                      ? "[DECISION]"
                      : "[FACT]";
                const fileNote = m.filePath ? ` · ${path.basename(m.filePath)}` : "";
                return `• #${m.id} ${tag} ${m.content} (sal ${m.salience.toFixed(2)} · ${m.recallCount}x${fileNote})`;
              })
              .join("\n")
          : "  (none yet — chat normally, then run `/sleep` or wait for idle auto-sleep)";
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-memory" },
      });
      block.appendText(
        `Consolidated Memory (scope: ${scopeId}${workspaceRoot ? ` · ws: ${path.basename(workspaceRoot)}` : ""}):\n` +
          `• Active memories: ${list.memories.length} | Pending episodes: ${list.pendingEpisodes} | Last sleep: ${lastSleep}\n\n` +
          `${rows}\n\n` +
          `Commands: \`/sleep\` (consolidate now) · \`/memory forget <id>\` · \`/memory clear\``,
      );
      return;
    }

    if (cmd === "/status" || cmd === "/usage") {
      const activePlan = loadActivePlan(scopeId);
      const mem = injectLearnedMemory(priorMessages, scopeId);
      const baseWithPlan = injectPinnedPlan(mem.messages, activePlan);
      const resp = await compactMessages({
        messages: baseWithPlan,
        context_length: contextLength,
        auto_compact: cfg.get("autoCompact"),
        trigger_percent: cfg.get("triggerPercent"),
        keep_recent_tokens: cfg.get("keepRecentTokens"),
        force: false,
        model: modelId,
      });

      const [exactRaw, exactSent, hippoList] = await Promise.all([
        countExactTokens(source, buildChatFromWire(priorMessages)),
        countExactTokens(source, buildChatFromWire(resp.messages)),
        listMemories(scopeId, workspaceRoot, 5),
      ]);

      // Estimate active tool JSON-schema overhead (respecting Lazy MCP Gateway)
      let toolSchemaTok = 0;
      let statusToolCount = 0;
      let statusDeferredCount = 0;
      let statusSavedSchemaTok = 0;
      if (isRealModel(source)) {
        let s: { tools: Tool[]; [Symbol.dispose](): void } | undefined;
        try {
          s = (await ctl.startToolUseSession()) as unknown as {
            tools: Tool[];
            [Symbol.dispose](): void;
          };
          const nativeTools = cfg.get("nativeWorkspaceTools")
            ? buildNativeWorkspaceTools({
                defaultCwd: workspaceRoot,
                scopeId,
                sandboxRoot: boundProject?.rootPath,
                projectRoot: boundProject?.rootPath ?? workspaceRoot,
                enableWebTools: cfg.get("enableWebTools"),
                webSearchProvider: cfg.get("webSearchProvider"),
                webSearchApiKey: cfg.get("webSearchApiKey"),
                searxngUrl: cfg.get("searxngUrl"),
              })
            : [];
          const seenNames = new Set(nativeTools.map((t) => t.name).filter(Boolean));
          const dedupedMcp = sortToolsDeterministically(
            (s?.tools ?? []).filter((t) => !t.name || !seenNames.has(t.name)),
          );
          const sortedNative = sortToolsDeterministically(nativeTools);
          const gw = applyLazyMcpGateway(sortedNative, dedupedMcp, {
            enabled: cfg.get("lazyMcpTools"),
            isReadOnlyPlanMode: activePlan?.status === "draft",
            planGuardOptions: { workspaceRoot, allowedMcpTools },
          });
          const activeFp = computeToolFingerprint(gw.activeTools);
          const fullFp = computeToolFingerprint([...sortedNative, ...dedupedMcp]);
          statusToolCount = gw.activeTools.length;
          statusDeferredCount = gw.deferredCount;
          toolSchemaTok = activeFp.estimatedSchemaTokens;
          statusSavedSchemaTok = Math.max(0, fullFp.estimatedSchemaTokens - activeFp.estimatedSchemaTokens);
        } catch {
          toolSchemaTok = 0;
        } finally {
          try {
            s?.[Symbol.dispose]?.();
          } catch {
            // ignore dispose errors
          }
        }
      }

      const rawTok = exactRaw ?? resp.tokens_before;
      const sentTok = exactSent ?? resp.tokens_after;
      const rawPct = Math.round((rawTok / contextLength) * 100);
      const sentPct = Math.round((sentTok / contextLength) * 100);
      const estTotalTok = sentTok + toolSchemaTok;
      const estTotalPct = Math.round((estTotalTok / contextLength) * 100);
      const dInfo = getRustDaemonInfo();
      const rustSt = resp.engine === "rust" ? null : getRustInstallStatus();
      const engineLine =
        resp.engine === "rust"
          ? `Rust Tokio daemon (v${dInfo.version || HARNESS_VERSION}, proto ${dInfo.protocol || 5}, warm persistent IPC)`
          : rustSt?.state === "downloading"
            ? "TypeScript built-in fallback (downloading prebuilt Rust binary...)"
            : "TypeScript built-in fallback (run bash scripts/install-rust-engine.sh)";
      const sleepModeStr = !cfg.get("sleepConsolidation")
        ? "off"
        : cfg.get("sleepIdleMinutes") > 0
          ? `auto @ ${cfg.get("sleepIdleMinutes")}m idle`
          : "manual /sleep";

      const statusHasAgents = Boolean(findProjectAgentsFile(boundProject?.rootPath));
      const statusSkillCount = listProjectSkills(boundProject?.rootPath).length;
      // Do NOT overwrite contextTokens / contextPct from /status — Colo tracks
      // true full-context tokens (incl. tool schemas) from llama.cpp & LM Studio ring.
      publishLiveHud(
        {
          state: "idle",
          modelId,
          workspaceName: workspaceRoot ? path.basename(workspaceRoot) : scopeId,
          scopeId,
          promptCount: wireMessages.filter((m) => m.role === "user").length,
          contextLength,
          planStatus: activePlan ? activePlan.status : "none",
          memoriesConsolidated: hippoList.memories.length,
          memoriesPending: hippoList.pendingEpisodes,
          engine: resp.engine,
          projectRoot: boundProject?.rootPath,
          projectSandboxed: Boolean(boundProject),
          hasAgentsMd: statusHasAgents,
          projectSkillsCount: statusSkillCount,
          statusLine: modelId ? `Connected · ${modelId.split("/").pop()}` : "Ready",
        },
        true,
      );

      const projectLine = boundProject
        ? `${boundProject.name} (${boundProject.rootPath}) [SANDBOXED · ${statusHasAgents ? "AGENTS.md ✓" : "no AGENTS.md"} · ${statusSkillCount} skill(s)]`
        : "none (bind via Colo or /project <path>)";
      const lmsRing = readLmsSelectedRingStats();
      const displayedPct = toolSchemaTok > 0 ? estTotalPct : sentPct;
      let ringNote = "";
      if (lmsRing) {
        const ringPct = Math.round((lmsRing.ringTokens / contextLength) * 100);
        if (Math.abs(ringPct - displayedPct) >= 3) {
          const thinkNote =
            lmsRing.strippedThinkTokens > 0
              ? `, incl. ${lmsRing.strippedThinkTokens.toLocaleString()} stripped <think>`
              : "";
          ringNote = ` · LM Studio ring: ${ringPct}% (${lmsRing.ringTokens.toLocaleString()} tok${thinkNote})`;
        }
      }
      const contextLine =
        (toolSchemaTok > 0
          ? `${formatTok(sentTok, exactSent !== undefined)} msg tok + ~${toolSchemaTok.toLocaleString()} tools (${statusToolCount}) ≈ ${estTotalTok.toLocaleString()} / ${contextLength.toLocaleString()} tok ${renderBar(estTotalTok / contextLength)} ${estTotalPct}%`
          : `${formatTok(sentTok, exactSent !== undefined)} / ${contextLength.toLocaleString()} tok ${renderBar(sentTok / contextLength)} ${sentPct}% (messages only)`) +
        ringNote;
      const lastKvDiag = getLastKvDiagnosis(scopeId);
      const lazyLine =
        statusDeferredCount > 0
          ? `\n• Lazy MCP Gateway: ${statusToolCount} active, ${statusDeferredCount} deferred (~${statusSavedSchemaTok.toLocaleString()} tok saved)`
          : "";
      const kvDiagLine = lastKvDiag
        ? `\n• Last KV Audit: ${lastKvDiag.broke ? `⚠️ ${lastKvDiag.summary}` : `✓ ${lastKvDiag.summary}`}`
        : "";
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Silicon Harness v${HARNESS_VERSION} (scope: ${scopeId} · ${resolvedScope.source}):\n` +
          `• Model: ${modelId || "unknown"} (${contextLength.toLocaleString()} tok)\n` +
          `• Engine: ${engineLine}\n` +
          `• Workspace: ${workspaceRoot ?? "(none)"}\n` +
          `• Project: ${projectLine}\n` +
          `• Active Plan: ${activePlan ? `${activePlan.status.toUpperCase()} — ${activePlan.goal}` : "none"}\n` +
          `• Memory: ${mem.scopedCount} scoped, ${mem.globalCount} global${mem.globalMuted ? " [MUTED]" : ""}, ${mem.skillCount} skill(s)\n` +
          `• Sleep Memory: ${hippoList.memories.length} consolidated, ${hippoList.pendingEpisodes} pending (${sleepModeStr})\n` +
          `• Context: ${contextLine}` +
          lazyLine +
          kvDiagLine +
          (rawPct >= 80 && rawPct - sentPct >= 10 ? `\n• ${buildRingDriftNote(rawPct, sentPct)}` : ""),
      );
      return;
    }

    if (cmd === "/compact" || cmd === "/compress" || cmd === "/rescue") {
      const forceDeep = parts.includes("--deep");
      const isRescue = cmd === "/rescue";
      const activePlan = loadActivePlan(scopeId);
      const mem = injectLearnedMemory(priorMessages, scopeId);
      const baseWithPlan = injectPinnedPlan(mem.messages, activePlan);

      const status = ctl.createStatus({
        status: "loading",
        text: forceDeep
          ? "Generating deep summary..."
          : isRescue
            ? "Creating rescued low-context LM Studio session..."
            : "Compacting context...",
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
            "Produce ONE concise technical handoff preserving all exact file paths, URLs, commands, hashes, ports, and constraints:\n" +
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

      const [exactBefore, exactAfter] = await Promise.all([
        countExactTokens(source, buildChatFromWire(baseWithPlan)),
        countExactTokens(source, buildChatFromWire(resp.messages)),
      ]);
      const tokBefore = exactBefore ?? resp.tokens_before;
      const tokAfter = exactAfter ?? resp.tokens_after;
      const isExact = exactBefore !== undefined && exactAfter !== undefined;
      const afterPct = Math.round((tokAfter / contextLength) * 100);
      const savedPct = tokBefore > 0 ? Math.round(((tokBefore - tokAfter) / tokBefore) * 100) : 0;

      status.setState({
        status: "done",
        text: `Compacted ${formatTok(tokBefore, isExact)} → ${formatTok(tokAfter, isExact)} tok ${renderBar(tokAfter / contextLength)} ${afterPct}% (-${savedPct}%) in ${Math.round(resp.report?.latency_ms ?? 0)}ms`,
      });

      const pendingSleep = isRescue && cfg.get("sleepConsolidation")
        ? await getPendingEpisodes(scopeId, 1, 1000)
        : undefined;
      publishLiveHud(
        {
          state: "idle",
          modelId,
          workspaceName: workspaceRoot ? path.basename(workspaceRoot) : scopeId,
          scopeId,
          contextTokens: tokAfter,
          contextLength,
          contextPct: afterPct,
          engine: resp.engine,
          statusLine: isRescue ? "Rescued session ready" : "Compacted context",
        },
        true,
      );
      const block = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "silicon-harness" },
      });
      block.appendText(
        `Compaction complete (${resp.engine === "rust" ? "Rust Tokio daemon" : "TS fallback"}):\n` +
          `• ${formatTok(tokBefore, isExact)} → ${formatTok(tokAfter, isExact)} tok (${afterPct}%, -${savedPct}%)` +
          (resp.rescued_conversation_path
            ? `\n• Rescued session saved: ${resp.rescued_conversation_path}\n  Open it from the left Chats sidebar to reset the UI ring.`
            : `\n• Run \`/rescue\` anytime to reset LM Studio's visible context ring in a fresh session.`) +
          (pendingSleep && pendingSleep.pendingTotal > 0
            ? `\n• 💡 ${pendingSleep.pendingTotal} episode(s) pending — run \`/sleep\` anytime to distill them for future sessions.`
            : ""),
      );
      return;
    }

    if (
      cmd !== "/fast" &&
      cmd !== "/deep" &&
      cmd !== "/explore" &&
      cmd !== "/diverge" &&
      cmd !== "/plan"
    ) {
      const typoHint = matchSlashTypo(lastText);
      if (typoHint) {
        const block = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-harness" },
        });
        block.appendText(typoHint);
        return;
      }
    }
  }

  // === MAIN HOT PATH (Zero pre-turn IPC tokenizers, Zero KV-busting user mutations!) ===
  let toolSession: { tools: Tool[]; [Symbol.dispose](): void } | undefined;
  if (isRealModel(source) && !exploreCmd) {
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
    const activePlan = loadActivePlan(scopeId);
    const isReadOnlyPlanMode = isPlanCreationTurn || activePlan?.status === "draft";

    const mcpTools = exploreCmd ? [] : (toolSession?.tools ?? []);
    const nativeTools =
      !exploreCmd && cfg.get("nativeWorkspaceTools")
        ? buildNativeWorkspaceTools({
            defaultCwd: workspaceRoot,
            scopeId,
            sandboxRoot: boundProject?.rootPath,
            projectRoot: boundProject?.rootPath ?? workspaceRoot,
            enableWebTools: cfg.get("enableWebTools"),
            webSearchProvider: cfg.get("webSearchProvider"),
            webSearchApiKey: cfg.get("webSearchApiKey"),
            searxngUrl: cfg.get("searxngUrl"),
          })
        : [];
    const seenNames = new Set(nativeTools.map((t) => t.name).filter(Boolean));
    const sortedNative = sortToolsDeterministically(nativeTools);
    const sortedMcp = sortToolsDeterministically(
      mcpTools.filter((t) => !t.name || !seenNames.has(t.name)),
    );
    const gwResult = applyLazyMcpGateway(sortedNative, sortedMcp, {
      enabled: cfg.get("lazyMcpTools"),
      isReadOnlyPlanMode,
      planGuardOptions: { workspaceRoot, allowedMcpTools },
    });
    if (gwResult.gatewayActive && !exploreCmd) {
      ctl.createStatus({
        status: "done",
        text: `⚡ Lazy MCP Gateway: ${gwResult.deferredCount} MCP tools deferred behind sh_tool_search + sh_tool_call`,
      });
    }
    const connectedTools = gwResult.activeTools;

  let effectiveTools = connectedTools;
  let blockedToolNames: string[] = [];
  if (isReadOnlyPlanMode && !exploreCmd) {
    const gated = filterReadOnlyTools(
      connectedTools,
      gwResult.gatewayActive && allowedMcpTools.length > 0
        ? [...allowedMcpTools, "sh_tool_call"]
        : allowedMcpTools,
    );
    effectiveTools = gated.allowed;
    blockedToolNames = gated.blockedNames;
    ctl.createStatus({
      status: "done",
      text: `🔒 PLAN MODE [${scopeId}]: ${effectiveTools.length} read-only tools · ${blockedToolNames.length} blocked`,
    });
  }

  const toolBlocks = new Map<
    number,
    { block: ReturnType<typeof ctl.createContentBlock>; reqId?: string }
  >();
  let activeToolResultBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
  const recordToolBlock = (
    callId: number,
    block: ReturnType<typeof ctl.createContentBlock>,
    reqId?: string,
  ) => {
    toolBlocks.set(callId, { block, reqId });
  };

  const toolLineMap = new Map<number, ReturnType<typeof ctl.createStatus>>();
  const upsertToolLine = (
    callId: number,
    status: "loading" | "done" | "error",
    text: string,
  ) => {
    try {
      const existing = toolLineMap.get(callId);
      if (existing) {
        existing.setState({ status, text });
        return existing;
      }
      const created = ctl.createStatus({ status, text });
      toolLineMap.set(callId, created);
      return created;
    } catch {
      return undefined;
    }
  };

  const phase = selectAdaptivePhase(effectiveUserText, cfg.get("maxThinkingTokens"), {
    isPlanTurn: isPlanCreationTurn,
    hasActiveApprovedPlan: activePlan?.status === "approved",
    forcePhase: forcedPhase,
  });

  let hudStatus: ReturnType<typeof ctl.createStatus> | undefined;
  const setHudText = (status: "loading" | "done" | "error", text: string) => {
    try {
      if (!hudStatus) hudStatus = ctl.createStatus({ status, text });
      else hudStatus.setState({ status, text });
    } catch {
      // Ignore
    }
  };
  const resetHudStatus = () => {
    try {
      hudStatus?.remove();
    } catch {
      // Ignore
    }
    hudStatus = undefined;
  };

  const toolStatusMap = new Map<number, ReturnType<typeof ctl.createToolStatus>>();
  const ensureToolStatus = (
    callId: number,
    initial: Parameters<typeof ctl.createToolStatus>[1],
  ) => {
    const existing = toolStatusMap.get(callId);
    if (existing) return existing;
    try {
      const created = ctl.createToolStatus(callId, initial);
      toolStatusMap.set(callId, created);
      return created;
    } catch {
      return undefined;
    }
  };

  const hudMemCounts = { consolidated: 0, pending: 0 };
  const hudWorkspaceName = workspaceRoot ? path.basename(workspaceRoot) : scopeId;
  const hudPromptCount = wireMessages.filter((m) => m.role === "user").length;
  const hudSessionStartMs = getSessionStartMs(scopeId);
  if (cfg.get("sleepConsolidation")) {
    void listMemories(scopeId, workspaceRoot, 50)
      .then((m) => {
        hudMemCounts.consolidated = m.memories.length;
        hudMemCounts.pending = m.pendingEpisodes;
      })
      .catch(() => {});
  }

  const toolPluginMap = buildToolPluginMap(effectiveTools);
  const turnToolEvents: ToolEpisodeEvent[] = [];
  let mutatingToolUsed = false;
  const resilientTools = wrapToolsForResilience(effectiveTools, ctl, {
    maxIdenticalCalls: 3,
    maxToolOutputChars: DEFAULT_MAX_TOOL_OUTPUT_CHARS,
    scopeId,
    persistLargeOutputs: cfg.get("persistLargeToolOutputs"),
    onToolStatus: (text, meta) => {
      const toolName = meta?.toolName ?? text.match(/'([^']+)'/)?.[1];
      const phase = meta?.phase ?? "running";
      const actionTitle = meta?.actionTitle ?? (toolName ? `🔧 ${toolName}` : text);
      const sec = ((meta?.elapsedMs ?? 0) / 1000).toFixed(phase === "running" ? 0 : 1);
      if (phase === "done" || phase === "error") {
        if (toolName) {
          emitRemoteEvent({
            type: "tool_end",
            name: toolName,
            isErr: phase === "error" || Boolean(meta?.softError),
            preview: meta?.outputPreview,
            badge: meta?.outcomeBadge,
            elapsedMs: meta?.elapsedMs,
            output: meta?.uiOutput,
          });
        }
        publishLiveHud(
          {
            statusLine: meta?.outputPreview ? `${actionTitle} → ${meta.outputPreview}` : actionTitle,
          },
          true,
        );
      } else {
        publishLiveHud(
          {
            state: "tool",
            activeTool: toolName,
            statusLine: actionTitle,
          },
          true,
        );
      }

      if (meta?.callId !== undefined) {
        if (phase === "running") {
          upsertToolLine(meta.callId, "loading", `${actionTitle} (${sec}s)`);
        } else {
          // Never prepend ✓/✗ — LM Studio's StatusStepState draws the single crisp status icon.
          const isBg = Boolean(meta.backgrounded);
          const isHardErr = phase === "error";
          const showBadge = meta.outcomeBadge && meta.outcomeBadge !== "exit 0";
          const badge = showBadge ? ` · ${meta.outcomeBadge}` : "";
          const arrow = meta.outputPreview ? ` → ${meta.outputPreview}` : "";
          const prefix = isBg ? "⏳ " : "";
          upsertToolLine(
            meta.callId,
            isHardErr ? "error" : "done",
            `${prefix}${actionTitle} (${sec}s${badge})${arrow}`,
          );
        }
      }

      const ts = meta?.callId !== undefined ? toolStatusMap.get(meta.callId) : undefined;
      if (ts) {
        try {
          if (phase === "running") {
            ts.setCustomStatusText(meta?.argPreview ? `${meta.argPreview} · ${sec}s` : `${sec}s`);
          } else if (phase === "done") {
            ts.setStatus({ type: "toolCallSucceeded", timeMs: meta?.elapsedMs ?? 0 });
          } else {
            ts.setStatus({ type: "toolCallFailed", error: meta?.error ?? "Tool call failed" });
          }
        } catch {
          // Ignore UI status errors
        }
      } else if (meta?.callId === undefined) {
        setHudText(
          phase === "done" ? "done" : phase === "error" ? "error" : "loading",
          text,
        );
      }
    },
    onToolEvent: (ev) => {
      if (turnToolEvents.length < 12) turnToolEvents.push(ev);
      if (/^(?:sh_edit|sh_fs)$|(?:write|edit|create|mkdir|delete|move|copy)/i.test(ev.tool)) {
        mutatingToolUsed = true;
      }
    },
    onSecretsRedacted: (toolName, count, kinds) => {
      ctl.createStatus({
        status: "done",
        text: `🛡️ Redacted ${count} secret(s) (${kinds.join(", ")}) from '${toolName}'`,
      });
    },
    onToolResult: (callId, formattedUiText) => {
      if (callId === undefined) return;
      const entry = toolBlocks.get(callId);
      // LM Studio SDK requires `roleOverride: "tool"` for `appendToolResult()` —
      // calling it on an `"assistant"` block throws silently and hides every tool output!
      try {
        activeToolResultBlock ??= ctl.createContentBlock({ roleOverride: "tool" });
        activeToolResultBlock.appendToolResult({
          callId,
          toolCallRequestId: entry?.reqId,
          content: formattedUiText,
        });
      } catch {
        // Ignore if mock/host controller rejects tool blocks
      }
    },
  });

  // Prefix-stable assembly: Global Rules -> Scoped Rules -> Project AGENTS.md -> Session-Pinned Consolidated Memory -> Pinned Plan -> Bit-Identical History!
  const memResult = injectLearnedMemory(
    isPlanCreationTurn ? wireMessages.slice(0, -1) : wireMessages,
    scopeId,
  );
  const projectCtx = injectProjectContext(memResult.messages, boundProject?.rootPath ?? workspaceRoot);
  let basePrefixMessages = projectCtx.messages;
  if (cfg.get("sleepConsolidation")) {
    const hippo = await injectConsolidatedMemory(basePrefixMessages, scopeId, workspaceRoot);
    basePrefixMessages = hippo.messages;
    if (!hippo.cacheHit && hippo.count > 0) {
      ctl.createStatus({
        status: "done",
        text: `🧠 Recalled ${hippo.count} consolidated memor${hippo.count === 1 ? "y" : "ies"} (session-pinned · KV-stable${hippo.staleEvicted > 0 ? ` · ${hippo.staleEvicted} stale evicted` : ""})`,
      });
    }
  }
  let preparedWire: WireMessage[];
  if (isPlanCreationTurn) {
    preparedWire = [
      ...basePrefixMessages,
      {
        role: "user",
        content: buildPlanGenerationInstruction(
          planGoal,
          resilientTools.map((t) => t.name).filter(Boolean),
        ),
      },
    ];
  } else {
    preparedWire = injectPinnedPlan(basePrefixMessages, activePlan);
    if (exploreCmd && preparedWire.length > 0) {
      const lastIdx = preparedWire.length - 1;
      const promptContent =
        exploreCmd.mode === "deep"
          ? buildDeepDivergePrompt(exploreCmd.topic)
          : exploreCmd.mode === "fuse"
            ? buildFusePrompt(
                exploreCmd.fuseTargets ?? "the top 2 strongest mechanisms from above",
                exploreCmd.topic,
              )
            : buildSinglePassExplorePrompt(exploreCmd.topic);
      preparedWire = [
        ...preparedWire.slice(0, lastIdx),
        {
          role: "user",
          content: promptContent,
        },
      ];
    } else if (loadedSkillBody && preparedWire.length > 0) {
      const lastIdx = preparedWire.length - 1;
      preparedWire = [
        ...preparedWire.slice(0, lastIdx),
        {
          role: "user",
          content: `[LOADED SKILL: ${loadedSkillBody.slug}]\n${loadedSkillBody.body}\n\n${effectiveUserText}`,
        },
      ];
    }
  }

  // Warm Rust Tokio daemon compaction (~0.15 ms) — zero OS process spawns!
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
  const turnToolFp = computeToolFingerprint(resilientTools);
  const turnSystemHash = computeSystemPrefixHash(compactResp.messages);
  const rawTok = compactResp.tokens_before;
  const sentTok = compactResp.tokens_after;
  const rawPct = Math.round((rawTok / contextLength) * 100);
  const sentPct = Math.round((sentTok / contextLength) * 100);

  let hudMode: HudMode = exploreCmd
    ? exploreCmd.mode === "deep"
      ? "EXPLORE_DEEP"
      : exploreCmd.mode === "fuse"
        ? "FUSE"
        : "EXPLORE"
    : isReadOnlyPlanMode
      ? "PLAN"
      : phase.phase === "fast_exec"
        ? "FAST"
        : "DEEP";
  const hudPlanStatus: "draft" | "approved" | "none" = activePlan
    ? activePlan.status
    : isPlanCreationTurn
      ? "draft"
      : "none";

  const prefillStartMs = Date.now();
  const remoteBatcher = createRemoteDeltaBatcher();
  if (!earlyRemoteAckSent) {
    emitRemoteEvent({
      type: "turn_start",
      mode: "mirror",
      sessionId: scopeId,
      ts: remoteTurnStartedAtMs,
    });
  }
  const logStartOffset = currentLogByteOffset();
  publishLiveHud(
    {
      state: "prefilling",
      mode: hudMode,
      modelId,
      workspaceName: hudWorkspaceName,
      scopeId,
      sessionStartedAtMs: hudSessionStartMs,
      promptCount: hudPromptCount,
      contextTokens: sentTok,
      contextLength,
      contextPct: sentPct,
      prefillProgress: 0,
      planStatus: hudPlanStatus,
      memoriesConsolidated: hudMemCounts.consolidated,
      memoriesPending: hudMemCounts.pending,
      engine: compactResp.engine,
      activeTool: undefined,
      projectRoot: boundProject?.rootPath,
      projectSandboxed: Boolean(boundProject),
      hasAgentsMd: projectCtx.hasAgentsMd,
      projectSkillsCount: projectCtx.skillCount,
      statusLine: `Prefilling ~${sentTok.toLocaleString()} tok...`,
    },
    true,
  );
  const prefillStatus = ctl.createStatus({
    status: "loading",
    text: compactResp.compacted
      ? `Silicon Harness (~${rawTok.toLocaleString()} → ~${sentTok.toLocaleString()} tok, ${sentPct}%) — prefilling [░░░░░░░░░░] 0%`
      : `Silicon Harness (~${sentTok.toLocaleString()} tok, ${sentPct}%) — prefilling [░░░░░░░░░░] 0%`,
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
    const effKv = computeEffectiveKvPct(sentTok, tel);
    if (effKv !== undefined) lastKvKeepPct = effKv;
    const kvStr = lastKvKeepPct !== undefined ? ` · KV ~${lastKvKeepPct}%` : "";
    const speedStr = tel.tokPerSec !== undefined ? ` · ~${tel.tokPerSec} tok/s` : "";
    publishLiveHud({
      state: "prefilling",
      prefillProgress: p,
      kvKeepPct: lastKvKeepPct,
      tokensPerSec: tel.tokPerSec,
      statusLine: `Prefilling ${Math.round(p * 100)}%${kvStr}`,
    });
    try {
      prefillStatus.setState({
        status: "loading",
        text: `Prefilling ~${sentTok.toLocaleString()} tok ${renderBar(p)} ${Math.round(p * 100)}%${speedStr}${kvStr}${etaStr}`,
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
    const tel = readLiveSlotTelemetry(logStartOffset);
    const effKv = computeEffectiveKvPct(effectiveTok, tel);
    if (effKv !== undefined) lastKvKeepPct = effKv;
    const kvStr = lastKvKeepPct !== undefined ? ` · KV ~${lastKvKeepPct}%` : "";
    const ttftSec =
      verifiedStats?.timeToFirstTokenSec ?? Math.max(0.1, (Date.now() - prefillStartMs) / 1000);
    const ttftStr = ` · TTFT ${ttftSec < 10 ? `${ttftSec.toFixed(1)}s` : formatEta(ttftSec)}`;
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
        : `~${sentTok.toLocaleString()}`;
    const modeLabel = exploreCmd
      ? exploreCmd.mode === "deep"
        ? "🌌 EXPLORE --deep"
        : exploreCmd.mode === "fuse"
          ? "🧬 FUSE"
          : "🌌 EXPLORE"
      : phase.phase === "fast_exec"
        ? "⚡ FAST"
        : "🧠 DEEP";
    try {
      prefillStatus.setState({
        status: "done",
        text: `Context: ${displayTok} / ${contextLength.toLocaleString()} tok ${renderBar(effectiveTok / contextLength)} ${effectivePct}%${kvStr}${ttftStr}${planBadge} · ${modeLabel}`,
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
      ctl.createStatus({ status: "done", text: buildRingDriftNote(rawPct, effectivePct) });
    }
  };

  const maybeShowProactiveTip = () => {
    if (ctl.abortSignal.aborted || !cfg.get("proactiveCommandTips")) return;
    const effectiveTok = verifiedStats?.promptTokensCount ?? sentTok;
    const effectivePct = Math.round((effectiveTok / contextLength) * 100);
    const tip = predictProactiveTip({
      userText: effectiveUserText,
      isSlash,
      hasActivePlan: Boolean(activePlan) || isPlanCreationTurn,
      hasBoundProject: Boolean(boundProject),
      mutatingToolUsed,
      contextPct: effectivePct,
      compacted: compactResp.compacted,
      loopTripped: Boolean(watchdog.trip),
      ringDriftShown: driftNoteShown,
    });
    if (tip) {
      try {
        ctl.createStatus({ status: "done", text: tip });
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
    publishLiveHud(
      {
        state: "idle",
        activeTool: undefined,
        statusLine: "Stopped",
      },
      true,
    );
    remoteBatcher.flush();
    emitRemoteEvent({ type: "turn_done" });
  });

  const effectiveThinkingCap =
    exploreCmd && phase.thinkingCap > 0
      ? Math.max(phase.thinkingCap, 4000)
      : phase.thinkingCap;
  const watchdog = new ThinkingLoopWatchdog(effectiveThinkingCap);
  let generatedOutput = "";
  let currentRound = 1;
  let genTokInRound = 0;
  let genStartMs = Date.now();
  let lastHudUpdateMs = 0;

  const finishTurnHud = (stats?: LLMPredictionStats) => {
    if (stats) verifiedStats = stats;
    const enginePromptTok = verifiedStats?.promptTokensCount;
    const effectiveTok = enginePromptTok ?? sentTok;
    const effectivePct = Math.round((effectiveTok / contextLength) * 100);
    const finalTel = readLiveSlotTelemetry(logStartOffset);
    const finalKv = computeEffectiveKvPct(effectiveTok, finalTel);
    if (finalKv !== undefined) lastKvKeepPct = finalKv;
    const kvDiag = recordAndDiagnoseKvTurn(
      scopeId,
      {
        modelId,
        systemPrefixHash: turnSystemHash,
        toolsOrderHash: turnToolFp.toolsOrderHash,
        toolNames: turnToolFp.toolNames,
        perToolHashes: turnToolFp.perToolHashes,
      },
      { effectiveKvPct: lastKvKeepPct, evalTokens: finalTel.promptEvalTokens },
    );
    if (
      kvDiag.broke &&
      kvDiag.reasons.some((r) =>
        ["tool_schema_mutated", "tool_order_changed", "system_prompt_changed"].includes(r),
      ) &&
      !ctl.abortSignal.aborted
    ) {
      try {
        ctl.createStatus({
          status: "done",
          text: `⚠️ KV prefix break detected: ${kvDiag.summary}`,
        });
      } catch {
        // Ignore
      }
    }
    const ttftSec =
      verifiedStats?.timeToFirstTokenSec ?? Math.max(0.1, (Date.now() - prefillStartMs) / 1000);
    const tps = verifiedStats?.tokensPerSecond;
    const finalPlanStatus: "draft" | "approved" | "none" = activePlan
      ? activePlan.status
      : isPlanCreationTurn
        ? "draft"
        : "none";

    const finalState = publishLiveHud(
      {
        state: "idle",
        mode: hudMode,
        modelId,
        workspaceName: hudWorkspaceName,
        scopeId,
        sessionStartedAtMs: hudSessionStartMs,
        promptCount: hudPromptCount,
        contextTokens: effectiveTok,
        contextLength,
        contextPct: effectivePct,
        kvKeepPct: lastKvKeepPct,
        ttftSec,
        tokensPerSec: tps,
        prefillProgress: 1,
        activeTool: undefined,
        planStatus: finalPlanStatus,
        memoriesConsolidated: hudMemCounts.consolidated,
        memoriesPending: hudMemCounts.pending,
        engine: compactResp.engine,
        statusLine: "Ready",
      },
      true,
    );
    remoteBatcher.flush();
    emitRemoteEvent({ type: "turn_done" });

    if (cfg.get("showBottomHudCard") && !ctl.abortSignal.aborted) {
      try {
        const hudBlock = ctl.createContentBlock({
          includeInContext: false,
          style: { type: "customLabel", label: "silicon-hud", color: "blue" },
        });
        hudBlock.appendText(formatBottomHudCard(finalState));
      } catch {
        // Ignore UI footer errors
      }
    }
  };

  const updateGenHud = (isThinking: boolean, customPrefix?: string) => {
    const now = Date.now();
    if (now - lastHudUpdateMs < 1200) return;
    lastHudUpdateMs = now;
    const elapsedSec = Math.max(0.5, (now - genStartMs) / 1000);
    const tpsNum = genTokInRound / elapsedSec;
    const tps = tpsNum.toFixed(1);
    const modeTag =
      customPrefix ??
      (exploreCmd
        ? exploreCmd.mode === "fuse"
          ? "🧬 FUSE"
          : "🌌 EXPLORE"
        : phase.phase === "fast_exec"
          ? "⚡ FAST"
          : "🧠 DEEP");
    const capStr = effectiveThinkingCap > 0 ? `/${effectiveThinkingCap.toLocaleString()}` : "";
    const detail = isThinking
      ? `Thinking ${watchdog.totalReasoningTokens.toLocaleString()}${capStr} tok`
      : `Generating ${genTokInRound} tok`;
    const line = `${modeTag} · Round ${currentRound} · ${detail} · ${tps} tok/s`;
    if (!activeBlock) {
      setHudText("loading", line);
    }
    publishLiveHud({
      state: isThinking ? "thinking" : "generating",
      mode: hudMode,
      tokensPerSec: tpsNum,
      activeTool: undefined,
      statusLine: detail,
    });
  };

  const recordTurnEpisodeAsync = () => {
    if (ctl.abortSignal.aborted || !cfg.get("sleepConsolidation") || exploreCmd) return;
    const trimmedOut = generatedOutput.trim();
    if (effectiveUserText.length < 15 && turnToolEvents.length === 0 && trimmedOut.length < 40) {
      return;
    }
    void recordEpisode({
      scopeId,
      workspaceRoot,
      userText: effectiveUserText,
      assistantText: trimmedOut,
      toolEvents: turnToolEvents,
    }).catch(() => {});
  };

  const maybePersistPlan = () => {
    if (ctl.abortSignal.aborted) return;
    const trimmed = generatedOutput.trim();
    if (!trimmed) return;
    if (isPlanCreationTurn) {
      const saved = saveActivePlan(
        planGoal || "Conversation Plan",
        trimmed,
        "draft",
        scopeId,
        boundProject?.rootPath ?? workspaceRoot,
      );
      ctl.createStatus({
        status: "done",
        text: `📋 Plan saved (${saved.filePath}). Type /plan approve to unlock execution.`,
      });
    } else if (
      activePlan?.status === "draft" &&
      (trimmed.includes("## Ordered Execution Steps") || trimmed.includes("## Goal"))
    ) {
      const updated = saveActivePlan(
        activePlan.goal,
        trimmed,
        "draft",
        scopeId,
        boundProject?.rootPath ?? workspaceRoot,
      );
      ctl.createStatus({
        status: "done",
        text: `📋 Draft plan updated (${updated.filePath}). Type /plan approve when ready.`,
      });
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
    maybeShowProactiveTip();
    return;
  }

  if (resilientTools.length === 0) {
    // === /explore --deep: 2-Pass Split Sampling (Diverge T=1.0/XTC=0.50 -> Converge T=0.30/XTC=off) ===
    if (exploreCmd?.mode === "deep") {
      const pass1Status = ctl.createStatus({
        status: "loading",
        text: "🌌 Pass 1/2: Divergent weight retrieval (T=1.0 · XTC 0.50 · Min-P 0.04)...",
      });
      const pass1Abort = new AbortController();
      ctl.onAborted(() => pass1Abort.abort());
      const pass1Watchdog = new ThinkingLoopWatchdog(effectiveThinkingCap);
      let pass1Raw = "";
      let pass1Tok = 0;
      const pass1StartMs = Date.now();
      let lastPass1HudMs = 0;

      const pass1Pred = source.respond(view, {
        ...EXPLORE_SAMPLING.deepDivergePass,
        maxTokens: 2400,
        contextOverflowPolicy: "stopAtLimit",
        onPromptProcessingProgress: updatePrefillProgress,
        onPredictionFragment: (fragment) => {
          markPrefillDone();
          if (pass1Abort.signal.aborted) return;
          pass1Tok += Math.max(1, fragment.tokensCount || 1);
          if (fragment.reasoningType === "none") {
            pass1Raw += fragment.content;
          } else if (fragment.reasoningType === "reasoning") {
            const cleanThink = cleanStreamReasoningChunk(fragment.content);
            if (pass1Watchdog.feed(cleanThink, fragment.tokensCount)) {
              pass1Abort.abort();
              void pass1Pred.cancel();
            }
          }
          const now = Date.now();
          if (now - lastPass1HudMs >= 1200) {
            lastPass1HudMs = now;
            const tps = (pass1Tok / Math.max(0.5, (now - pass1StartMs) / 1000)).toFixed(1);
            try {
              pass1Status.setState({
                status: "loading",
                text: `🌌 Pass 1/2: Divergent retrieval (T=1.0 · XTC 0.50) · ${pass1Tok} tok @ ${tps} tok/s`,
              });
            } catch {
              // Ignore
            }
          }
        },
      });
      pass1Abort.signal.addEventListener("abort", () => void pass1Pred.cancel(), { once: true });

      let pass1Stats: LLMPredictionStats | undefined;
      try {
        const p1Res = await pass1Pred.result();
        pass1Stats = p1Res.stats;
        const p1Text = (p1Res.nonReasoningContent || p1Res.content || "").trim();
        if (p1Text) pass1Raw = p1Text;
      } catch (err) {
        if (!pass1Watchdog.trip && !ctl.abortSignal.aborted) throw err;
      }

      if (ctl.abortSignal.aborted) return;

      const rawDivergent =
        pass1Raw.trim() ||
        (pass1Watchdog.trip ? pass1Watchdog.extractUsefulExcerpt(2000) : "");
      try {
        pass1Status.setState({
          status: "done",
          text: pass1Watchdog.trip
            ? `🌌 Pass 1/2 capped (${pass1Tok} tok) — forwarding ideas to Pass 2 critique`
            : `🌌 Pass 1/2 done (${pass1Stats?.predictedTokensCount ?? pass1Tok} tok @ ${(pass1Stats?.tokensPerSecond ?? 0).toFixed(1)} tok/s)`,
        });
      } catch {
        // Ignore
      }

      // Pass 2 reuses 100% of Pass 1's compacted conversation KV prefix!
      const prefixMessages = compactResp.messages.slice(0, -1);
      const convergeWire: WireMessage[] = [
        ...prefixMessages,
        {
          role: "user",
          content: rawDivergent
            ? buildDeepConvergePrompt(exploreCmd.topic, rawDivergent)
            : buildSinglePassExplorePrompt(exploreCmd.topic),
        },
      ];
      const convergeView = buildChatFromWire(convergeWire);

      let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
      let thinkingBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
      const mainBlock = () => (activeBlock ??= ctl.createContentBlock());
      genTokInRound = 0;
      genStartMs = Date.now();
      setHudText("loading", "🔬 Pass 2/2: Adversarial filter & collision (T=0.30 · XTC off)...");

      const pass2Pred = source.respond(convergeView, {
        ...EXPLORE_SAMPLING.deepConvergePass,
        contextOverflowPolicy: "stopAtLimit",
        onPromptProcessingProgress: (p) => {
          setHudText(
            "loading",
            `🔬 Pass 2/2 prefilling (KV prefix reused) ${Math.round(p * 100)}%...`,
          );
        },
        onPredictionFragment: (fragment) => {
          if (loopAbort.signal.aborted) return;
          genTokInRound += Math.max(1, fragment.tokensCount || 1);
          if (fragment.reasoningType === "none") {
            thinkingBlock = undefined;
            generatedOutput += fragment.content;
            mainBlock().appendText(fragment.content, { tokensCount: fragment.tokensCount });
            updateGenHud(false, "🔬 Pass 2/2");
          } else {
            thinkingBlock ??= ctl.createContentBlock({
              includeInContext: false,
              style: { type: "thinking" },
            });
            const cleanThink = cleanStreamReasoningChunk(fragment.content);
            if (cleanThink) thinkingBlock.appendText(cleanThink, { tokensCount: fragment.tokensCount });
            if (fragment.reasoningType === "reasoning") {
              updateGenHud(true, "🔬 Pass 2/2");
              if (watchdog.feed(cleanThink, fragment.tokensCount)) {
                loopAbort.abort();
                void pass2Pred.cancel();
              }
            }
          }
        },
      });
      loopAbort.signal.addEventListener("abort", () => void pass2Pred.cancel(), { once: true });

      try {
        const res = await pass2Pred.result();
        if (!watchdog.trip) {
          generatedOutput = (res.nonReasoningContent || res.content || generatedOutput).trim();
          prefillDone = true;
          renderFinalReceipt(res.stats ?? pass1Stats);
          setHudText(
            "done",
            `🌌 EXPLORE --deep done · ${res.stats?.predictedTokensCount ?? genTokInRound} tok @ ${(res.stats?.tokensPerSecond ?? 0).toFixed(1)} tok/s`,
          );
        }
      } catch (err) {
        if (!watchdog.trip) throw err;
      }

      if (watchdog.trip && !ctl.abortSignal.aborted) {
        markPrefillDone();
        publishLiveHud(
          {
            state: "loop_caught",
            statusLine: `Loop caught (${watchdog.trip.detail}) — recovering`,
          },
          true,
        );
        const recovered = await runThinkingLoopRecovery(source, convergeWire, watchdog, ctl, {
          tools: [],
          isReadOnlyPlanMode: false,
          workspaceRoot,
          allowedMcpTools,
        });
        if (recovered) generatedOutput = recovered;
      }

      if (!ctl.abortSignal.aborted) {
        try {
          ctl.createStatus({ status: "done", text: EXPLORE_FOLLOWUP_TIP });
        } catch {
          // Ignore
        }
      }
      maybeShowRingDriftNote();
      finishTurnHud(verifiedStats ?? pass1Stats);
      return;
    }

    // === Single-pass /explore, /explore fuse, or normal no-tool respond ===
    const exploreSampling = exploreCmd
      ? exploreCmd.mode === "fuse"
        ? EXPLORE_SAMPLING.fusePass
        : EXPLORE_SAMPLING.singlePass
      : undefined;

    if (exploreCmd) {
      ctl.createStatus({
        status: "done",
        text:
          exploreCmd.mode === "fuse"
            ? `🧬 /explore fuse (${exploreCmd.fuseTargets}) · T=0.45 · Min-P 0.05 · XTC off`
            : "🌌 /explore · Auto-sampling: T=0.92 · Min-P 0.04 · XTC 0.35 (preset untouched on normal turns)",
      });
    }

    let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
    let thinkingBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
    const mainBlock = () => (activeBlock ??= ctl.createContentBlock());

    const pred = source.respond(view, {
      ...(exploreSampling ?? {}),
      contextOverflowPolicy: "stopAtLimit",
      onPromptProcessingProgress: updatePrefillProgress,
      onPredictionFragment: (fragment) => {
        markPrefillDone();
        if (loopAbort.signal.aborted) return;
        if (consumeRemoteCancel(remoteTurnStartedAtMs)) {
          loopAbort.abort();
          void pred.cancel();
          return;
        }
        genTokInRound += Math.max(1, fragment.tokensCount || 1);
        if (fragment.reasoningType === "none") {
          thinkingBlock = undefined;
          generatedOutput += fragment.content;
          mainBlock().appendText(fragment.content, { tokensCount: fragment.tokensCount });
          remoteBatcher.pushText(fragment.content);
          updateGenHud(false);
        } else {
          thinkingBlock ??= ctl.createContentBlock({
            includeInContext: false,
            style: { type: "thinking" },
          });
          const cleanThink = cleanStreamReasoningChunk(fragment.content);
          if (cleanThink) {
            thinkingBlock.appendText(cleanThink, { tokensCount: fragment.tokensCount });
            remoteBatcher.pushThinking(cleanThink);
          }
          if (fragment.reasoningType === "reasoning") {
            updateGenHud(true);
            if (watchdog.feed(cleanThink, fragment.tokensCount)) {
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
        const doneTag = exploreCmd
          ? exploreCmd.mode === "fuse"
            ? "🧬 FUSE"
            : "🌌 EXPLORE"
          : phase.phase === "fast_exec"
            ? "⚡ FAST"
            : "🧠 DEEP";
        setHudText(
          "done",
          `${doneTag} done · ${res.stats?.predictedTokensCount ?? genTokInRound} tok @ ${(res.stats?.tokensPerSecond ?? 0).toFixed(1)} tok/s`,
        );
      }
    } catch (err) {
      if (!watchdog.trip) throw err;
    }

    if (watchdog.trip && !ctl.abortSignal.aborted) {
      markPrefillDone();
      publishLiveHud(
        {
          state: "loop_caught",
          statusLine: `Loop caught (${watchdog.trip.detail}) — recovering`,
        },
        true,
      );
      const recovered = await runThinkingLoopRecovery(source, compactResp.messages, watchdog, ctl, {
        tools: [],
        isReadOnlyPlanMode: !exploreCmd && isReadOnlyPlanMode,
        workspaceRoot,
        allowedMcpTools,
      });
      if (recovered) generatedOutput = recovered;
    }

    if (exploreCmd && !ctl.abortSignal.aborted) {
      try {
        ctl.createStatus({ status: "done", text: EXPLORE_FOLLOWUP_TIP });
      } catch {
        // Ignore
      }
    }
    maybePersistPlan();
    recordTurnEpisodeAsync();
    maybeShowRingDriftNote();
    if (!exploreCmd) maybeShowProactiveTip();
    finishTurnHud(verifiedStats);
    return;
  }

  let activeBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
  let thinkingBlock: ReturnType<typeof ctl.createContentBlock> | undefined;
  let roundStreamingStarted = false;
  const mainBlock = () => (activeBlock ??= ctl.createContentBlock());

  try {
    await source.act(view, resilientTools, {
      signal: loopAbort.signal,
      allowParallelToolExecution: true,
      contextOverflowPolicy: "stopAtLimit",
      guardToolCall: isReadOnlyPlanMode
        ? (_roundIndex, callId, controller) => {
            const req = controller.toolCallRequest;
            const verdict = evaluatePlanToolCallGuard(
              req.name,
              req.arguments as Record<string, unknown> | undefined,
              { workspaceRoot, allowedMcpTools },
            );
            if (verdict.allowed) controller.allow();
            else {
              const reason = verdict.reason ?? "Blocked in read-only /plan mode.";
              try {
                toolStatusMap.get(callId)?.setStatus({ type: "toolCallDenied", denyReason: reason });
              } catch {
                // Ignore
              }
              publishLiveHud(
                {
                  state: "plan_blocked",
                  activeTool: req.name,
                  statusLine: `Blocked ${req.name} in /plan mode`,
                },
                true,
              );
              ctl.createStatus({ status: "error", text: `🔒 ${verdict.reason}` });
              controller.deny(reason);
            }
          }
        : undefined,
      onPromptProcessingProgress: (roundIndex, progress) => {
        if (roundIndex === 0) updatePrefillProgress(progress);
        else {
          setHudText(
            "loading",
            `${phase.phase === "fast_exec" ? "⚡ FAST" : "🧠 DEEP"} · Round ${roundIndex + 1} prefilling ${Math.round(progress * 100)}%...`,
          );
        }
      },
      onPredictionCompleted: (predictionResult) => {
        prefillDone = true;
        const text = (predictionResult.nonReasoningContent || predictionResult.content || "").trim();
        if (text) generatedOutput = text;
        renderFinalReceipt(predictionResult.stats);
        resetHudStatus();
      },
      handleInvalidToolRequest: (error, request) => {
        markPrefillDone();
        if (ctl.abortSignal.aborted) return;
        const firstLine = (error.message || String(error)).split(/\r?\n/)[0].slice(0, 200);
        ctl.createStatus({
          status: "error",
          text: `Invalid tool call${request ? ` (${request.name})` : ""}: ${firstLine}`,
        });
        if (!request) return undefined;
        return `Tool call error: ${firstLine}. Fix arguments and retry.`;
      },
      onRoundStart: (roundIndex) => {
        currentRound = roundIndex + 1;
        genTokInRound = 0;
        genStartMs = Date.now();
        roundStreamingStarted = false;
        if (roundIndex > 0) {
          activeBlock = undefined;
          activeToolResultBlock = undefined;
          thinkingBlock = undefined;
          resetHudStatus();
          setHudText(
            "loading",
            `${phase.phase === "fast_exec" ? "⚡ FAST" : "🧠 DEEP"} · Round ${currentRound} starting...`,
          );
        }
      },
      onPredictionFragment: (fragment) => {
        markPrefillDone();
        if (loopAbort.signal.aborted) return;
        if (consumeRemoteCancel(remoteTurnStartedAtMs)) {
          loopAbort.abort();
          return;
        }
        if (!roundStreamingStarted) {
          roundStreamingStarted = true;
          resetHudStatus();
        }
        genTokInRound += Math.max(1, fragment.tokensCount || 1);
        if (fragment.reasoningType === "none") {
          thinkingBlock = undefined;
          if (!activeBlock) {
            activeToolResultBlock = undefined;
          }
          mainBlock().appendText(fragment.content, { tokensCount: fragment.tokensCount });
          remoteBatcher.pushText(fragment.content);
          updateGenHud(false);
        } else {
          thinkingBlock ??= ctl.createContentBlock({
            includeInContext: false,
            style: { type: "thinking" },
          });
          const cleanThink = cleanStreamReasoningChunk(fragment.content);
          if (cleanThink) {
            thinkingBlock.appendText(cleanThink, { tokensCount: fragment.tokensCount });
            remoteBatcher.pushThinking(cleanThink);
          }
          if (fragment.reasoningType === "reasoning") {
            updateGenHud(true);
            if (watchdog.feed(cleanThink, fragment.tokensCount)) {
              loopAbort.abort();
            }
          }
        }
      },
      onToolCallRequestStart: (_roundIndex, callId) => {
        markPrefillDone();
        resetHudStatus();
        ensureToolStatus(callId, { type: "generatingToolCall" });
      },
      onToolCallRequestNameReceived: (_roundIndex, callId, name) => {
        const pluginIdentifier = toolPluginMap.get(name);
        const ts = ensureToolStatus(callId, {
          type: "generatingToolCall",
          name,
          pluginIdentifier,
        });
        try {
          ts?.setStatus({ type: "generatingToolCall", name, pluginIdentifier });
        } catch {
          // Ignore
        }
      },
      onToolCallRequestArgumentFragmentGenerated: (_roundIndex, callId, content) => {
        try {
          toolStatusMap.get(callId)?.appendArgumentFragment(content);
        } catch {
          // Ignore
        }
      },
      onToolCallRequestFailure: (_roundIndex, callId, error) => {
        try {
          toolStatusMap.get(callId)?.setStatus({
            type: "toolCallGenerationFailed",
            error: error.message || String(error),
          });
        } catch {
          // Ignore
        }
      },
      onToolCallRequestFinalized: (_roundIndex, callId, info) => {
        markPrefillDone();
        resetHudStatus();
        if (loopAbort.signal.aborted) return;
        remoteBatcher.flush();
        const name = info.toolCallRequest.name;
        const argsObj = (info.toolCallRequest.arguments ?? {}) as Record<string, unknown>;
        const pluginIdentifier = toolPluginMap.get(name);
        const ts = ensureToolStatus(callId, {
          type: "generatingToolCall",
          name,
          pluginIdentifier,
          argumentsString: JSON.stringify(argsObj, null, 2),
        });
        const actionTitle = describeToolAction(name, argsObj);
        if (ts) {
          try {
            const preview = summarizeToolArgs(name, argsObj);
            ts.setCustomStatusText(preview ? `${actionTitle} · ${preview}` : actionTitle);
            ts.setStatus({ type: "callingTool" });
          } catch {
            // Ignore
          }
        }
        upsertToolLine(callId, "loading", `${actionTitle} (0s)`);
        const remoteCmd =
          typeof argsObj.command === "string"
            ? argsObj.command.slice(0, 400)
            : summarizeToolArgs(name, argsObj, 200) || undefined;
        emitRemoteEvent({ type: "tool_start", name, label: actionTitle, command: remoteCmd });
        const b = mainBlock();
        recordToolBlock(callId, b, info.toolCallRequest.id);
        b.appendToolRequest({
          callId,
          toolCallRequestId: info.toolCallRequest.id,
          name,
          parameters: argsObj,
          pluginIdentifier,
        });
      },
    });
  } catch (err) {
    if (!watchdog.trip) throw err;
  }

  if (watchdog.trip && !ctl.abortSignal.aborted) {
    markPrefillDone();
    publishLiveHud(
      {
        state: "loop_caught",
        statusLine: `Loop caught (${watchdog.trip.detail}) — recovering`,
      },
      true,
    );
    const recovered = await runThinkingLoopRecovery(source, compactResp.messages, watchdog, ctl, {
      tools: resilientTools,
      isReadOnlyPlanMode,
      workspaceRoot,
      allowedMcpTools,
      recordToolBlock,
    });
    if (recovered) generatedOutput = recovered;
  }

  maybePersistPlan();
  recordTurnEpisodeAsync();
  maybeShowRingDriftNote();
  maybeShowProactiveTip();
  finishTurnHud(verifiedStats);
  } finally {
    try {
      toolSession?.[Symbol.dispose]?.();
    } catch {
      // Ignore cleanup error
    }
  }
  } finally {
    sleepScheduler.onTurnEnd({
      source: sleepSource,
      scopeId: sleepScope,
      workspaceRoot: sleepWs,
      enabled: sleepEnabled,
      idleMinutes: sleepIdleMin,
    });
  }
}
