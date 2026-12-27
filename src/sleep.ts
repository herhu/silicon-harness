import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Chat } from "@lmstudio/sdk";
import type { WireMessage } from "./fallback";
import { publishLiveHud } from "./hud";
import { redactSecrets } from "./redact";
import { callRustDaemon, writeFileAtomic } from "./rustBridge";
import { getStateRoot, sanitizeScopeId } from "./scope";

export interface ToolEpisodeEvent {
  tool: string;
  status: "ok" | "error";
  filePath?: string;
  summary: string;
}

export interface PendingEpisode {
  id: number;
  scopeId: string;
  workspaceRoot?: string | null;
  userText: string;
  assistantText: string;
  toolEvents: ToolEpisodeEvent[];
  createdAt: number;
}

export interface ExtractedMemoryInput {
  kind: "fact" | "decision" | "dead_end";
  content: string;
  filePath?: string;
}

export interface MemoryItem {
  id: number;
  scopeId: string;
  workspaceRoot?: string | null;
  kind: "fact" | "decision" | "dead_end";
  content: string;
  filePath?: string | null;
  fileMtimeMs?: number | null;
  salience: number;
  recallCount: number;
  createdAt: number;
  lastRecalledAt?: number | null;
}

export interface RecordEpisodeResult {
  recorded: boolean;
  episodeId: number | null;
  pendingCount: number;
}

export interface PendingEpisodesResult {
  scopeId: string;
  workspaceRoot?: string | null;
  pendingTotal: number;
  episodes: PendingEpisode[];
}

export interface CommitSleepResult {
  consolidatedEpisodes: number;
  insertedMemories: number;
  reinforcedMemories: number;
  decayedMemories: number;
  tombstonedMemories: number;
  totalActiveMemories: number;
}

export interface RecallResult {
  memories: MemoryItem[];
  staleEvicted: number;
  totalChars: number;
}

export interface MemoryListResult {
  scopeId: string;
  workspaceRoot?: string | null;
  pendingEpisodes: number;
  lastSleepAt?: number | null;
  memories: MemoryItem[];
}

export interface SleepPredictionHandle {
  result(): Promise<{ content?: string; nonReasoningContent?: string }>;
  cancel(): Promise<void> | void;
}

export interface SleepModelLike {
  respond(chat: Chat, opts?: Record<string, unknown>): SleepPredictionHandle;
}

export interface SleepRunOutcome {
  ok: boolean;
  skippedReason?: string;
  preempted?: boolean;
  consolidatedEpisodes: number;
  insertedMemories: number;
  reinforcedMemories: number;
  deadEnds: number;
  totalActiveMemories: number;
  latencyMs: number;
  engine: "rust" | "ts-fallback";
}

export const PINNED_CONSOLIDATED_MEMORY_HEADER = "[CONSOLIDATED PROJECT MEMORY — AUTO-DISTILLED]";
const MAX_RECALL_ITEMS = 8;
const MAX_RECALL_CHARS = 1_600;
const MAX_FROZEN_SESSIONS = 64;
const MTIME_DRIFT_TOLERANCE_MS = 1_000;
const DECAY_AGE_SECS = 30 * 24 * 60 * 60;

// === Pure-TS fallback store (when Rust protocol >= 5 daemon is unavailable) ===

interface FallbackEpisodeRow extends PendingEpisode {
  turnHash: string;
  consolidated: boolean;
}

interface FallbackMemoryRow extends MemoryItem {
  contentHash: string;
  tombstoned: boolean;
}

interface FallbackStoreData {
  nextEpisodeId: number;
  nextMemoryId: number;
  episodes: FallbackEpisodeRow[];
  memories: FallbackMemoryRow[];
  lastSleepByScope: Record<string, number>;
}

function getFallbackStorePath(): string {
  return path.join(getStateRoot(), "hippocampus-fallback.json");
}

