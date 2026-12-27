import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";

const SLASH_PREFIX_RE =
  /^\s*\/(?:plan|learn|compact|compress|rescue|status|usage|help|fast|deep|approve|skill|scope|audit)\b/i;
const EXPLICIT_SCOPE_CMD_RE = /^\s*\/scope\s+([a-zA-Z0-9_-]{2,40})\b/i;
const TRIVIAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|hola+|ok+|okay|yes|no|continue|go|test|ping|start|help|thanks|thank you|status|check)[!.?\s]*$/i;

export type ScopeSource =
  | "explicit"
  | "lms_conversation_id"
  | "workspace+prompt"
  | "workspace"
  | "prompt"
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
    fs.writeFileSync(
      path.join(unifiedDir, ".migration-manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf8",
    );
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
    .slice(0, 40);
  return clean || "default";
}

function normalizePromptForScope(text: string): string {
  return text
    .replace(/\[MODE:\s*FAST_EXEC[^\]]*\]/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

/**
 * Attempts to uniquely identify the active LM Studio conversation by matching its immutable
 * `<createdAtMs>.conversation.json` file using multi-turn transcript fingerprints.
 * Prevents same-workspace + same-opener collisions whenever a unique conversation match exists.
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
    .filter((s) => s.length >= 6);
  if (userTurns.length === 0) return {};

  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^\d+(?:-[a-f0-9]+)?\.conversation\.json$/i.test(f))
      .map((f) => ({ name: f, full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 20);

    const matchedIds: string[] = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file.full, "utf8")) as {
          createdAt?: number;
          messages?: unknown[];
        };
        if (!Array.isArray(parsed.messages)) continue;
        const serialized = JSON.stringify(parsed.messages).replace(/\s+/g, " ").toLowerCase();
        const firstOk = serialized.includes(userTurns[0]);
        const lastOk =
          userTurns.length === 1 || serialized.includes(userTurns[userTurns.length - 1]);
        if (firstOk && lastOk) {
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
 * Multi-signal collision-resistant scope resolution:
 * 1. Latest explicit `/scope <name>` user message (immune to edits/compaction/collisions).
 * 2. Unique LM Studio conversation ID match (`lms-<createdAtMs>`) when multi-turn transcript uniquely identifies the chat.
 * 3. Active `workingDirectory` + first substantive non-slash user prompt.
 * 4. `chat-ephemeral` with explicit warning when neither workspace nor substantive prompt exists.
 */
export function resolveChatScope(
  messages: WireMessage[],
  workingDirectory?: string,
  conversationsDir?: string,
): ResolvedChatScope {
  const cleanWs = workingDirectory?.trim() ? path.resolve(workingDirectory.trim()) : undefined;

  // 1. Explicit `/scope <name>` override (latest wins)
  let explicitScope: string | undefined;
  for (const m of messages) {
    if (m.role !== "user") continue;
    const match = (m.content ?? "").match(EXPLICIT_SCOPE_CMD_RE);
    if (match?.[1]) {
      explicitScope = sanitizeScopeId(match[1]);
    }
  }
  if (explicitScope && explicitScope !== "default") {
    return {
      scopeId: explicitScope,
      source: "explicit",
      workspaceRoot: cleanWs,
    };
  }

  // 2. Unique LM Studio conversation ID match (checked by default)
  const lmsMatch = matchUniqueLmsConversationId(messages, conversationsDir);
  if (lmsMatch.id) {
    return {
      scopeId: lmsMatch.id,
      source: "lms_conversation_id",
      workspaceRoot: cleanWs,
    };
  }

  // 3. Collect substantive non-slash user prompts (multi-turn fingerprint disambiguates identical openers)
  const substantivePrompts: string[] = [];
  for (const m of messages) {
    if (m.role !== "user") continue;
    const raw = (m.content ?? "").trim();
    if (!raw || SLASH_PREFIX_RE.test(raw)) continue;
    const norm = normalizePromptForScope(raw);
    if (!norm || norm.length < 16 || TRIVIAL_GREETING_RE.test(norm)) continue;
    substantivePrompts.push(norm);
    if (substantivePrompts.length >= 2) break;
  }
  const promptFingerprint = substantivePrompts.join("\n---\n");

  if (cleanWs && promptFingerprint) {
    const digest = crypto
      .createHash("sha256")
      .update(`ws:${cleanWs}\nmsg:${promptFingerprint}`)
      .digest("hex")
      .slice(0, 12);
    return {
      scopeId: `chat-${digest}`,
      source: "workspace+prompt",
      workspaceRoot: cleanWs,
      warning: lmsMatch.ambiguous
        ? "Multiple conversations share this opening turn — run `/scope <name>` to pin a distinct scope."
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

  if (promptFingerprint) {
    const digest = crypto
      .createHash("sha256")
      .update(`msg:${promptFingerprint}`)
      .digest("hex")
      .slice(0, 12);
    return {
      scopeId: `chat-${digest}`,
      source: "prompt",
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
): string {
  return resolveChatScope(messages, workingDirectory, conversationsDir).scopeId;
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
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rec: ScopePolicy = {
    muteGlobalRules: Boolean(policy.muteGlobalRules),
    muteGlobalSkills: Boolean(policy.muteGlobalSkills),
    revokedGlobalRuleIds: Array.from(
      new Set(policy.revokedGlobalRuleIds ?? existing.revokedGlobalRuleIds),
    ),
    updatedAt: new Date().toISOString(),
  };
  const tmp = path.join(path.dirname(file), `.tmp-pol-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), "utf8");
  fs.renameSync(tmp, file);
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
