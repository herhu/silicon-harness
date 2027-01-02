import * as crypto from "node:crypto";
import type { PredictionLoopHandlerController, Tool } from "@lmstudio/sdk";
import { redactSecrets } from "./redact";
import { PERSIST_OPT_OUT_TOOLS, persistLargeToolOutput } from "./toolStorage";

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

function stripUntrustedTags(text: string): string {
  return text
    .replace(/<\/?untrusted_tool_(?:output|result)[^>]*>/gi, "")
    .trim();
}

function firstMeaningfulLine(text: string, maxChars = 72): string {
  const cleaned = stripUntrustedTags(text);
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (/^[=\-_─━*]{3,}$/.test(line)) continue;
    return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
  }
  return "";
}

function shorten(s: string, maxChars = 54): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function baseNameOf(p: unknown): string {
  if (typeof p !== "string" || !p.trim()) return "";
  const trimmed = p.trim().replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      Array.isArray(parsed) &&
      parsed.length === 1 &&
      parsed[0] &&
      typeof parsed[0] === "object" &&
      parsed[0].type === "text" &&
      typeof parsed[0].text === "string"
    ) {
      return parseMaybeJsonObject(parsed[0].text);
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Pure 0ms intent classifier turning opaque tool calls (especially long `sh_exec` pipelines)
 * into scannable, human-readable action headlines.
 */
export function describeToolAction(
  toolName: string,
  params?: Record<string, unknown>,
): string {
  const p = params && typeof params === "object" ? params : {};

  if (toolName === "sh_exec") {
    let cmd = typeof p.command === "string" ? p.command : typeof p.cmd === "string" ? p.cmd : "";
    cmd = cmd.replace(/\s+/g, " ").trim();
    if (!cmd) return "💻 Run shell command";
    // Strip boilerplate leading `cd <dir> &&` and simple env var assignments (`A=./adb;`)
    let clean = cmd;
    while (/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.test(clean)) {
      clean = clean.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, "");
    }
    while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&)\s*/.test(clean)) {
      clean = clean.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&)\s*/, "");
    }
    const isAdb = /\badb\b|\$A\s+(?:shell|logcat|install|push|pull|devices|forward|reverse)\b/i.test(cmd);
    if (isAdb) {
      const monkeyPkg = clean.match(/\bmonkey\s+-p\s+([A-Za-z0-9._]+)/i)?.[1];
      if (monkeyPkg) return `📱 Launch ${monkeyPkg}`;
      const amStart = clean.match(/\bam\s+start\b[^;|]*?(?:-n\s+([A-Za-z0-9._/$]+)|-p\s+([A-Za-z0-9._]+))/i);
      if (amStart) return `📱 Launch ${amStart[1] || amStart[2]}`;
      const runAsPkg = clean.match(/\brun-as\s+([A-Za-z0-9._]+)/i)?.[1];
      if (runAsPkg && /shared_prefs|databases|files|cat\s/i.test(clean)) {
        return `📱 Inspect app data (${runAsPkg})`;
      }
      const pidPkg = clean.match(/\bpidof\s+([A-Za-z0-9._]+)/i)?.[1];
      if (pidPkg) return `📱 Check process (${pidPkg})`;
      if (/\blogcat\b/i.test(clean)) return "📱 Android logcat";
      const adbSub = clean.match(/(?:adb|\$A)\s+(install|push|pull|devices|forward|reverse)\b/i)?.[1];
      if (adbSub) return `📱 ADB ${adbSub.toLowerCase()}`;
      return `📱 ADB · ${shorten(clean, 44)}`;
    }
    if (/^\s*(?:curl|wget)\b/i.test(clean)) {
      const url = clean.match(/https?:\/\/([^\s'"`]+)/i)?.[1];
      return url ? `🌐 HTTP · ${shorten(url, 46)}` : `🌐 HTTP · ${shorten(clean, 46)}`;
    }
    if (/^\s*(?:grep|rg|ripgrep|find|fd)\b/i.test(clean)) {
      return `🔍 Search · ${shorten(clean, 46)}`;
    }
    const gitSub = clean.match(/^\s*git\s+([a-z-]+)/i)?.[1];
    if (gitSub) return `🌿 Git · ${gitSub}`;
    if (/\b(?:npm\s+test|cargo\s+test|pytest|go\s+test|node\s+--test)\b/i.test(clean)) {
      return `🧪 Test · ${shorten(clean, 44)}`;
    }
    if (/\b(?:cargo\s+build|npm\s+run\s+build|swiftc|tsc|xcodebuild)\b/i.test(clean)) {
      return `🔨 Build · ${shorten(clean, 44)}`;
    }
    if (/^\s*python3?\b/i.test(clean)) return `🐍 Python · ${shorten(clean.replace(/^\s*python3?\s+/i, ""), 44)}`;
    if (/^\s*node\b/i.test(clean)) return `⬢ Node · ${shorten(clean.replace(/^\s*node\s+/i, ""), 44)}`;
    return `💻 ${shorten(clean, 54)}`;
  }

  if (toolName === "sh_job") {
    const act = typeof p.action === "string" ? p.action : "status";
    const id = typeof p.job_id === "string" ? p.job_id : "";
    if (act === "kill") return id ? `🛑 Kill ${id}` : "🛑 Kill job";
    if (act === "list") return "⏳ List background jobs";
    return id ? `⏳ Job ${act} (${id})` : `⏳ Job ${act}`;
  }

  if (toolName === "sh_read") {
    const bn = baseNameOf(p.path) || ".";
    if (p.list_dir) return `📂 List ${bn}`;
    const off = typeof p.offset === "number" ? p.offset : undefined;
    const lim = typeof p.limit === "number" ? p.limit : undefined;
    const range = off !== undefined ? `:${off}-${off + (lim ?? 200)}` : "";
    return `📄 Read ${bn}${range}`;
  }

  if (toolName === "sh_grep") {
    const pat = typeof p.pattern === "string" ? shorten(p.pattern, 32) : "";
    const bn = baseNameOf(p.path);
    return bn ? `🔍 Grep "${pat}" in ${bn}` : `🔍 Grep "${pat}"`;
  }

  if (toolName === "sh_edit") {
    const bn = baseNameOf(p.path) || "file";
    return typeof p.write_content === "string" ? `📝 Write ${bn}` : `✏️ Edit ${bn}`;
  }

  if (toolName === "sh_fs") {
    const act = typeof p.action === "string" ? p.action : "fs";
    const bn = baseNameOf(p.source) || "";
    return bn ? `📁 ${act} ${bn}` : `📁 ${act}`;
  }

  if (toolName === "sh_web_search") {
    const q = typeof p.query === "string" ? shorten(p.query, 44) : "";
    return q ? `🌐 Search · "${q}"` : "🌐 Search";
  }

  if (toolName === "sh_web_fetch") {
    const rawUrl = typeof p.url === "string" ? p.url.trim() : "";
    let host = rawUrl;
    try {
      host = new URL(rawUrl).hostname.replace(/^www\./, "");
    } catch {
      host = shorten(rawUrl, 36);
    }
    const focus = typeof p.focus === "string" && p.focus.trim() ? ` (${shorten(p.focus, 20)})` : "";
    return host ? `🌐 Read · ${host}${focus}` : "🌐 Read";
  }

  if (toolName === "sh_tool_search") {
    const q = typeof p.query === "string" ? shorten(p.query, 40) : "";
    return q ? `🔎 Tool Search · "${q}"` : "🔎 Tool Search";
  }

  if (toolName === "sh_tool_call") {
    const target = typeof p.tool_name === "string" ? p.tool_name : "tool";
    const subArgs =
      p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)
        ? (p.arguments as Record<string, unknown>)
        : undefined;
    const subPreview = summarizeToolArgs(target, subArgs, 32);
    return subPreview ? `🔧 ${target} · ${subPreview}` : `🔧 ${target}`;
  }

  const preview = summarizeToolArgs(toolName, p, 38);
  return preview ? `🔧 ${toolName} · ${preview}` : `🔧 ${toolName}`;
}