function loadFallbackStore(): FallbackStoreData {
  const file = getFallbackStorePath();
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<FallbackStoreData>;
      return {
        nextEpisodeId: parsed.nextEpisodeId ?? 1,
        nextMemoryId: parsed.nextMemoryId ?? 1,
        episodes: Array.isArray(parsed.episodes) ? parsed.episodes : [],
        memories: Array.isArray(parsed.memories) ? parsed.memories : [],
        lastSleepByScope: parsed.lastSleepByScope ?? {},
      };
    }
  } catch {
    // Re-initialize on corrupt JSON
  }
  return {
    nextEpisodeId: 1,
    nextMemoryId: 1,
    episodes: [],
    memories: [],
    lastSleepByScope: {},
  };
}

function saveFallbackStore(data: FallbackStoreData): void {
  // Keep file compact: retain last 200 episodes max
  if (data.episodes.length > 200) {
    data.episodes = data.episodes.slice(-200);
  }
  writeFileAtomic(getFallbackStorePath(), JSON.stringify(data, null, 2));
}

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function normWs(ws?: string | null): string | undefined {
  const trimmed = ws?.trim();
  return trimmed ? trimmed.replace(/[/\\]+$/, "") : undefined;
}

function getFileMtimeMs(filePath: string): number | null {
  try {
    const st = fs.statSync(filePath);
    return Math.round(st.mtimeMs);
  } catch {
    return null;
  }
}

function resolveOptionalFile(
  rawPath: string | undefined,
  workspaceRoot?: string,
): { filePath: string; fileMtimeMs: number | null } | undefined {
  if (!rawPath) return undefined;
  const cleaned = rawPath.trim().replace(/^[`"'()]+|[`"'()]+$/g, "");
  if (!cleaned || /^none$/i.test(cleaned) || cleaned === "-") return undefined;
  const resolved = path.isAbsolute(cleaned)
    ? cleaned
    : workspaceRoot
      ? path.join(workspaceRoot, cleaned)
      : cleaned;
  return { filePath: resolved, fileMtimeMs: getFileMtimeMs(resolved) };
}

function normalizeKind(raw: string): "fact" | "decision" | "dead_end" {
  const k = raw.trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (k === "dead_end" || k === "deadend" || k === "failed_attempt" || k === "failure") {
    return "dead_end";
  }
  if (k === "decision" || k === "rule" || k === "constraint" || k === "preference") {
    return "decision";
  }
  return "fact";
}

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9_-]{2,}/g)) {
    out.add(m[0]);
  }
  return out;
}

// === Public Dual-Backend Hippocampus API (Rust Tokio Daemon v5 -> TS Fallback) ===

export async function recordEpisode(params: {
  scopeId?: string;
  workspaceRoot?: string;
  userText: string;
  assistantText: string;
  toolEvents?: ToolEpisodeEvent[];
}): Promise<RecordEpisodeResult> {
  const sid = sanitizeScopeId(params.scopeId);
  const ws = normWs(params.workspaceRoot);
  const toolEvents = (params.toolEvents ?? []).slice(0, 12);

  const rust = await callRustDaemon<RecordEpisodeResult>({
    op: "memory_record_episode",
    scope_id: sid,
    workspace_root: ws,
    user_text: params.userText,
    assistant_text: params.assistantText,
    tool_events: toolEvents.map((e) => ({
      tool: e.tool,
      status: e.status,
      filePath: e.filePath,
      summary: e.summary,
    })),
  });
  if (rust) return rust;

  // TS Fallback
  const store = loadFallbackStore();
  const cleanUser = redactSecrets(params.userText).redactedText.trim().slice(0, 1_200);
  const cleanAsst = redactSecrets(params.assistantText).redactedText.trim().slice(0, 1_600);
  const cleanEvents: ToolEpisodeEvent[] = toolEvents.map((e) => ({
    tool: e.tool.slice(0, 64),
    status: e.status === "error" ? "error" : "ok",
    filePath: e.filePath?.slice(0, 260),
    summary: redactSecrets(e.summary).redactedText.trim().slice(0, 220),
  }));
  if (!cleanUser && !cleanAsst && cleanEvents.length === 0) {
    const pendingCount = store.episodes.filter((e) => e.scopeId === sid && !e.consolidated).length;
    return { recorded: false, episodeId: null, pendingCount };
  }

  const turnHash = sha256(`${sid}|${cleanUser}|${cleanAsst.slice(0, 512)}|${JSON.stringify(cleanEvents)}`);
  if (store.episodes.some((e) => e.turnHash === turnHash)) {
    const pendingCount = store.episodes.filter((e) => e.scopeId === sid && !e.consolidated).length;
    return { recorded: false, episodeId: null, pendingCount };
  }

  const id = store.nextEpisodeId++;
  store.episodes.push({
    id,
    scopeId: sid,
    workspaceRoot: ws ?? null,
    turnHash,
    userText: cleanUser,
    assistantText: cleanAsst,
    toolEvents: cleanEvents,
    createdAt: Math.floor(Date.now() / 1000),
    consolidated: false,
  });
  saveFallbackStore(store);
  const pendingCount = store.episodes.filter((e) => e.scopeId === sid && !e.consolidated).length;
  return { recorded: true, episodeId: id, pendingCount };
}

