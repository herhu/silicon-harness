import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";
import { writeFileAtomic } from "./rustBridge";

const SLASH_PREFIX_RE =
  /^\s*\/(?:plan|learn|compact|compress|rescue|status|usage|help|fast|deep|approve|skill|scope)\b/i;
const EXPLICIT_SCOPE_CMD_RE = /^\s*\/scope\s+(?:pin\s+)?([a-zA-Z0-9_-]{2,48})\b/i;
const TRIVIAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|hola+|ok+|okay|yes|no|continue|go|test|ping|start|help|thanks|thank you|status|check)[!.?\s]*$/i;

export type ScopeSource = "explicit" | "explicit_pin" | "workspace+prompt" | "workspace" | "prompt" | "ephemeral";

export interface ResolvedChatScope {
  scopeId: string;
  source: ScopeSource;
  workspaceRoot?: string;
}

export interface ScopePolicy {
  muteGlobalRules: boolean;
  muteGlobalSkills: boolean;
}

export function getStateRoot(): string {
  const envOverride = process.env.SILICON_HARNESS_HOME?.trim();
  if (envOverride) return path.resolve(envOverride);
  return path.join(os.homedir(), ".silicon-harness");
}

export function sanitizeScopeId(scopeId?: string): string {
  const clean = (scopeId ?? "default")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 48);
  return clean || "default";
}

function getPinsFilePath(): string {
  return path.join(getStateRoot(), "scopes", "pins.json");
}

function pinKeyForWorkspace(workspaceRoot?: string): string {
  return workspaceRoot?.trim() ? `ws:${path.resolve(workspaceRoot.trim())}` : "global_default";
}

function loadPinsMap(): Record<string, string> {
  const file = getPinsFilePath();
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string | { scopeId?: string }>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
      else if (v && typeof v.scopeId === "string") out[k] = v.scopeId;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveExplicitScopePin(scopeId: string, workspaceRoot?: string): string {
  const clean = sanitizeScopeId(scopeId);
  const map = loadPinsMap();
  map[pinKeyForWorkspace(workspaceRoot)] = clean;
  writeFileAtomic(getPinsFilePath(), JSON.stringify(map, null, 2));
  return clean;
}

export function loadExplicitScopePin(workspaceRoot?: string): string | undefined {
  const val = loadPinsMap()[pinKeyForWorkspace(workspaceRoot)];
  if (!val || val === "default") return undefined;
  return sanitizeScopeId(val);
}

export function clearExplicitScopePin(workspaceRoot?: string): boolean {
  const map = loadPinsMap();
  const key = pinKeyForWorkspace(workspaceRoot);
  if (!(key in map)) return false;
  delete map[key];
  writeFileAtomic(getPinsFilePath(), JSON.stringify(map, null, 2));
  return true;
}

/**
 * Sub-millisecond (< 0.1 ms) deterministic scope resolution — zero `.conversation.json` disk scans!
 * Priority:
 * 1. Explicit `/scope <name>` command in transcript (latest wins)
 * 2. Persisted `/scope <name>` pin for this workspace
 * 3. `workingDirectory` + first substantive non-slash user prompt (stable from Turn 1 to Turn N!)
 * 4. `chat-ephemeral`
 */
export function resolveChatScope(
  messages: WireMessage[],
  workingDirectory?: string,
  explicitPin?: string,
): ResolvedChatScope {
  const cleanWs = workingDirectory?.trim() ? path.resolve(workingDirectory.trim()) : undefined;

  let transcriptScope: string | undefined;
  let unpinned = false;
  for (const m of messages) {
    if (m.role !== "user") continue;
    const raw = (m.content ?? "").trim();
    if (/^\/scope\s+(?:unpin|reset|clear)\b/i.test(raw)) {
      transcriptScope = undefined;
      unpinned = true;
      continue;
    }
    const match = raw.match(EXPLICIT_SCOPE_CMD_RE);
    if (match?.[1]) {
      transcriptScope = sanitizeScopeId(match[1]);
      unpinned = false;
    }
  }
  if (transcriptScope && transcriptScope !== "default") {
    return { scopeId: transcriptScope, source: "explicit", workspaceRoot: cleanWs };
  }

  if (!unpinned) {
    const pin = explicitPin ?? loadExplicitScopePin(cleanWs);
    if (pin && pin !== "default") {
      return { scopeId: sanitizeScopeId(pin), source: "explicit_pin", workspaceRoot: cleanWs };
    }
  }

  let firstSubstantive = "";
  for (const m of messages) {
    if (m.role !== "user") continue;
    const raw = (m.content ?? "").trim();
    if (!raw || SLASH_PREFIX_RE.test(raw)) continue;
    const norm = raw.replace(/\s+/g, " ").trim().slice(0, 256);
    if (norm.length >= 12 && !TRIVIAL_GREETING_RE.test(norm)) {
      firstSubstantive = norm;
      break;
    }
  }

  if (cleanWs && firstSubstantive) {
    const hash = crypto
      .createHash("sha256")
      .update(`ws:${cleanWs}\nmsg:${firstSubstantive}`)
      .digest("hex")
      .slice(0, 12);
    return { scopeId: `chat-${hash}`, source: "workspace+prompt", workspaceRoot: cleanWs };
  }

  if (cleanWs) {
    const hash = crypto.createHash("sha256").update(`ws:${cleanWs}`).digest("hex").slice(0, 12);
    return { scopeId: `ws-${hash}`, source: "workspace", workspaceRoot: cleanWs };
  }

  if (firstSubstantive) {
    const hash = crypto.createHash("sha256").update(`msg:${firstSubstantive}`).digest("hex").slice(0, 12);
    return { scopeId: `chat-${hash}`, source: "prompt" };
  }

  return { scopeId: "chat-ephemeral", source: "ephemeral" };
}

function getScopePolicyPath(scopeId?: string): string {
  return path.join(getStateRoot(), "scopes", sanitizeScopeId(scopeId), "policy.json");
}

export function loadScopePolicy(scopeId?: string): ScopePolicy {
  const file = getScopePolicyPath(scopeId);
  try {
    if (!fs.existsSync(file)) return { muteGlobalRules: false, muteGlobalSkills: false };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ScopePolicy>;
    return {
      muteGlobalRules: Boolean(parsed.muteGlobalRules),
      muteGlobalSkills: Boolean(parsed.muteGlobalSkills),
    };
  } catch {
    return { muteGlobalRules: false, muteGlobalSkills: false };
  }
}

export function saveScopePolicy(scopeId: string, policy: ScopePolicy): ScopePolicy {
  writeFileAtomic(getScopePolicyPath(scopeId), JSON.stringify(policy, null, 2));
  return policy;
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
        // Skip corrupt plan
      }
    }
  } catch {
    // Ignore
  }
  return out;
}
