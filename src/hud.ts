import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./rustBridge";
import { getStateRoot } from "./scope";

export type HudActivityState =
  | "idle"
  | "prefilling"
  | "thinking"
  | "generating"
  | "tool"
  | "loop_caught"
  | "plan_blocked"
  | "sleeping";

export type HudMode =
  | "FAST"
  | "DEEP"
  | "EXPLORE"
  | "EXPLORE_DEEP"
  | "FUSE"
  | "PLAN"
  | "SLEEP";

export interface LiveHudState {
  version: 1;
  updatedAtMs: number;
  state: HudActivityState;
  mode: HudMode;
  modelId: string;
  workspaceName: string;
  scopeId: string;
  sessionStartedAtMs: number;
  promptCount: number;
  contextTokens: number;
  contextLength: number;
  contextPct: number;
  kvKeepPct?: number;
  ttftSec?: number;
  tokensPerSec?: number;
  prefillProgress?: number;
  activeTool?: string;
  planStatus: "draft" | "approved" | "none";
  memoriesConsolidated: number;
  memoriesPending: number;
  engine: "rust" | "ts-fallback";
  statusLine: string;
  projectRoot?: string;
  projectSandboxed?: boolean;
  hasAgentsMd?: boolean;
  projectSkillsCount?: number;
}

const HUD_THROTTLE_MS = 200;
const sessionStartByScope = new Map<string, number>();

let lastWriteMs = 0;
let currentState: LiveHudState = {
  version: 1,
  updatedAtMs: Date.now(),
  state: "idle",
  mode: "FAST",
  modelId: "",
  workspaceName: "silicon-harness",
  scopeId: "default",
  sessionStartedAtMs: Date.now(),
  promptCount: 0,
  contextTokens: 0,
  contextLength: 32768,
  contextPct: 0,
  planStatus: "none",
  memoriesConsolidated: 0,
  memoriesPending: 0,
  engine: "ts-fallback",
  statusLine: "Ready",
};

export function getLiveHudPath(): string {
  return path.join(getStateRoot(), "live-hud.json");
}

export function getHudSessionsPath(): string {
  return path.join(getStateRoot(), "hud-sessions.json");
}

const MAX_CACHED_SESSIONS = 32;

function persistSessionSnapshot(state: LiveHudState): void {
  const key = state.scopeId || state.workspaceName;
  if (!key) return;
  const sessionsPath = getHudSessionsPath();
  let map: Record<string, LiveHudState> = {};
  try {
    if (fs.existsSync(sessionsPath)) {
      const parsed = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as Record<string, LiveHudState>;
      if (parsed && typeof parsed === "object") map = parsed;
    }
  } catch {
    map = {};
  }
  map[key] = state;
  const entries = Object.entries(map).sort((a, b) => (b[1].updatedAtMs ?? 0) - (a[1].updatedAtMs ?? 0));
  const trimmed: Record<string, LiveHudState> = {};
  for (const [k, v] of entries.slice(0, MAX_CACHED_SESSIONS)) {
    trimmed[k] = v;
  }
  writeFileAtomic(sessionsPath, JSON.stringify(trimmed));
}

export interface LiveSlotTelemetry {
  kvKeepPct?: number;
  tokPerSec?: number;
  promptEvalTokens?: number;
  promptEvalMs?: number;
}

/**
 * Computes the honest effective KV cache hit rate for the current prompt.
 * Prefers `llama.cpp`'s actual `prompt eval time` token count (`1 - eval/prompt`)
 * over `f_keep` (which only measures how much of the *previous* slot survived).
 */
export function computeEffectiveKvPct(
  promptTokens: number | undefined,
  tel: LiveSlotTelemetry,
): number | undefined {
  if (
    promptTokens !== undefined &&
    promptTokens > 0 &&
    tel.promptEvalTokens !== undefined &&
    tel.promptEvalTokens > 0
  ) {
    return Math.max(0, Math.min(100, Math.round((1 - tel.promptEvalTokens / promptTokens) * 100)));
  }
  return tel.kvKeepPct;
}