export async function getPendingEpisodes(
  scopeId?: string,
  limit = 12,
  maxChars = 10_000,
): Promise<PendingEpisodesResult & { engine: "rust" | "ts-fallback" }> {
  const sid = sanitizeScopeId(scopeId);
  const rust = await callRustDaemon<PendingEpisodesResult>({
    op: "memory_pending",
    scope_id: sid,
    limit,
    max_chars: maxChars,
  });
  if (rust) return { ...rust, engine: "rust" };

  const store = loadFallbackStore();
  const pendingAll = store.episodes.filter((e) => e.scopeId === sid && !e.consolidated);
  const selected: PendingEpisode[] = [];
  let usedChars = 0;
  let ws: string | null = null;
  for (const ep of pendingAll.slice(0, limit)) {
    if (!ws && ep.workspaceRoot) ws = ep.workspaceRoot;
    const epChars = ep.userText.length + ep.assistantText.length + 128;
    if (selected.length > 0 && usedChars + epChars > maxChars) break;
    usedChars += epChars;
    selected.push(ep);
  }
  return {
    scopeId: sid,
    workspaceRoot: ws,
    pendingTotal: pendingAll.length,
    episodes: selected,
    engine: "ts-fallback",
  };
}

export async function commitSleep(params: {
  scopeId?: string;
  workspaceRoot?: string;
  episodeIds: number[];
  items: ExtractedMemoryInput[];
}): Promise<CommitSleepResult & { engine: "rust" | "ts-fallback" }> {
  const sid = sanitizeScopeId(params.scopeId);
  const ws = normWs(params.workspaceRoot);

  const rust = await callRustDaemon<CommitSleepResult>({
    op: "memory_commit_sleep",
    scope_id: sid,
    workspace_root: ws,
    episode_ids: params.episodeIds,
    items: params.items.map((it) => ({
      kind: it.kind,
      content: it.content,
      filePath: it.filePath,
    })),
  });
  if (rust) return { ...rust, engine: "rust" };

  // TS Fallback
  const store = loadFallbackStore();
  const nowTs = Math.floor(Date.now() / 1000);
  let insertedMemories = 0;
  let reinforcedMemories = 0;

  for (const item of params.items.slice(0, 16)) {
    const kind = normalizeKind(item.kind);
    const clean = redactSecrets(item.content).redactedText.replace(/\s+/g, " ").trim().slice(0, 260);
    if (clean.length < 8) continue;
    const contentHash = sha256(`${kind}|${clean.toLowerCase()}`);
    const resolved = resolveOptionalFile(item.filePath, ws);

    const existing = store.memories.find((m) => m.scopeId === sid && m.contentHash === contentHash);
    if (existing) {
      existing.salience = Math.min(3.0, existing.salience + 0.2);
      existing.tombstoned = false;
      existing.lastRecalledAt = nowTs;
      if (ws) existing.workspaceRoot = ws;
      if (resolved) {
        existing.filePath = resolved.filePath;
        existing.fileMtimeMs = resolved.fileMtimeMs;
      }
      reinforcedMemories++;
    } else {
      const initSal = kind === "dead_end" ? 1.25 : kind === "decision" ? 1.1 : 1.0;
      store.memories.push({
        id: store.nextMemoryId++,
        scopeId: sid,
        workspaceRoot: ws ?? null,
        kind,
        content: clean,
        contentHash,
        filePath: resolved?.filePath ?? null,
        fileMtimeMs: resolved?.fileMtimeMs ?? null,
        salience: initSal,
        recallCount: 0,
        createdAt: nowTs,
        lastRecalledAt: null,
        tombstoned: false,
      });
      insertedMemories++;
    }
  }

  const epSet = new Set(params.episodeIds);
  let consolidatedEpisodes = 0;
  for (const ep of store.episodes) {
    if (ep.scopeId === sid && !ep.consolidated && epSet.has(ep.id)) {
      ep.consolidated = true;
      consolidatedEpisodes++;
    }
  }

  const decayCutoff = nowTs - DECAY_AGE_SECS;
  let decayedMemories = 0;
  let tombstonedMemories = 0;
  for (const m of store.memories) {
    if (m.scopeId === sid && !m.tombstoned && (m.lastRecalledAt ?? m.createdAt) < decayCutoff) {
      m.salience *= 0.85;
      decayedMemories++;
      if (m.salience < 0.2) {
        m.tombstoned = true;
        tombstonedMemories++;
      }
    }
  }
  store.lastSleepByScope[sid] = nowTs;
  saveFallbackStore(store);

  const totalActiveMemories = store.memories.filter((m) => m.scopeId === sid && !m.tombstoned).length;
  return {
    consolidatedEpisodes,
    insertedMemories,
    reinforcedMemories,
    decayedMemories,
    tombstonedMemories,
    totalActiveMemories,
    engine: "ts-fallback",
  };
}

