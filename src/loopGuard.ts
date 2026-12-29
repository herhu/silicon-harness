import * as crypto from "node:crypto";
import type { PredictionLoopHandlerController, Tool } from "@lmstudio/sdk";
import { redactSecrets } from "./redact";

export interface LoopTripResult {
  tripped: boolean;
  reason: "phrase_repetition" | "dithering_spiral" | "token_budget" | null;
  detail: string;
  reasoningTokens: number;
}

const DITHER_RE =
  /\b(wait,\s*let me|actually,\s*wait|hold on,\s*let me|let me double[- ]check|let me re-?verify|wait a second|no,\s*wait|hmm,\s*wait)\b/gi;

function normalizeClause(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Real-time streaming `<think>` loop watchdog.
 * Zero-allocation-heavy O(1) sliding window check on every streamed reasoning fragment.
 */
export class ThinkingLoopWatchdog {
  private readonly maxThinkingTokens: number;
  private reasoningTokens = 0;
  private fallbackChars = 0;
  private fallbackAccountedTokens = 0;
  private buffer = "";
  private clauseCounts = new Map<string, number>();
  private ditherHits = 0;
  private trippedResult: LoopTripResult | null = null;
  private lastScannedIdx = 0;

  constructor(maxThinkingTokens: number) {
    this.maxThinkingTokens = Math.max(0, maxThinkingTokens);
  }

  get totalReasoningTokens(): number {
    return this.reasoningTokens;
  }

  get capturedReasoning(): string {
    return this.buffer;
  }

  get trip(): LoopTripResult | null {
    return this.trippedResult;
  }

  /**
   * Feed a streamed reasoning fragment. Returns a tripped result the instant a loop or cap is hit.
   */
  feed(chunk: string, tokensCount: number): LoopTripResult | null {
    if (this.trippedResult) return this.trippedResult;
    if (this.maxThinkingTokens === 0) {
      this.reasoningTokens += Math.max(0, tokensCount);
      return null;
    }

    let tokInc: number;
    if (tokensCount > 0) {
      tokInc = tokensCount;
    } else {
      this.fallbackChars += chunk.length;
      const totalEst = Math.floor(this.fallbackChars / 4);
      tokInc = Math.max(0, totalEst - this.fallbackAccountedTokens);
      this.fallbackAccountedTokens = totalEst;
    }
    this.reasoningTokens += tokInc;
    this.buffer += chunk;

    // 1. Hard thinking token ceiling
    if (this.reasoningTokens >= this.maxThinkingTokens) {
      this.trippedResult = {
        tripped: true,
        reason: "token_budget",
        detail: `reasoning exceeded ${this.maxThinkingTokens.toLocaleString()} tok cap`,
        reasoningTokens: this.reasoningTokens,
      };
      return this.trippedResult;
    }

    // 2. Scan newly completed sentences/lines for repetition or dithering spirals
    const unscanned = this.buffer.slice(this.lastScannedIdx);
    const boundaryIdx = Math.max(
      unscanned.lastIndexOf("\n"),
      unscanned.lastIndexOf(". "),
      unscanned.lastIndexOf("? "),
      unscanned.lastIndexOf("! "),
    );
    if (boundaryIdx >= 20) {
      const ready = unscanned.slice(0, boundaryIdx + 1);
      this.lastScannedIdx += boundaryIdx + 1;

      const ditherMatches = ready.match(DITHER_RE);
      if (ditherMatches) {
        this.ditherHits += ditherMatches.length;
        if (this.ditherHits >= 8 && this.reasoningTokens >= 400) {
          this.trippedResult = {
            tripped: true,
            reason: "dithering_spiral",
            detail: `${this.ditherHits} self-doubt resets in ${this.reasoningTokens.toLocaleString()} reasoning tok`,
            reasoningTokens: this.reasoningTokens,
          };
          return this.trippedResult;
        }
      }

      const clauses = ready.split(/(?<=[.?!\n])\s+/);
      for (const rawClause of clauses) {
        const norm = normalizeClause(rawClause);
        if (norm.length < 28) continue;
        // Bucket by first 96 chars to catch near-identical repeated sentences
        const key = norm.slice(0, 96);
        const count = (this.clauseCounts.get(key) ?? 0) + 1;
        this.clauseCounts.set(key, count);
        if (count >= 3) {
          this.trippedResult = {
            tripped: true,
            reason: "phrase_repetition",
            detail: `repeated phrase ${count}x ("${key.slice(0, 48)}…") at ${this.reasoningTokens.toLocaleString()} tok`,
            reasoningTokens: this.reasoningTokens,
          };
          return this.trippedResult;
        }
      }
    }

    return null;
  }

  /**
   * Extracts both head (initial framing) and tail (latest conclusions) of reasoning
   * so recovery preserves recent breakthroughs without repeating the loop.
   */
  extractUsefulExcerpt(maxChars = 1600): string {
    const trimmed = this.buffer.trim();
    if (trimmed.length <= maxChars) return trimmed;
    const headLen = Math.floor(maxChars * 0.45);
    const tailLen = Math.floor(maxChars * 0.45);
    return `${trimmed.slice(0, headLen)}\n...[truncated middle reasoning]...\n${trimmed.slice(-tailLen)}`;
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

const DEVICE_DISCONNECT_RE =
  /no devices\/emulators found|device offline|device unauthorized|waiting for device|more than one device|device '.*' not found/i;

function serializeResultText(res: unknown): string {
  if (typeof res === "string") return res;
  try {
    return JSON.stringify(res ?? "");
  } catch {
    return String(res ?? "");
  }
}

/**
 * Formats tool results into clean, human-readable text/JSON for LM Studio's blue tool card,
 * unwrapping nested MCP `[{ type: "text", text: "{...}" }]` JSON strings so they aren't
 * buried under escaped quotes.
 */
export function formatToolResultForUi(res: unknown): string {
  const tryPrettyJson = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return null;
    try {
      const parsed = JSON.parse(trimmed);
      // Unwrap MCP content array [{ type: "text", text: "..." }]
      if (
        Array.isArray(parsed) &&
        parsed.length === 1 &&
        parsed[0] &&
        typeof parsed[0] === "object" &&
        parsed[0].type === "text" &&
        typeof parsed[0].text === "string"
      ) {
        const inner = parsed[0].text.trim();
        const innerPretty = tryPrettyJson(inner);
        return innerPretty ?? inner;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.stdout === "string" && Object.keys(rec).length <= 3) {
          const code = rec.exit_code !== undefined ? `exit_code: ${rec.exit_code}\n` : "";
          const err = rec.stderr ? `\nstderr:\n${String(rec.stderr)}` : "";
          return `${code}${rec.stdout}${err}`.trim();
        }
      }
      return JSON.stringify(parsed, null, 2);
    } catch {
      return null;
    }
  };

  if (typeof res === "string") {
    return tryPrettyJson(res) ?? res;
  }
  if (Array.isArray(res)) {
    const pretty = tryPrettyJson(JSON.stringify(res));
    if (pretty) return pretty;
  }
  try {
    const raw = JSON.stringify(res ?? "", null, 2);
    return tryPrettyJson(raw) ?? raw;
  } catch {
    return String(res ?? "");
  }
}

export interface ToolStatusMeta {
  callId?: number;
  toolName: string;
  phase: "running" | "done" | "error";
  elapsedMs: number;
  argPreview?: string;
  error?: string;
}

const TOOL_ARG_PRIORITY_KEYS = [
  "command",
  "cmd",
  "path",
  "file_path",
  "filepath",
  "file",
  "pattern",
  "query",
  "url",
  "target",
  "address",
  "symbol",
  "name",
];

/**
 * Extracts a concise single-line preview of what a tool call is operating on
 * (e.g. shell command, file path, search query, or URL) for live UI status rows.
 */
export function summarizeToolArgs(
  _toolName: string,
  params?: Record<string, unknown>,
  maxChars = 64,
): string {
  if (!params || typeof params !== "object") return "";
  let raw = "";
  for (const key of TOOL_ARG_PRIORITY_KEYS) {
    const val = params[key];
    if (typeof val === "string" && val.trim().length > 0) {
      raw = val;
      break;
    }
  }
  if (!raw) {
    for (const val of Object.values(params)) {
      if (typeof val === "string" && val.trim().length > 0) {
        raw = val;
        break;
      }
    }
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

export interface ResilienceHooks {
  maxIdenticalCalls?: number;
  onToolResult?: (callId: number | undefined, formattedUiText: string) => void;
  onToolStatus?: (text: string, meta?: ToolStatusMeta) => void;
  onSecretsRedacted?: (toolName: string, count: number, kinds: string[]) => void;
  /** Captures compact tool outcome events for episodic memory consolidation (0 ms I/O). */
  onToolEvent?: (event: {
    tool: string;
    status: "ok" | "error";
    filePath?: string;
    summary: string;
  }) => void;
  /** Max characters allowed per single tool return before head+tail KV-safe capping (default 16,384). */
  maxToolOutputChars?: number;
}

export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 16_384;

/**
 * Bounds a huge single tool output (e.g., 100 KB `grep` / `adb logcat` / `r2` dump)
 * with head + tail preservation BEFORE it enters the model's KV cache on the next round.
 */
export function capToolOutputText(text: string, maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.55);
  const tailLen = Math.max(512, maxChars - headLen - 160);
  const omitted = text.length - headLen - tailLen;
  return (
    `${text.slice(0, headLen)}\n\n` +
    `...[inline KV cap omitted ${omitted.toLocaleString()} chars; narrow query or use sh_read with offset/limit]...\n\n` +
    `${text.slice(text.length - tailLen)}`
  );
}

function scrubToolReturnValue(
  value: unknown,
  toolName: string,
  hooks: ResilienceHooks,
): unknown {
  const maxChars = hooks.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
  if (typeof value === "string") {
    const rep = redactSecrets(value);
    if (rep.count > 0) hooks.onSecretsRedacted?.(toolName, rep.count, rep.kinds);
    return capToolOutputText(rep.redactedText, maxChars);
  }
  try {
    const serialized = JSON.stringify(value);
    const rep = redactSecrets(serialized);
    if (rep.count > 0) {
      hooks.onSecretsRedacted?.(toolName, rep.count, rep.kinds);
    }
    if (rep.redactedText.length > maxChars) {
      return capToolOutputText(rep.redactedText, maxChars);
    }
    return rep.count > 0 ? JSON.parse(rep.redactedText) : value;
  } catch {
    return value;
  }
}

/**
 * Wraps every MCP / RemoteTool implementation with THREE resilience layers:
 * 1. Identical Tool-Call Loop Guard: blocks calling the exact same tool+args >= 3 times in one turn.
 * 2. Interactive Device-Reconnect Pause: when `adb` / device tools report a disconnected or
 *    unauthorized phone, pauses mid-turn using LM Studio's native Allow/Deny modal so the user
 *    can plug in the phone and click Allow to retry immediately in the same turn.
 * 3. Crash-Proof MCP Timeout Shield: catches `-32001` 60s timeouts & tool errors so `source.act()`
 *    never crashes the turn or loses prefill work.
 */
export function wrapToolsForResilience(
  tools: Tool[],
  ctl: PredictionLoopHandlerController,
  maxIdenticalCallsOrHooks: number | ResilienceHooks = 3,
): Tool[] {
  const hooks: ResilienceHooks =
    typeof maxIdenticalCallsOrHooks === "number"
      ? { maxIdenticalCalls: maxIdenticalCallsOrHooks }
      : maxIdenticalCallsOrHooks;
  const maxIdenticalCalls = hooks.maxIdenticalCalls ?? 3;
  const callCounts = new Map<string, number>();
  let nextPauseCallId = 90000;

  return tools.map((t) => {
    const anyTool = t as unknown as {
      name?: string;
      implementation?: (
        params: Record<string, unknown>,
        ctx: unknown,
      ) => Promise<unknown> | unknown;
    };
    if (typeof anyTool.implementation !== "function") return t;
    const origImpl = anyTool.implementation.bind(t);
    const toolName = anyTool.name ?? "mcp_tool";

    const emitUiResult = (ctx: unknown, value: unknown) => {
      if (!hooks.onToolResult) return;
      const callId =
        ctx && typeof ctx === "object" && "callId" in ctx && typeof (ctx as { callId: unknown }).callId === "number"
          ? (ctx as { callId: number }).callId
          : undefined;
      try {
        hooks.onToolResult(callId, formatToolResultForUi(value));
      } catch {
        // Ignore UI update errors
      }
    };

    return {
      ...t,
      implementation: async (params: Record<string, unknown>, ctx: unknown) => {
        // Layer 1: Identical tool-call loop detection
        const sigHash = crypto
          .createHash("sha256")
          .update(`${toolName}:${stableJson(params ?? {})}`)
          .digest("hex")
          .slice(0, 16);
        const count = (callCounts.get(sigHash) ?? 0) + 1;
        callCounts.set(sigHash, count);

        if (count >= maxIdenticalCalls) {
          try {
            ctl.createStatus({
              status: "done",
              text: `⚡ Tool-call loop guard blocked repeated '${toolName}' call (#${count})`,
            });
          } catch {
            // Ignore
          }
          const blockedJson = JSON.stringify({
            ok: false,
            error: `Loop guard: blocked attempt #${count} of '${toolName}' after ${count - 1} identical calls in this turn. Do NOT repeat the same call — change parameters or synthesize your findings.`,
          });
          emitUiResult(ctx, blockedJson);
          return blockedJson;
        }

        // Layer 2 & 3: Execute with live timer HUD + MCP timeout shield + interactive device-reconnect pause
        const isNativeTool = toolName.startsWith("sh_");
        const limitLabel = isNativeTool ? "auto-backgrounds at 20s" : "60s MCP limit";
        const callId =
          ctx && typeof ctx === "object" && "callId" in ctx && typeof (ctx as { callId: unknown }).callId === "number"
            ? (ctx as { callId: number }).callId
            : undefined;
        const runOnce = async (overrideParams: Record<string, unknown>) => {
          const toolStart = Date.now();
          const argPreview = summarizeToolArgs(toolName, overrideParams);
          const label = argPreview ? `'${toolName}' (${argPreview})` : `'${toolName}'`;
          let timerHandle: ReturnType<typeof setInterval> | undefined;
          if (hooks.onToolStatus) {
            hooks.onToolStatus(`⏳ Running ${label} (0s · ${limitLabel})...`, {
              callId,
              toolName,
              phase: "running",
              elapsedMs: 0,
              argPreview: argPreview || undefined,
            });
            timerHandle = setInterval(() => {
              if (ctl.abortSignal.aborted) return;
              const elapsedMs = Date.now() - toolStart;
              const sec = Math.round(elapsedMs / 1000);
              hooks.onToolStatus?.(`⏳ Running ${label} (${sec}s · ${limitLabel})...`, {
                callId,
                toolName,
                phase: "running",
                elapsedMs,
                argPreview: argPreview || undefined,
              });
            }, 3000);
          }
          try {
            const val = await origImpl(overrideParams, ctx);
            if (hooks.onToolStatus) {
              const elapsedMs = Date.now() - toolStart;
              const sec = (elapsedMs / 1000).toFixed(1);
              hooks.onToolStatus(`✓ ${label} finished (${sec}s)`, {
                callId,
                toolName,
                phase: "done",
                elapsedMs,
                argPreview: argPreview || undefined,
              });
            }
            return { ok: true as const, value: val };
          } catch (err) {
            if (ctl.abortSignal.aborted) throw err;
            const elapsedMs = Date.now() - toolStart;
            const rawMsg = err instanceof Error ? err.message : String(err);
            const shortErr = rawMsg.split(/\r?\n/)[0].slice(0, 140);
            const isTimeout = /32001|timed?\s*out|ETIMEDOUT/i.test(rawMsg);
            hooks.onToolStatus?.(`⚠️ ${label} failed`, {
              callId,
              toolName,
              phase: "error",
              elapsedMs,
              argPreview: argPreview || undefined,
              error: shortErr,
            });
            try {
              ctl.createStatus({
                status: "error",
                text: isTimeout
                  ? `⏱️ Tool '${toolName}' hit MCP 60s timeout (-32001) — recovering cleanly`
                  : `⚠️ Tool '${toolName}' error: ${shortErr}`,
              });
            } catch {
              // Ignore
            }
            return {
              ok: false as const,
              json: JSON.stringify({
                ok: false,
                error: isTimeout
                  ? `MCP timeout (-32001, 60s limit) in tool '${toolName}'. Narrow your command/scope, add an explicit shell timeout/limit (e.g. head -n 100), or try a faster approach.`
                  : `Tool '${toolName}' failed: ${rawMsg.split(/\r?\n/)[0].slice(0, 300)}`,
              }),
            };
          } finally {
            if (timerHandle) clearInterval(timerHandle);
          }
        };

        const result = await runOnce(params);
        const paramPath =
          typeof params?.path === "string"
            ? params.path
            : typeof params?.source === "string"
              ? params.source
              : undefined;
        if (!result.ok) {
          hooks.onToolEvent?.({
            tool: toolName,
            status: "error",
            filePath: paramPath,
            summary: result.json.slice(0, 200),
          });
          emitUiResult(ctx, result.json);
          return result.json;
        }

        const textOut = serializeResultText(result.value);
        const match = textOut.match(DEVICE_DISCONNECT_RE);
        if (match && !ctl.abortSignal.aborted) {
          try {
            ctl.createStatus({
              status: "loading",
              text: `📱 Device issue detected (${match[0]}) — plug in / unlock phone & click Allow to retry`,
            });
            const decision = await ctl.requestConfirmToolCall({
              callId: nextPauseCallId++,
              pluginIdentifier: "hernanhumana/silicon-harness",
              name: `reconnect_device_and_retry_${toolName}`,
              parameters: {
                action: "Connect your phone / accept USB debugging prompt, then click Allow to retry immediately.",
                detected: match[0],
                original_tool: toolName,
              },
            });
            if (decision.type === "allow") {
              ctl.createStatus({
                status: "loading",
                text: `📱 Retrying '${toolName}' now...`,
              });
              const retried = await runOnce(decision.toolArgsOverride ?? params);
              if (!retried.ok) {
                emitUiResult(ctx, retried.json);
                return retried.json;
              }
              const scrubbedRetry = scrubToolReturnValue(retried.value, toolName, hooks);
              emitUiResult(ctx, scrubbedRetry);
              return scrubbedRetry;
            }
            ctl.createStatus({
              status: "done",
              text: `📱 Skipped device retry (${decision.denyReason || "user declined"})`,
            });
            const skippedJson = JSON.stringify({
              ok: false,
              user_skipped: true,
              detected: match[0],
              message: `Device was disconnected (${match[0]}) and the user chose not to reconnect it right now${decision.denyReason ? `: ${decision.denyReason}` : ""}. Continue with static/offline analysis instead.`,
            });
            emitUiResult(ctx, skippedJson);
            return skippedJson;
          } catch {
            // Fall back to original output if modal is unavailable
          }
        }

        const scrubbedValue = scrubToolReturnValue(result.value, toolName, hooks);
        const outPreview = serializeResultText(scrubbedValue);
        const isSoftErr =
          /"(?:ok|success)"\s*:\s*false\b|"exit_code"\s*:\s*[1-9]\d*\b/i.test(outPreview);
        hooks.onToolEvent?.({
          tool: toolName,
          status: isSoftErr ? "error" : "ok",
          filePath: paramPath,
          summary: outPreview.replace(/\s+/g, " ").trim().slice(0, 200),
        });
        emitUiResult(ctx, scrubbedValue);
        return scrubbedValue;
      },
    } as Tool;
  });
}