export interface ToolOutcomeSummary {
  status: "ok" | "running" | "error";
  badge: string;
  preview: string;
}

export function interpretCommandExit(
  command: string,
  exitCode: number,
): { isError: boolean; note?: string } {
  if (exitCode === 0) return { isError: false };
  const seg = command.trim();
  let lastCut = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ";" && !inSingle && !inDouble && seg.slice(i + 1).trim()) {
      lastCut = i + 1;
    } else if (ch === "|" && !inSingle && !inDouble) {
      if (seg[i + 1] === "|") {
        if (seg.slice(i + 2).trim()) lastCut = i + 2;
        i++;
      } else if (seg.slice(i + 1).trim()) {
        lastCut = i + 1;
      }
    } else if (ch === "&" && !inSingle && !inDouble && seg[i + 1] === "&") {
      if (seg.slice(i + 2).trim()) lastCut = i + 2;
      i++;
    }
  }
  const finalSeg = seg.slice(lastCut).trim();
  let baseCmd = "";
  for (const tok of finalSeg.split(/\s+/)) {
    if (tok.includes("=") && !tok.startsWith("=") && !tok.startsWith("-") && !tok.startsWith("[")) {
      continue;
    }
    if (["sudo", "env", "command", "nice", "nohup"].includes(tok)) continue;
    baseCmd = tok.split("/").pop() ?? tok;
    break;
  }
  if (exitCode === 1) {
    if (["grep", "egrep", "fgrep", "rg"].includes(baseCmd)) {
      return { isError: false, note: "no matches" };
    }
    if (["diff", "cmp"].includes(baseCmd)) {
      return { isError: false, note: "files differ" };
    }
    if (baseCmd === "find") {
      return { isError: false, note: "partial results" };
    }
    if (["pidof", "pgrep"].includes(baseCmd)) {
      return { isError: false, note: "not running" };
    }
    if (["test", "[", "[["].includes(baseCmd)) {
      return { isError: false, note: "condition false" };
    }
  }
  return { isError: true };
}