export async function recallMemories(params: {
  scopeId?: string;
  workspaceRoot?: string;
  query: string;
  limit?: number;
  maxChars?: number;
}): Promise<RecallResult> {
  const sid = sanitizeScopeId(params.scopeId);
  const ws = normWs(params.workspaceRoot);
  const limit = params.limit ?? MAX_RECALL_ITEMS;
  const maxChars = params.maxChars ?? MAX_RECALL_CHARS;

  const rust = await callRustDaemon<RecallResult>({
    op: "memory_recall",
    scope_id: sid,
    workspace_root: ws,
    query: params.query,
    limit,
    max_chars: maxChars,
  });
  if (rust) return rust;

  // TS Fallback with lexical overlap + salience + M4 file mtime invalidation
  const store = loadFallbackStore();
  const queryToks = tokenize(params.query);
  const matching = store.memories.filter(
    (m) => !m.tombstoned && (m.scopeId === sid || (ws !== undefined && m.workspaceRoot === ws)),
  );

  const scored = matching
    .map((m) => {
      const mToks = tokenize(`${m.content} ${m.filePath ?? ""}`);
      let overlap = 0;
      for (const t of queryToks) {
        if (mToks.has(t)) overlap++;
      }
      return { item: m, score: overlap * 2.0 + m.salience };
    })
    .sort((a, b) => b.score - a.score || b.item.id - a.item.id);

  let staleEvicted = 0;
  let totalChars = 0;
  const selected: MemoryItem[] = [];
  let mutated = false;

  for (const { item } of scored) {
    if (item.filePath && typeof item.fileMtimeMs === "number") {
      const curr = getFileMtimeMs(item.filePath);
      if (curr === null || Math.abs(curr - item.fileMtimeMs) > MTIME_DRIFT_TOLERANCE_MS) {
        item.tombstoned = true;
        staleEvicted++;
        mutated = true;
        continue;
      }
    }
    const lineLen = item.content.length + item.kind.length + 24;
    if (selected.length > 0 && totalChars + lineLen > maxChars) break;
    totalChars += lineLen;
    item.recallCount += 1;
    item.lastRecalledAt = Math.floor(Date.now() / 1000);
    mutated = true;
    selected.push({ ...item });
    if (selected.length >= limit) break;
  }

  if (mutated) saveFallbackStore(store);
  return { memories: selected, staleEvicted, totalChars };
}