const SESSION_PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function getSessionStartMs(scopeId: string): number {
  const key = scopeId || "default";
  let started = sessionStartByScope.get(key);
  if (!started) {
    try {
      const sessionsPath = getHudSessionsPath();
      if (fs.existsSync(sessionsPath)) {
        const parsed = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as Record<
          string,
          Partial<LiveHudState>
        >;
        const existing = parsed?.[key];
        const ageMs =
          existing && typeof existing.updatedAtMs === "number"
            ? Date.now() - existing.updatedAtMs
            : Infinity;
        if (
          existing &&
          typeof existing.sessionStartedAtMs === "number" &&
          Number.isFinite(existing.sessionStartedAtMs) &&
          existing.sessionStartedAtMs > 0 &&
          ageMs >= 0 &&
          ageMs <= SESSION_PERSIST_MAX_AGE_MS
        ) {
          started = existing.sessionStartedAtMs;
        }
      }
    } catch {
      // Ignore unreadable session snapshot
    }
    if (!started) {
      started = Date.now();
    }
    sessionStartByScope.set(key, started);
  }
  return started;
}

export function resetSessionStartsForTest(): void {
  sessionStartByScope.clear();
}

export function resetHudThrottleForTest(): void {
  lastWriteMs = 0;
}

/**
 * Merges a partial telemetry patch into the in-memory live HUD state and writes
 * `~/.silicon-harness/live-hud.json` atomically (`rename`), throttled to 200 ms
 * unless `force` is true. Never throws — HUD I/O can never break inference.
 */
export function publishLiveHud(
  patch: Partial<LiveHudState>,
  force = false,
): LiveHudState {
  const now = Date.now();
  const switchingScope =
    patch.scopeId !== undefined &&
    patch.scopeId !== currentState.scopeId;
  const resetForScopeSwitch: Partial<LiveHudState> = switchingScope
    ? {
        contextTokens: 0,
        contextPct: 0,
        kvKeepPct: undefined,
        ttftSec: undefined,
        tokensPerSec: undefined,
        prefillProgress: undefined,
      }
    : {};
  currentState = {
    ...currentState,
    ...resetForScopeSwitch,
    ...patch,
    version: 1,
    updatedAtMs: now,
  };

  if (force || now - lastWriteMs >= HUD_THROTTLE_MS) {
    lastWriteMs = now;
    try {
      writeFileAtomic(getLiveHudPath(), JSON.stringify(currentState));
      if (force && currentState.state === "idle" && currentState.contextTokens > 0) {
        persistSessionSnapshot(currentState);
      }
    } catch {
      // Never allow HUD telemetry writes to disturb inference
    }
  }
  return currentState;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatSessionElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${totalSec}s`;
}

export function renderHudProgressBar(ratio: number, width = 14): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

function formatModeBadge(mode: HudMode): string {
  switch (mode) {
    case "FAST":
      return "⚡ FAST";
    case "DEEP":
      return "🧠 DEEP";
    case "EXPLORE":
      return "🌌 EXPLORE";
    case "EXPLORE_DEEP":
      return "🌌 EXPLORE --deep";
    case "FUSE":
      return "🧬 FUSE";
    case "PLAN":
      return "🔒 PLAN";
    case "SLEEP":
      return "💤 SLEEP";
  }
}

/**
 * Formats a crisp 2-line Codex-style footer banner for Option 1 inside LM Studio.
 * Designed for `includeInContext: false` (0 context tokens, 100% KV-prefix safe).
 */
export function formatBottomHudCard(s: LiveHudState): string {
  const elapsed = formatSessionElapsed(Date.now() - s.sessionStartedAtMs);
  const promptsLabel = `${s.promptCount} prompt${s.promptCount === 1 ? "" : "s"}`;
  const memLabel = `🧠 ${s.memoriesConsolidated} mem (${s.memoriesPending} pend)`;
  const line1 = `📁 ${s.workspaceName || s.scopeId} · session ${elapsed} · ${promptsLabel} · ${memLabel}`;

  const ratio = s.contextLength > 0 ? s.contextTokens / s.contextLength : 0;
  const bar = renderHudProgressBar(ratio, 14);
  const tokPair = `(${formatCompactTokens(s.contextTokens)} / ${formatCompactTokens(s.contextLength)})`;
  const parts = [`Context ${bar} ${Math.round(s.contextPct)}% ${tokPair}`];
  if (s.kvKeepPct !== undefined) parts.push(`KV ~${Math.round(s.kvKeepPct)}%`);
  if (s.ttftSec !== undefined) {
    parts.push(`TTFT ${s.ttftSec < 10 ? s.ttftSec.toFixed(1) : Math.round(s.ttftSec)}s`);
  }
  if (s.tokensPerSec !== undefined && s.tokensPerSec > 0) {
    parts.push(`${s.tokensPerSec.toFixed(1)} tok/s`);
  }
  parts.push(formatModeBadge(s.mode));

  return `${line1}\n${parts.join(" · ")}`;
}
