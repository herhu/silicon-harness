import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";

const SLASH_PREFIX_RE =
  /^\s*\/(?:plan|learn|compact|compress|rescue|status|usage|help|fast|deep|approve|skill|scope)\b/i;
const EXPLICIT_SCOPE_CMD_RE = /^\s*\/scope\s+([a-zA-Z0-9_-]{2,40})\b/i;
const TRIVIAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|hola+|ok+|okay|yes|no|continue|go|test|ping|start|help|thanks|thank you|status|check)[!.?\s]*$/i;

export type ScopeSource = "explicit" | "workspace+prompt" | "workspace" | "prompt" | "ephemeral";

export interface ResolvedChatScope {
  scopeId: string;
  source: ScopeSource;
  workspaceRoot?: string;
  warning?: string;
}

/**
 * Returns the unified single source of truth for Silicon Harness state.
 * Respects `SILICON_HARNESS_HOME` (for isolated tests/CI) and defaults to `~/.silicon-harness`.
 * Performs an idempotent, per-file non-destructive copy of legacy `~/.harness-compact/{plans,memory}` if present.
 */
export function getStateRoot(): string {
  const envOverride = process.env.SILICON_HARNESS_HOME?.trim();
  if (envOverride) return path.resolve(envOverride);

  const unified = path.join(os.homedir(), ".silicon-harness");
  const legacy = path.join(os.homedir(), ".harness-compact");
  migrateLegacyStateIfNeeded(legacy, unified);
  return unified;
}

function copyDirIdempotent(src: string, dst: string): boolean {
  let hadError = false;
  try {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name);
      const d = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        if (!copyDirIdempotent(s, d)) hadError = true;
      } else if (entry.isFile() && !fs.existsSync(d)) {
        try {
          const tmp = path.join(dst, `.mig-${process.pid}-${Date.now()}-${entry.name}`);
          fs.copyFileSync(s, tmp);
          fs.renameSync(tmp, d);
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

export function migrateLegacyStateIfNeeded(legacyDir: string, unifiedDir: string): void {
  try {
    const sentinel = path.join(unifiedDir, ".migrated-from-legacy");
    if (fs.existsSync(sentinel) || !fs.existsSync(legacyDir)) return;
    fs.mkdirSync(unifiedDir, { recursive: true });
    let allOk = true;
    for (const sub of ["plans", "memory"]) {
      const src = path.join(legacyDir, sub);
      const dst = path.join(unifiedDir, sub);
      if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
        if (!copyDirIdempotent(src, dst)) allOk = false;
      }
    }
    if (allOk) {
      const tmp = path.join(unifiedDir, `.mig-sentinel-${process.pid}-${Date.now()}`);
      fs.writeFileSync(tmp, "migrated\n", "utf8");
      fs.renameSync(tmp, sentinel);
    }
  } catch {
    // Non-fatal
  }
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
 * Multi-signal per-conversation scope resolution:
 * 1. Latest explicit `/scope <name>` user message wins deterministically (immune to edits/compaction).
 * 2. Combines active `workingDirectory` (from `ctl.getWorkingDirectory()`) + first substantive user prompt
 *    (skipping trivial openers like "hi", "hello", "continue", "ok" so unrelated chats never collide).
 * 3. Falls back cleanly to `chat-ephemeral` with a visible warning if neither workspace nor substantive prompt exists.
 */
export function resolveChatScope(
  messages: WireMessage[],
  workingDirectory?: string,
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

  // 2. Find first substantive non-slash user prompt (skip trivial greetings)
  let substantivePrompt: string | undefined;
  for (const m of messages) {
    if (m.role !== "user") continue;
    const raw = (m.content ?? "").trim();
    if (!raw || SLASH_PREFIX_RE.test(raw)) continue;
    const norm = normalizePromptForScope(raw);
    if (!norm || norm.length < 16 || TRIVIAL_GREETING_RE.test(norm)) continue;
    substantivePrompt = norm;
    break;
  }

  if (cleanWs && substantivePrompt) {
    const digest = crypto
      .createHash("sha256")
      .update(`ws:${cleanWs}\nmsg:${substantivePrompt}`)
      .digest("hex")
      .slice(0, 12);
    return {
      scopeId: `chat-${digest}`,
      source: "workspace+prompt",
      workspaceRoot: cleanWs,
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

  if (substantivePrompt) {
    const digest = crypto
      .createHash("sha256")
      .update(`msg:${substantivePrompt}`)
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

export function computeChatScopeId(messages: WireMessage[], workingDirectory?: string): string {
  return resolveChatScope(messages, workingDirectory).scopeId;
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