export async function listMemories(
  scopeId?: string,
  workspaceRoot?: string,
  limit = 30,
): Promise<MemoryListResult> {
  const sid = sanitizeScopeId(scopeId);
  const ws = normWs(workspaceRoot);
  const rust = await callRustDaemon<MemoryListResult>({
    op: "memory_list",
    scope_id: sid,
    workspace_root: ws,
    limit,
  });
  if (rust) return rust;

  const store = loadFallbackStore();
  const pendingEpisodes = store.episodes.filter((e) => e.scopeId === sid && !e.consolidated).length;
  const memories = store.memories
    .filter((m) => !m.tombstoned && (m.scopeId === sid || (ws !== undefined && m.workspaceRoot === ws)))
    .sort((a, b) => b.salience - a.salience || b.id - a.id)
    .slice(0, limit);
  return {
    scopeId: sid,
    workspaceRoot: ws ?? null,
    pendingEpisodes,
    lastSleepAt: store.lastSleepByScope[sid] ?? null,
    memories,
  };
}

export async function forgetMemory(id: number): Promise<boolean> {
  const rust = await callRustDaemon<{ removed: boolean }>({
    op: "memory_forget",
    memory_id: id,
  });
  if (rust) {
    invalidateAllFrozenRecall();
    return Boolean(rust.removed);
  }
  const store = loadFallbackStore();
  const hit = store.memories.find((m) => m.id === id && !m.tombstoned);
  if (!hit) return false;
  hit.tombstoned = true;
  saveFallbackStore(store);
  invalidateAllFrozenRecall();
  return true;
}

export async function clearMemories(
  scopeId?: string,
): Promise<{ memoriesCleared: number; episodesCleared: number }> {
  const sid = sanitizeScopeId(scopeId);
  const rust = await callRustDaemon<{ memoriesCleared: number; episodesCleared: number }>({
    op: "memory_clear",
    scope_id: sid,
  });
  invalidateFrozenRecall(sid);
  if (rust) return rust;

  const store = loadFallbackStore();
  let memoriesCleared = 0;
  let episodesCleared = 0;
  for (const m of store.memories) {
    if (m.scopeId === sid && !m.tombstoned) {
      m.tombstoned = true;
      memoriesCleared++;
    }
  }
  for (const e of store.episodes) {
    if (e.scopeId === sid && !e.consolidated) {
      e.consolidated = true;
      episodesCleared++;
    }
  }
  saveFallbackStore(store);
  return { memoriesCleared, episodesCleared };
}

// === Session-Pinned Frozen Recall (100% Bit-Identical KV Prefix Across Turns 1..N) ===

interface FrozenRecallEntry {
  scopeId: string;
  block: string;
  count: number;
  staleEvicted: number;
}

const frozenRecallCache = new Map<string, FrozenRecallEntry>();

export function invalidateFrozenRecall(scopeId?: string): void {
  const sid = sanitizeScopeId(scopeId);
  for (const [key, entry] of frozenRecallCache.entries()) {
    if (entry.scopeId === sid) frozenRecallCache.delete(key);
  }
}

export function invalidateAllFrozenRecall(): void {
  frozenRecallCache.clear();
}

export function formatConsolidatedMemoryBlock(memories: MemoryItem[]): string {
  if (memories.length === 0) return "";
  const lines = memories.map((m) => {
    const tag =
      m.kind === "dead_end" ? "[DEAD-END]" : m.kind === "decision" ? "[DECISION]" : "[FACT]";
    const fileSuffix = m.filePath ? ` (${path.basename(m.filePath)})` : "";
    return `- ${tag} ${m.content}${fileSuffix}`;
  });
  return `${PINNED_CONSOLIDATED_MEMORY_HEADER}\n${lines.join("\n")}`;
}

/**
 * Injects recalled memories into the system prefix ONCE per session and freezes the exact
 * formatted string in memory so Turns 2..N stay 100% KV-cache prefix identical!
 */
