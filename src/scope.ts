import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";

const SLASH_PREFIX_RE = /^\s*\/(?:plan|learn|compact|compress|rescue|status|usage|help|fast|deep|approve|skill)\b/i;

/**
 * Returns the unified single source of truth for Silicon Harness state.
 * Respects `SILICON_HARNESS_HOME` (for isolated tests/CI) and defaults to `~/.silicon-harness`.
 * Performs a one-time, non-destructive copy of legacy `~/.harness-compact/{plans,memory}` if present.
 */
export function getStateRoot(): string {
  const envOverride = process.env.SILICON_HARNESS_HOME?.trim();
  if (envOverride) return path.resolve(envOverride);

  const unified = path.join(os.homedir(), ".silicon-harness");
  const legacy = path.join(os.homedir(), ".harness-compact");
  migrateLegacyStateIfNeeded(legacy, unified);
  return unified;
}

function copyDirNonDestructive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirNonDestructive(s, d);
    } else if (entry.isFile() && !fs.existsSync(d)) {
      fs.copyFileSync(s, d);
    }
  }
}

export function migrateLegacyStateIfNeeded(legacyDir: string, unifiedDir: string): void {
  try {
    const sentinel = path.join(unifiedDir, ".migrated-from-legacy");
    if (fs.existsSync(sentinel) || !fs.existsSync(legacyDir)) return;
    fs.mkdirSync(unifiedDir, { recursive: true });
    for (const sub of ["plans", "memory"]) {
      const src = path.join(legacyDir, sub);
      const dst = path.join(unifiedDir, sub);
      if (fs.existsSync(src) && fs.statSync(src).isDirectory() && !fs.existsSync(dst)) {
        copyDirNonDestructive(src, dst);
      }
    }
    fs.writeFileSync(sentinel, "migrated\n", "utf8");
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

/**
 * Computes a deterministic per-conversation scope fingerprint from the first non-slash user message.
 * - Isolates draft/approved plans, pending `/learn` proposals, and project rules per chat.
 * - Survives `/compact` and `/rescue` because both preserve the original user objective.
 */
export function computeChatScopeId(messages: WireMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const text = (m.content ?? "").trim();
    if (!text || SLASH_PREFIX_RE.test(text)) continue;
    const normalized = text
      .replace(/\[MODE:\s*FAST_EXEC[^\]]*\]/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 512);
    if (!normalized) continue;
    const digest = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
    return `chat-${digest}`;
  }
  return "default";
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
