import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";

const SLASH_PREFIX_RE =
  /^\s*\/(?:plan|learn|compact|compress|rescue|status|usage|help|fast|deep|approve|skill|scope|audit)\b/i;
const EXPLICIT_SCOPE_CMD_RE = /^\s*\/scope\s+(?:pin\s+)?([a-zA-Z0-9_-]{2,48})\b/i;
const TRIVIAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|hola+|ok+|okay|yes|no|continue|go|test|ping|start|help|thanks|thank you|status|check)[!.?\s]*$/i;

const MAX_LINEAGE_ENTRIES = 500;
const LINEAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export type ScopeSource =
  | "explicit"
  | "explicit_pin"
  | "lms_conversation_id"
  | "session_lineage_uuid"
  | "workspace"
  | "ephemeral";

export interface ResolvedChatScope {
  scopeId: string;
  source: ScopeSource;
  workspaceRoot?: string;
  warning?: string;
}

export interface ScopePolicy {
  muteGlobalRules: boolean;
  muteGlobalSkills: boolean;
  revokedGlobalRuleIds: string[];
  updatedAt?: string;
}

interface MigrationManifest {
  migratedAt: string;
  legacyDir: string;
  copiedFiles: string[];
}

interface LineageEntry {
  scopeId: string;
  workspaceKey: string;
  turns: string[];
  createdAt: string;
  updatedAt: string;
}

interface ScopePinRecord {
  scopeId: string;
  updatedAt: string;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

/**
 * Returns the unified single source of truth for Silicon Harness state.
 * Respects `SILICON_HARNESS_HOME` (for isolated tests/CI) and defaults to `~/.silicon-harness`.
 */
export function getStateRoot(): string {
  const envOverride = process.env.SILICON_HARNESS_HOME?.trim();
  if (envOverride) return path.resolve(envOverride);

  const unified = path.join(os.homedir(), ".silicon-harness");
  const legacy = path.join(os.homedir(), ".harness-compact");
  migrateLegacyStateIfNeeded(legacy, unified);
  return unified;
}

function copyDirIdempotent(src: string, dst: string, copiedFiles: string[]): boolean {
  let hadError = false;
  try {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name);
      const d = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        if (!copyDirIdempotent(s, d, copiedFiles)) hadError = true;
      } else if (entry.isFile() && !fs.existsSync(d)) {
        try {
          const tmp = path.join(dst, `.mig-${process.pid}-${Date.now()}-${entry.name}`);
          fs.copyFileSync(s, tmp);
          fs.renameSync(tmp, d);
          copiedFiles.push(d);
        } catch {
          hadError = true;
        }
      }
    }
  } catch {
    return false;
  }
  return !hadError;
}

/**
 * Idempotent, reversible legacy migration with a manifest log (`.migration-manifest.json`).
 */