/**
 * Extracts a clean 1-line outcome badge + preview from a tool return value
 * (stripping `<untrusted_tool_output>` wrappers ONLY for UI display).
 */
export function summarizeToolOutcome(
  toolName: string,
  rawValue: unknown,
  params?: Record<string, unknown>,
): ToolOutcomeSummary {
  const obj = parseMaybeJsonObject(rawValue);
  if (obj) {
    if (obj.ok === false || (typeof obj.error === "string" && obj.error.trim().length > 0 && obj.output === undefined)) {
      return {
        status: "error",
        badge: "error",
        preview: firstMeaningfulLine(String(obj.error ?? "failed")),
      };
    }
    const statusStr = typeof obj.status === "string" ? obj.status : "";
    const exitCode =
      typeof obj.exitCode === "number"
        ? obj.exitCode
        : typeof obj.exit_code === "number"
          ? obj.exit_code
          : undefined;
    const jobId =
      typeof obj.jobId === "string"
        ? obj.jobId
        : typeof obj.job_id === "string"
          ? obj.job_id
          : "";
    if (typeof obj.output === "string" || statusStr === "running" || exitCode !== undefined) {
      const preview = firstMeaningfulLine(typeof obj.output === "string" ? obj.output : "");
      if (statusStr === "running") {
        return { status: "running", badge: jobId ? `bg · ${jobId}` : "bg", preview };
      }
      if (exitCode !== undefined && exitCode !== 0) {
        const rustNote = typeof obj.exitNote === "string" && obj.exitNote.trim() ? obj.exitNote.trim() : undefined;
        const rustSemanticErr =
          typeof obj.isSemanticError === "boolean" ? obj.isSemanticError : undefined;
        const cmdStr =
          params && typeof params.command === "string"
            ? params.command
            : params && typeof params.cmd === "string"
              ? params.cmd
              : "";
        const sem =
          rustSemanticErr !== undefined
            ? { isError: rustSemanticErr, note: rustNote }
            : interpretCommandExit(cmdStr, exitCode);
        if (!sem.isError) {
          return {
            status: "ok",
            badge: sem.note ?? `exit ${exitCode}`,
            preview,
          };
        }
        return { status: "error", badge: `exit ${exitCode}`, preview };
      }
      if (exitCode === 0) {
        return { status: "ok", badge: "exit 0", preview };
      }
      return { status: "ok", badge: statusStr || "", preview };
    }
    if (toolName === "sh_grep" && Array.isArray(obj.matches)) {
      const n = obj.matches.length;
      const first = n > 0 ? firstMeaningfulLine(typeof obj.matches[0] === "string" ? obj.matches[0] : JSON.stringify(obj.matches[0])) : "";
      return { status: "ok", badge: `${n} match${n === 1 ? "" : "es"}`, preview: first };
    }
    if (toolName === "sh_read") {
      if (Array.isArray(obj.entries)) {
        const n = obj.entries.length;
        return { status: "ok", badge: `${n} item${n === 1 ? "" : "s"}`, preview: obj.entries.slice(0, 4).join(", ") };
      }
      if (typeof obj.content === "string") {
        const lines = obj.content.split(/\r?\n/).length;
        return { status: "ok", badge: `${lines} lines`, preview: firstMeaningfulLine(obj.content) };
      }
    }
    if (toolName === "sh_tool_search" && Array.isArray(obj.matches)) {
      const names = (obj.matches as Array<{ name?: unknown }>)
        .map((m) => (typeof m?.name === "string" ? m.name : ""))
        .filter(Boolean);
      const total =
        typeof obj.total_deferred === "number" ? obj.total_deferred : names.length;
      return {
        status: "ok",
        badge: `${names.length}/${total} matches`,
        preview: names.length > 0 ? names.slice(0, 5).join(", ") : "no matches",
      };
    }
  }
  const text = typeof rawValue === "string" ? rawValue : serializeResultText(rawValue);
  return { status: "ok", badge: "", preview: firstMeaningfulLine(text) };
}