export async function injectConsolidatedMemory(
  messages: WireMessage[],
  scopeId?: string,
  workspaceRoot?: string,
): Promise<{ messages: WireMessage[]; count: number; staleEvicted: number; cacheHit: boolean }> {
  const sid = sanitizeScopeId(scopeId);
  const firstUser = messages.find((m) => m.role === "user")?.content ?? "";
  const sessionKey = `${sid}:${sha256(firstUser.trim().slice(0, 512)).slice(0, 12)}`;

  let entry = frozenRecallCache.get(sessionKey);
  let cacheHit = true;

  if (!entry) {
    cacheHit = false;
    const recalled = await recallMemories({
      scopeId: sid,
      workspaceRoot,
      query: firstUser,
      limit: MAX_RECALL_ITEMS,
      maxChars: MAX_RECALL_CHARS,
    });
    entry = {
      scopeId: sid,
      block: formatConsolidatedMemoryBlock(recalled.memories),
      count: recalled.memories.length,
      staleEvicted: recalled.staleEvicted,
    };
    if (frozenRecallCache.size >= MAX_FROZEN_SESSIONS) {
      const oldestKey = frozenRecallCache.keys().next().value;
      if (oldestKey) frozenRecallCache.delete(oldestKey);
    }
    frozenRecallCache.set(sessionKey, entry);
  }

  if (!entry.block) {
    return { messages, count: 0, staleEvicted: entry.staleEvicted, cacheHit };
  }

  const out = messages.map((m) => ({ ...m }));
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    if (!out[sysIdx].content.includes(PINNED_CONSOLIDATED_MEMORY_HEADER)) {
      out[sysIdx].content = `${out[sysIdx].content}\n\n${entry.block}`;
    }
  } else {
    out.unshift({ role: "system", content: entry.block });
  }
  return { messages: out, count: entry.count, staleEvicted: entry.staleEvicted, cacheHit };
}

// === Sleep Distillation Prompt & Strict Parser ===

export function buildConsolidationPrompt(episodes: PendingEpisode[]): string {
  const formatted = episodes
    .map((ep, idx) => {
      const tools =
        ep.toolEvents.length > 0
          ? `\nTools:\n${ep.toolEvents
              .map(
                (t) =>
                  `  - ${t.tool} [${t.status.toUpperCase()}]${t.filePath ? ` (${t.filePath})` : ""}: ${t.summary}`,
              )
              .join("\n")}`
          : "";
      return (
        `### Episode #${idx + 1}\n` +
        `User: ${ep.userText}\n` +
        `Assistant: ${ep.assistantText}${tools}`
      );
    })
    .join("\n\n");

  return (
    `[SILICON SLEEP CONSOLIDATION — DO NOT CALL TOOLS]\n` +
    `Distill the raw session episodes below into high-signal, durable long-term memories so future sessions start smarter in ~300 tokens.\n` +
    `Extract ONLY concrete, reusable items (MAX 8 lines total; skip pleasantries, generic advice, and temporary noise):\n` +
    `- [DEAD_END] <specific approach/command that FAILED and why — highest priority!> | file: <exact path or none>\n` +
    `- [DECISION] <explicit user constraint, convention, or architectural choice> | file: <exact path or none>\n` +
    `- [FACT] <verified technical fact about files, ports, commands, or environment> | file: <exact path or none>\n\n` +
    `Output ONLY bullet lines in that exact format (or "NONE" if nothing durable happened).\n\n` +
    `---\n${formatted}\n---`
  );
}