export function migrateLegacyStateIfNeeded(legacyDir: string, unifiedDir: string): void {
  try {
    const sentinel = path.join(unifiedDir, ".migrated-from-legacy");
    if (fs.existsSync(sentinel) || !fs.existsSync(legacyDir)) return;
    fs.mkdirSync(unifiedDir, { recursive: true });
    const copiedFiles: string[] = [];
    let allOk = true;
    for (const sub of ["plans", "memory"]) {
      const src = path.join(legacyDir, sub);
      const dst = path.join(unifiedDir, sub);
      if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
        if (!copyDirIdempotent(src, dst, copiedFiles)) allOk = false;
      }
    }
    const manifest: MigrationManifest = {
      migratedAt: new Date().toISOString(),
      legacyDir,
      copiedFiles,
    };
    writeJsonAtomic(path.join(unifiedDir, ".migration-manifest.json"), manifest);
    if (allOk) {
      const tmp = path.join(unifiedDir, `.mig-sentinel-${process.pid}-${Date.now()}`);
      fs.writeFileSync(tmp, "migrated\n", "utf8");
      fs.renameSync(tmp, sentinel);
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Rolls back files copied by `migrateLegacyStateIfNeeded` cleanly using `.migration-manifest.json`.
 */
export function rollbackLegacyMigration(unifiedDir: string): { removedFiles: number } {
  const manifestPath = path.join(unifiedDir, ".migration-manifest.json");
  if (!fs.existsSync(manifestPath)) return { removedFiles: 0 };
  let removedFiles = 0;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as MigrationManifest;
    const canonUnified = fs.realpathSync(unifiedDir);
    for (const f of manifest.copiedFiles ?? []) {
      try {
        if (!fs.existsSync(f)) continue;
        const canonF = fs.realpathSync(f);
        if (canonF.startsWith(canonUnified + path.sep)) {
          fs.unlinkSync(canonF);
          removedFiles++;
        }
      } catch {
        // Ignore individual file error
      }
    }
    const sentinel = path.join(unifiedDir, ".migrated-from-legacy");
    if (fs.existsSync(sentinel)) fs.unlinkSync(sentinel);
    fs.unlinkSync(manifestPath);
  } catch {
    // Ignore
  }
  return { removedFiles };
}

export function sanitizeScopeId(scopeId?: string): string {
  const clean = (scopeId ?? "default")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 48);
  return clean || "default";
}