/**
 * Formats tool results into clean, human-readable text/JSON for LM Studio's blue tool card,
 * unwrapping nested MCP `[{ type: "text", text: "{...}" }]` JSON strings and formatting
 * `sh_exec`/`sh_job` outcomes like a real terminal transcript.
 */
export function formatToolResultForUi(
  res: unknown,
  toolName?: string,
  params?: Record<string, unknown>,
): string {
  if (toolName === "sh_exec" || toolName === "sh_job") {
    const obj = parseMaybeJsonObject(res);
    if (obj) {
      const exitCode =
        typeof obj.exitCode === "number"
          ? obj.exitCode
          : typeof obj.exit_code === "number"
            ? obj.exit_code
            : undefined;
      const statusStr = typeof obj.status === "string" ? obj.status : "";
      const jobId =
        typeof obj.jobId === "string"
          ? obj.jobId
          : typeof obj.job_id === "string"
            ? obj.job_id
            : "";
      if (typeof obj.output === "string" || exitCode !== undefined || statusStr === "running") {
        const parts: string[] = [];
        const cmd =
          params && typeof params.command === "string"
            ? params.command.trim()
            : params && typeof params.cmd === "string"
              ? params.cmd.trim()
              : "";
        if (cmd) parts.push(`$ ${cmd}`);
        const meta: string[] = [];
        if (exitCode !== undefined) meta.push(`exit ${exitCode}`);
        if (statusStr) meta.push(statusStr);
        if (jobId) meta.push(jobId);
        if (meta.length) parts.push(`[${meta.join(" · ")}]`);
        parts.push("────────────────────────────────────────");
        const cleanOut = stripUntrustedTags(typeof obj.output === "string" ? obj.output : "");
        parts.push(cleanOut || "(no output)");
        return parts.join("\n");
      }
    }
  }

  if (toolName === "sh_web_search" || toolName === "sh_web_fetch") {
    const text =
      typeof res === "string"
        ? res
        : serializeResultText(res);
    return stripUntrustedTags(text);
  }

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
  actionTitle?: string;
  outcomeBadge?: string;
  outputPreview?: string;
  uiOutput?: string;
  softError?: boolean;
  backgrounded?: boolean;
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
  /** Scope ID for disk-persisted tool outputs under `~/.silicon-harness/tool-results/<scopeId>/`. */
  scopeId?: string;
  /** When true (default), persists outputs >4 KB losslessly to disk with a 2 KB preview + path. */
  persistLargeOutputs?: boolean;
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
  const allowPersist =
    hooks.persistLargeOutputs !== false && !PERSIST_OPT_OUT_TOOLS.has(toolName);

  if (typeof value === "string") {
    const rep = redactSecrets(value);
    if (rep.count > 0) hooks.onSecretsRedacted?.(toolName, rep.count, rep.kinds);
    if (allowPersist) {
      const p = persistLargeToolOutput(toolName, rep.redactedText, hooks.scopeId);
      if (p.persisted) return p.text;
    }
    return capToolOutputText(rep.redactedText, maxChars);
  }
  try {
    // Preserve structured ExecOutcome fields when only `output` is huge
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).output === "string"
    ) {
      const rec = value as Record<string, unknown>;
      const rawOut = rec.output as string;
      const repOut = redactSecrets(rawOut);
      if (repOut.count > 0) hooks.onSecretsRedacted?.(toolName, repOut.count, repOut.kinds);
      let nextOut = repOut.redactedText;
      if (allowPersist) {
        const existingLogPath =
          typeof rec.logPath === "string"
            ? rec.logPath
            : typeof rec.log_path === "string"
              ? rec.log_path
              : undefined;
        const p = persistLargeToolOutput(toolName, nextOut, hooks.scopeId, undefined, existingLogPath);
        if (p.persisted) nextOut = p.text;
      }
      if (nextOut.length > maxChars) {
        nextOut = capToolOutputText(nextOut, maxChars);
      }
      return repOut.count > 0 || nextOut !== rawOut ? { ...rec, output: nextOut } : value;
    }

    const serialized = JSON.stringify(value);
    const rep = redactSecrets(serialized);
    if (rep.count > 0) {
      hooks.onSecretsRedacted?.(toolName, rep.count, rep.kinds);
    }
    if (allowPersist) {
      const p = persistLargeToolOutput(toolName, rep.redactedText, hooks.scopeId);
      if (p.persisted) return p.text;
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

    const emitUiResult = (ctx: unknown, value: unknown, callParams?: Record<string, unknown>) => {
      if (!hooks.onToolResult) return;
      const callId =
        ctx && typeof ctx === "object" && "callId" in ctx && typeof (ctx as { callId: unknown }).callId === "number"
          ? (ctx as { callId: number }).callId
          : undefined;
      try {
        hooks.onToolResult(callId, formatToolResultForUi(value, toolName, callParams));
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
          const actionTitle = describeToolAction(toolName, overrideParams);
          const label = argPreview ? `'${toolName}' (${argPreview})` : `'${toolName}'`;
          let timerHandle: ReturnType<typeof setInterval> | undefined;
          if (hooks.onToolStatus) {
            hooks.onToolStatus(`⏳ Running ${label} (0s · ${limitLabel})...`, {
              callId,
              toolName,
              phase: "running",
              elapsedMs: 0,
              argPreview: argPreview || undefined,
              actionTitle,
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
                actionTitle,
              });
            }, 3000);
          }
          try {
            const val = await origImpl(overrideParams, ctx);
            return {
              ok: true as const,
              value: val,
              elapsedMs: Date.now() - toolStart,
              actionTitle,
              argPreview,
            };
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
              actionTitle,
              outcomeBadge: isTimeout ? "timeout" : "error",
              outputPreview: shortErr,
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
              elapsedMs,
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
              const retryOutcome = summarizeToolOutcome(
                toolName,
                scrubbedRetry,
                decision.toolArgsOverride ?? params,
              );
              const retryUiOut = formatToolResultForUi(
                scrubbedRetry,
                toolName,
                decision.toolArgsOverride ?? params,
              ).slice(0, 2400);
              hooks.onToolStatus?.(
                `${retried.actionTitle} (${(retried.elapsedMs / 1000).toFixed(1)}s${retryOutcome.badge && retryOutcome.badge !== "exit 0" ? ` · ${retryOutcome.badge}` : ""})${retryOutcome.preview ? ` → ${retryOutcome.preview}` : ""}`,
                {
                  callId,
                  toolName,
                  phase: "done",
                  elapsedMs: retried.elapsedMs,
                  argPreview: retried.argPreview || undefined,
                  actionTitle: retried.actionTitle,
                  outcomeBadge: retryOutcome.badge || undefined,
                  outputPreview: retryOutcome.preview || undefined,
                  uiOutput: retryUiOut || undefined,
                  softError: retryOutcome.status === "error",
                  backgrounded: retryOutcome.status === "running",
                },
              );
              emitUiResult(ctx, scrubbedRetry, decision.toolArgsOverride ?? params);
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
            emitUiResult(ctx, skippedJson, params);
            return skippedJson;
          } catch {
            // Fall back to original output if modal is unavailable
          }
        }

        const scrubbedValue = scrubToolReturnValue(result.value, toolName, hooks);
        const outPreview = serializeResultText(scrubbedValue);
        const outcome = summarizeToolOutcome(toolName, scrubbedValue, params);
        const uiOut = formatToolResultForUi(scrubbedValue, toolName, params).slice(0, 2400);
        const isSoftErr =
          outcome.status === "error" ||
          /"(?:ok|success)"\s*:\s*false\b/i.test(outPreview);
        const secStr = (result.elapsedMs / 1000).toFixed(1);
        const badgeSuffix =
          outcome.badge && outcome.badge !== "exit 0" ? ` · ${outcome.badge}` : "";
        hooks.onToolStatus?.(
          `${result.actionTitle} (${secStr}s${badgeSuffix})${outcome.preview ? ` → ${outcome.preview}` : ""}`,
          {
            callId,
            toolName,
            // Only hard thrown exceptions / MCP timeouts use phase: "error" so normal
            // shell non-zero exit codes (e.g. grep/pidof returning exit 1) stay clean.
            phase: "done",
            elapsedMs: result.elapsedMs,
            argPreview: result.argPreview || undefined,
            actionTitle: result.actionTitle,
            outcomeBadge: outcome.badge || undefined,
            outputPreview: outcome.preview || undefined,
            uiOutput: uiOut || undefined,
            softError: isSoftErr,
            backgrounded: outcome.status === "running",
          },
        );
        hooks.onToolEvent?.({
          tool: toolName,
          status: isSoftErr ? "error" : "ok",
          filePath: paramPath,
          summary: outPreview.replace(/\s+/g, " ").trim().slice(0, 200),
        });
        emitUiResult(ctx, scrubbedValue, params);
        return scrubbedValue;
      },
    } as Tool;
  });
}