export function parseConsolidationOutput(rawOutput: string): ExtractedMemoryInput[] {
  const trimmed = rawOutput.trim();
  if (!trimmed || /^none\.?$/i.test(trimmed)) return [];

  const out: ExtractedMemoryInput[] = [];
  const seen = new Set<string>();
  const lineRe =
    /^(?:[-*•]|\d+\.)\s*\*{0,2}\[(DEAD[_-]?END|FAILED[_-]?ATTEMPT|DECISION|FACT)\]\*{0,2}\s*:?\s*(.+)$/i;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const m = rawLine.trim().match(lineRe);
    if (!m) continue;
    const kind = normalizeKind(m[1]);
    let body = m[2].trim();
    let filePath: string | undefined;

    const fileSplit = body.match(/^(.*?)\s*\|\s*file\s*:\s*(.+)$/i);
    if (fileSplit) {
      body = fileSplit[1].trim();
      const rawFile = fileSplit[2].trim().replace(/^[`"'()]+|[`"'()]+$/g, "");
      if (rawFile && !/^none\.?$/i.test(rawFile) && rawFile !== "-") {
        filePath = rawFile;
      }
    }

    body = body.replace(/\s+/g, " ").trim().slice(0, 260);
    if (body.length < 8 || /^none\.?$/i.test(body)) continue;
    const key = `${kind}|${body.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, content: body, filePath });
    if (out.length >= 10) break;
  }
  return out;
}

// === Preemptible Idle Sleep Scheduler (KV-Safe, Instant Cancel on New User Turn) ===

export class SleepScheduler {
  private activeTurns = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSleepPred: SleepPredictionHandle | null = null;
  private sleeping = false;
  private preemptedFlag = false;
  private lastModel: SleepModelLike | null = null;
  private lastScopeId = "default";
  private lastWorkspaceRoot: string | undefined;

  get isSleeping(): boolean {
    return this.sleeping;
  }

  /**
   * Called at the VERY TOP of every `runHandler(ctl)`:
   * Immediately cancels any armed idle timer AND preempts any in-flight sleep LLM call in < 1 ms!
   */
  onTurnStart(): void {
    this.activeTurns++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeSleepPred) {
      this.preemptedFlag = true;
      const pred = this.activeSleepPred;
      this.activeSleepPred = null;
      try {
        void pred.cancel();
      } catch {
        // Ignore cancellation errors
      }
    }
  }

  /**
   * Called in `finally` at the end of `runHandler(ctl)`:
   * Re-arms the deep-idle sleep timer only when zero turns are active and sleep is enabled.
   */
  onTurnEnd(opts: {
    source?: SleepModelLike;
    scopeId: string;
    workspaceRoot?: string;
    enabled: boolean;
    idleMinutes: number;
  }): void {
    this.activeTurns = Math.max(0, this.activeTurns - 1);
    if (opts.source) this.lastModel = opts.source;
    this.lastScopeId = opts.scopeId;
    this.lastWorkspaceRoot = opts.workspaceRoot;

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeTurns === 0 && opts.enabled && opts.idleMinutes > 0 && this.lastModel) {
      const delayMs = Math.max(1, opts.idleMinutes) * 60_000;
      const t = setTimeout(() => {
        this.idleTimer = null;
        void this.tryIdleSleep();
      }, delayMs);
      t.unref?.();
      this.idleTimer = t;
    }
  }

  private async tryIdleSleep(): Promise<void> {
    if (this.activeTurns > 0 || this.sleeping || !this.lastModel) return;
    await this.runSleepPass(this.lastModel, this.lastScopeId, this.lastWorkspaceRoot, {
      minEpisodes: 3,
      isBackground: true,
    });
  }

  async runSleepPass(
    source: SleepModelLike,
    scopeId: string,
    workspaceRoot?: string,
    opts?: { minEpisodes?: number; isBackground?: boolean },
  ): Promise<SleepRunOutcome> {
    const startMs = Date.now();
    const minEpisodes = opts?.minEpisodes ?? 1;
    const isBackground = opts?.isBackground ?? false;

    if (this.sleeping) {
      return {
        ok: false,
        skippedReason: "Sleep consolidation already in progress.",
        consolidatedEpisodes: 0,
        insertedMemories: 0,
        reinforcedMemories: 0,
        deadEnds: 0,
        totalActiveMemories: 0,
        latencyMs: Date.now() - startMs,
        engine: "ts-fallback",
      };
    }

    const pending = await getPendingEpisodes(scopeId, 12, 10_000);
    if (pending.episodes.length < minEpisodes) {
      return {
        ok: false,
        skippedReason:
          pending.episodes.length === 0
            ? "No unconsolidated episodes pending."
            : `Only ${pending.episodes.length} episode(s) pending (idle auto-sleep waits for ≥ ${minEpisodes}).`,
        consolidatedEpisodes: 0,
        insertedMemories: 0,
        reinforcedMemories: 0,
        deadEnds: 0,
        totalActiveMemories: 0,
        latencyMs: Date.now() - startMs,
        engine: pending.engine,
      };
    }

    this.sleeping = true;
    this.preemptedFlag = false;
    publishLiveHud(
      {
        state: "sleeping",
        mode: "SLEEP",
        scopeId,
        memoriesPending: pending.pendingTotal,
        statusLine: `Dreaming: distilling ${pending.episodes.length} episode(s)...`,
      },
      true,
    );
    try {
      const chat = Chat.empty();
      chat.append("user", buildConsolidationPrompt(pending.episodes));
      const pred = source.respond(chat, {
        temperature: 0.2,
        minPSampling: 0.05,
        topPSampling: 0.9,
        xtcProbability: false,
        xtcThreshold: false,
        maxTokens: 700,
        contextOverflowPolicy: "truncateMiddle",
      });
      this.activeSleepPred = pred;

      const res = await pred.result();
      this.activeSleepPred = null;

      if (this.preemptedFlag || (isBackground && this.activeTurns > 0)) {
        return {
          ok: false,
          preempted: true,
          skippedReason: "Preempted immediately by new user turn.",
          consolidatedEpisodes: 0,
          insertedMemories: 0,
          reinforcedMemories: 0,
          deadEnds: 0,
          totalActiveMemories: 0,
          latencyMs: Date.now() - startMs,
          engine: pending.engine,
        };
      }

      const rawText = (res.nonReasoningContent || res.content || "").trim();
      const extracted = parseConsolidationOutput(rawText);
      const effectiveWs = workspaceRoot ?? pending.workspaceRoot ?? undefined;
      const commit = await commitSleep({
        scopeId,
        workspaceRoot: effectiveWs,
        episodeIds: pending.episodes.map((e) => e.id),
        items: extracted,
      });
      invalidateFrozenRecall(scopeId);
      const remainingPending = Math.max(0, pending.pendingTotal - commit.consolidatedEpisodes);
      publishLiveHud(
        {
          state: "idle",
          scopeId,
          memoriesConsolidated: commit.totalActiveMemories,
          memoriesPending: remainingPending,
          statusLine: `Sleep complete (+${commit.insertedMemories} memories)`,
        },
        true,
      );

      const deadEnds = extracted.filter((i) => i.kind === "dead_end").length;
      return {
        ok: true,
        consolidatedEpisodes: commit.consolidatedEpisodes,
        insertedMemories: commit.insertedMemories,
        reinforcedMemories: commit.reinforcedMemories,
        deadEnds,
        totalActiveMemories: commit.totalActiveMemories,
        latencyMs: Date.now() - startMs,
        engine: commit.engine,
      };
    } catch (err) {
      this.activeSleepPred = null;
      if (this.preemptedFlag || (isBackground && this.activeTurns > 0)) {
        return {
          ok: false,
          preempted: true,
          skippedReason: "Preempted immediately by new user turn.",
          consolidatedEpisodes: 0,
          insertedMemories: 0,
          reinforcedMemories: 0,
          deadEnds: 0,
          totalActiveMemories: 0,
          latencyMs: Date.now() - startMs,
          engine: pending.engine,
        };
      }
      return {
        ok: false,
        skippedReason: err instanceof Error ? err.message : String(err),
        consolidatedEpisodes: 0,
        insertedMemories: 0,
        reinforcedMemories: 0,
        deadEnds: 0,
        totalActiveMemories: 0,
        latencyMs: Date.now() - startMs,
        engine: pending.engine,
      };
    } finally {
      this.activeSleepPred = null;
      this.sleeping = false;
      publishLiveHud({ state: "idle", statusLine: "Ready" }, true);
    }
  }
}

export const sleepScheduler = new SleepScheduler();