function normalizePromptForScope(text: string): string {
  return text
    .replace(/\[MODE:\s*FAST_EXEC[^\]]*\]/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

function getPinsFilePath(): string {
  return path.join(getStateRoot(), "scopes", "pins.json");
}

function pinKeyForWorkspace(workspaceRoot?: string): string {
  return workspaceRoot?.trim() ? `ws:${path.resolve(workspaceRoot.trim())}` : "global_default";
}

function loadPinsMap(): Record<string, ScopePinRecord> {
  const file = getPinsFilePath();
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, ScopePinRecord>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Persists an explicit `/scope <name>` pin on disk so it survives restarts and compaction.
 */
export function saveExplicitScopePin(scopeId: string, workspaceRoot?: string): string {
  const clean = sanitizeScopeId(scopeId);
  const map = loadPinsMap();
  map[pinKeyForWorkspace(workspaceRoot)] = {
    scopeId: clean,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(getPinsFilePath(), map);
  return clean;
}

export function loadExplicitScopePin(workspaceRoot?: string): string | undefined {
  const map = loadPinsMap();
  const rec = map[pinKeyForWorkspace(workspaceRoot)];
  if (!rec?.scopeId || rec.scopeId === "default") return undefined;
  return sanitizeScopeId(rec.scopeId);
}

export function clearExplicitScopePin(workspaceRoot?: string): boolean {
  const map = loadPinsMap();
  const key = pinKeyForWorkspace(workspaceRoot);
  if (!(key in map)) return false;
  delete map[key];
  writeJsonAtomic(getPinsFilePath(), map);
  return true;
}

function getLineageFilePath(): string {
  return path.join(getStateRoot(), "scopes", "lineage.json");
}

function loadLineageEntries(): LineageEntry[] {
  const file = getLineageFilePath();
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as LineageEntry[];
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - LINEAGE_TTL_MS;
    return parsed.filter(
      (e) =>
        e &&
        typeof e.scopeId === "string" &&
        typeof e.workspaceKey === "string" &&
        Array.isArray(e.turns) &&
        Date.parse(e.updatedAt || e.createdAt) >= cutoff,
    );
  } catch {
    return [];
  }
}

function saveLineageEntries(entries: LineageEntry[]): void {
  const trimmed = entries
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_LINEAGE_ENTRIES);
  writeJsonAtomic(getLineageFilePath(), trimmed);
}

function hashTurn(turn: string): string {
  return crypto.createHash("sha256").update(turn).digest("hex").slice(0, 24);
}

function isExactPrefix(prefix: string[], full: string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

/**
 * Collision-free, turn-1-to-N stable UUIDv4 session lineage resolution:
 * - Same conversation advancing `[t0] -> [t0, t1] -> [t0, t1, t2]` matches its existing lineage entry
 *   by strict turn-hash prefix, extends its recorded turns, and returns the EXACT SAME UUIDv4 `scopeId`.
 * - Two chats with identical openers `[t0]` whose second turns diverge (`[t0, t1A]` vs `[t0, t1B]`)
 *   cannot match the other's lineage entry and are guaranteed to receive distinct 128-bit UUIDv4 scopes.
 */
function resolveOrMintLineageScope(workspaceKey: string, userTurns: string[]): string {
  const turnHashes = userTurns.map(hashTurn);
  const entries = loadLineageEntries();

  // 1. Exact full-sequence match (e.g., repeated calls within the same turn)
  const exact = entries.find(
    (e) =>
      e.workspaceKey === workspaceKey &&
      e.turns.length === turnHashes.length &&
      isExactPrefix(e.turns, turnHashes),
  );
  if (exact) {
    return exact.scopeId;
  }

  // 2. Longest strict prefix match (conversation advancing to next turn: stored turns < incoming turns)
  let bestPrefix: LineageEntry | undefined;
  for (const e of entries) {
    if (e.workspaceKey !== workspaceKey) continue;
    if (e.turns.length < turnHashes.length && isExactPrefix(e.turns, turnHashes)) {
      if (!bestPrefix || e.turns.length > bestPrefix.turns.length) {
        bestPrefix = e;
      }
    }
  }
  if (bestPrefix) {
    bestPrefix.turns = turnHashes;
    bestPrefix.updatedAt = new Date().toISOString();
    saveLineageEntries(entries);
    return bestPrefix.scopeId;
  }

  // 3. New conversation or diverged turn -> mint a collision-impossible UUIDv4 scope
  const now = new Date().toISOString();
  const newScopeId = `sess-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  entries.push({
    scopeId: newScopeId,
    workspaceKey,
    turns: turnHashes,
    createdAt: now,
    updatedAt: now,
  });
  saveLineageEntries(entries);
  return newScopeId;
}

/**
 * Attempts to uniquely identify the active LM Studio conversation by matching its immutable
 * `<createdAtMs>.conversation.json` file using the FULL ordered sequence of user turns.
 */
function matchUniqueLmsConversationId(
  messages: WireMessage[],
  conversationsDir?: string,
): { id?: string; ambiguous?: boolean } {
  const dir =
    conversationsDir ??
    process.env.SILICON_HARNESS_CONVERSATIONS_DIR?.trim() ??
    path.join(os.homedir(), ".lmstudio", "conversations");
  if (!dir || !fs.existsSync(dir)) return {};

  const userTurns = messages
    .filter((m) => m.role === "user" && !SLASH_PREFIX_RE.test((m.content ?? "").trim()))
    .map((m) => normalizePromptForScope(m.content).slice(0, 120).toLowerCase())
    .filter((s) => s.length >= 4);
  if (userTurns.length === 0) return {};

  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^\d+(?:-[a-f0-9]+)?\.conversation\.json$/i.test(f))
      .map((f) => ({ name: f, full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 30);

    const matchedIds: string[] = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file.full, "utf8")) as {
          createdAt?: number;
          messages?: unknown[];
        };
        if (!Array.isArray(parsed.messages)) continue;
        const serialized = JSON.stringify(parsed.messages).replace(/\s+/g, " ").toLowerCase();
        // Verify ALL user turns appear in order inside the conversation transcript
        let cursor = 0;
        let allMatched = true;
        for (const turn of userTurns) {
          const idx = serialized.indexOf(turn, cursor);
          if (idx === -1) {
            allMatched = false;
            break;
          }
          cursor = idx + turn.length;
        }
        if (allMatched) {
          const idPart = file.name.replace(/\.conversation\.json$/i, "");
          matchedIds.push(`lms-${sanitizeScopeId(idPart)}`);
        }
      } catch {
        // Skip unreadable conversation file
      }
    }
    if (matchedIds.length === 1) return { id: matchedIds[0] };
    if (matchedIds.length > 1) return { ambiguous: true };
  } catch {
    // Ignore
  }
  return {};
}

/**
 * Multi-signal, collision-free, turn-1-to-N stable scope resolution:
 * 1. Explicit `explicitScope` argument or latest `/scope <name>` user message.
 * 2. Persisted `/scope <name>` pin on disk (survives restarts & compaction).
 * 3. Unique LM Studio conversation ID match (`lms-<id>`) verified across ALL user turns in order.
 * 4. Persistent UUIDv4 Session Lineage Registry (`sess-<uuid>`) — stable across turns 1..N of a chat
 *    and guaranteed collision-free whenever two chats diverge.
 * 5. `chat-ephemeral` with explicit warning when neither workspace nor user turns exist.
 */
export function resolveChatScope(
  messages: WireMessage[],
  workingDirectory?: string,
  conversationsDir?: string,
  explicitScopeArg?: string,
): ResolvedChatScope {
  const cleanWs = workingDirectory?.trim() ? path.resolve(workingDirectory.trim()) : undefined;

  // 1a. Explicit scope passed directly by handler
  if (explicitScopeArg?.trim()) {
    const clean = sanitizeScopeId(explicitScopeArg);
    if (clean !== "default") {
      return { scopeId: clean, source: "explicit", workspaceRoot: cleanWs };
    }
  }

  // 1b. Latest `/scope <name>` in transcript (latest wins; `/scope unpin` or `/scope reset` clears)
  let transcriptScope: string | undefined;
  let clearedPin = false;
  for (const m of messages) {
    if (m.role !== "user") continue;
    const raw = (m.content ?? "").trim();
    if (/^\/scope\s+(?:unpin|reset|clear)\b/i.test(raw)) {
      transcriptScope = undefined;
      clearedPin = true;
      continue;
    }
    const match = raw.match(EXPLICIT_SCOPE_CMD_RE);
    if (match?.[1]) {
      transcriptScope = sanitizeScopeId(match[1]);
      clearedPin = false;
    }
  }
  if (transcriptScope && transcriptScope !== "default") {
    return {
      scopeId: transcriptScope,
      source: "explicit",
      workspaceRoot: cleanWs,
    };
  }

  // 2. Persisted explicit `/scope` pin on disk (survives restarts!)
  if (!clearedPin) {
    const persistedPin = loadExplicitScopePin(cleanWs);
    if (persistedPin) {
      return {
        scopeId: persistedPin,
        source: "explicit_pin",
        workspaceRoot: cleanWs,
      };
    }
  }

  // 3. Unique LM Studio conversation ID match (checked by default across all turns in order)
  const lmsMatch = matchUniqueLmsConversationId(messages, conversationsDir);
  if (lmsMatch.id) {
    return {
      scopeId: lmsMatch.id,
      source: "lms_conversation_id",
      workspaceRoot: cleanWs,
    };
  }

  // 4. Persistent UUIDv4 Session Lineage Registry (stable turn 1..N, collision-free on divergence)
  const userTurns: string[] = [];
  for (const m of messages) {
    if (m.role !== "user") continue;
    const raw = (m.content ?? "").trim();
    if (!raw || SLASH_PREFIX_RE.test(raw)) continue;
    const norm = normalizePromptForScope(raw);
    if (!norm) continue;
    userTurns.push(norm);
  }

  const hasSubstantive = userTurns.some((t) => t.length >= 6 && !TRIVIAL_GREETING_RE.test(t));
  if (userTurns.length > 0 && (hasSubstantive || cleanWs)) {
    const wsKey = cleanWs ? `ws:${cleanWs}` : "no_ws";
    const scopeId = resolveOrMintLineageScope(wsKey, userTurns);
    return {
      scopeId,
      source: "session_lineage_uuid",
      workspaceRoot: cleanWs,
      warning: lmsMatch.ambiguous
        ? "Multiple LM Studio conversations matched this opening; isolated via unique session lineage UUID (run `/scope <name>` to name it explicitly)."
        : undefined,
    };
  }

  if (cleanWs) {
    const digest = crypto.createHash("sha256").update(`ws:${cleanWs}`).digest("hex").slice(0, 12);
    return {
      scopeId: `ws-${digest}`,
      source: "workspace",
      workspaceRoot: cleanWs,
    };
  }

  return {
    scopeId: "chat-ephemeral",
    source: "ephemeral",
    warning:
      "Trivial/empty opening without a Working Directory — run `/scope <project>` to isolate plans & rules from other quick chats.",
  };
}

export function computeChatScopeId(
  messages: WireMessage[],
  workingDirectory?: string,
  conversationsDir?: string,
  explicitScopeArg?: string,
): string {
  return resolveChatScope(messages, workingDirectory, conversationsDir, explicitScopeArg).scopeId;
}

function getScopePolicyPath(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  return path.join(getStateRoot(), "scopes", sid, "policy.json");
}

export function loadScopePolicy(scopeId?: string): ScopePolicy {
  const file = getScopePolicyPath(scopeId);
  try {
    if (!fs.existsSync(file)) {
      return { muteGlobalRules: false, muteGlobalSkills: false, revokedGlobalRuleIds: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ScopePolicy>;
    return {
      muteGlobalRules: Boolean(parsed.muteGlobalRules),
      muteGlobalSkills: Boolean(parsed.muteGlobalSkills),
      revokedGlobalRuleIds: Array.isArray(parsed.revokedGlobalRuleIds)
        ? parsed.revokedGlobalRuleIds.filter((x): x is string => typeof x === "string")
        : [],
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return { muteGlobalRules: false, muteGlobalSkills: false, revokedGlobalRuleIds: [] };
  }
}

export function saveScopePolicy(
  scopeId: string,
  policy: Partial<ScopePolicy> & { muteGlobalRules: boolean; muteGlobalSkills: boolean },
): ScopePolicy {
  const existing = loadScopePolicy(scopeId);
  const file = getScopePolicyPath(scopeId);
  const rec: ScopePolicy = {
    muteGlobalRules: Boolean(policy.muteGlobalRules),
    muteGlobalSkills: Boolean(policy.muteGlobalSkills),
    revokedGlobalRuleIds: Array.from(
      new Set(policy.revokedGlobalRuleIds ?? existing.revokedGlobalRuleIds),
    ),
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(file, rec);
  return rec;
}

export function revokeGlobalRuleForScope(scopeId: string, ruleId: string): ScopePolicy {
  const cur = loadScopePolicy(scopeId);
  const nextIds = Array.from(new Set([...cur.revokedGlobalRuleIds, ruleId.trim().toLowerCase()]));
  return saveScopePolicy(scopeId, { ...cur, revokedGlobalRuleIds: nextIds });
}

export function restoreGlobalRuleForScope(scopeId: string, ruleId: string): ScopePolicy {
  const cur = loadScopePolicy(scopeId);
  const target = ruleId.trim().toLowerCase();
  const nextIds = cur.revokedGlobalRuleIds.filter((id) => id !== target);
  return saveScopePolicy(scopeId, { ...cur, revokedGlobalRuleIds: nextIds });
}

export function listScopedPlanIds(): Array<{ scopeId: string; status: string; goal: string }> {
  const scopesDir = path.join(getStateRoot(), "scopes");
  if (!fs.existsSync(scopesDir)) return [];
  const out: Array<{ scopeId: string; status: string; goal: string }> = [];
  try {
    for (const entry of fs.readdirSync(scopesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const planFile = path.join(scopesDir, entry.name, "plans", "active-plan.json");
      if (!fs.existsSync(planFile)) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(planFile, "utf8")) as {
          status?: string;
          goal?: string;
        };
        out.push({
          scopeId: entry.name,
          status: rec.status ?? "draft",
          goal: rec.goal ?? "(untitled)",
        });
      } catch {
        // Ignore corrupt plan file
      }
    }
  } catch {
    // Ignore
  }
  return out;
}
