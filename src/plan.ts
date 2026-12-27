import * as fs from "node:fs";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import type { WireMessage } from "./fallback";
import { callRustDaemon, writeFileAtomic } from "./rustBridge";
import { getStateRoot, sanitizeScopeId } from "./scope";

export type PlanStatus = "draft" | "approved";

export interface PlanRecord {
  id: string;
  goal: string;
  status: PlanStatus;
  markdown: string;
  filePath: string;
  createdAt: string;
  updatedAt: string;
  scopeId?: string;
}

export interface PlanGuardVerdict {
  allowed: boolean;
  reason?: string;
}

const PINNED_PLAN_HEADER_DRAFT = "[PINNED IMPLEMENTATION PLAN — DRAFT / READ-ONLY MODE]";
const PINNED_PLAN_HEADER_APPROVED = "[PINNED IMPLEMENTATION PLAN — APPROVED]";

/**
 * Denylist covering mutating, shell, and network-egress tool verbs.
 */
const MUTATING_TOOL_RE =
  /(?:^|[_.\-/])(exec|execute|bash|shell|terminal|run|cmd|command|write|edit|patch|delete|remove|rm|create|update|insert|drop|push|commit|deploy|install|uninstall|kill|stop|start|send|post|put|mutate|modify|apply|move|rename|mkdir|chmod|chown|set|add|trash|archive|upload|reset|format|eval|eval_js|click|type|submit|reboot|power|url|web|http|https|curl|wget|net|socket|dns|webhook|api|request|browser|navigate|download|fetch|query|lookup)(?:$|[_.\-/])/i;

/**
 * Strictly local read-only inspection/analysis verbs allowed in `/plan` mode.
 */
const READONLY_TOOL_RE =
  /(?:^|[_.\-/])(read|get|list|ls|find|search|grep|glob|job|skill|inspect|view|show|cat|stat|info|status|describe|analyze|disassemble|decompile|xref|xrefs|strings|symbols|functions|sections|headers|check|verify|diff|log|logs|decode|count|tree|outline|schema|version|help|dump|peek|ps)(?:$|[_.\-/])/i;

const EXTERNAL_URL_RE = /\bhttps?:\/\//i;
const SENSITIVE_PATH_RE =
  /(?:^|[/\\])(\.env(?:\.[^/\\]+)?|\.ssh[/\\]?|id_rsa|id_ed25519|\.aws[/\\]credentials|\.lmstudio[/\\]credentials|\.npmrc|\.netrc|\.pypirc|secrets?\.ya?ml|credentials\.json)(?:$|[/\\])/i;

function normalizeToolNameTokens(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
}

function getPlansDir(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  if (sid === "default") {
    return path.join(getStateRoot(), "plans");
  }
  return path.join(getStateRoot(), "scopes", sid, "plans");
}

function isConfinedToDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir) + path.sep;
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase);
}

/**
 * Layer 1 (Static): Fail-closed read-only tool filter for `/plan` mode.
 * Blocks mutating, shell, network-egress (`get_url`, `read_url`, `search_web`, `http_*`), and unknown tools.
 */
export function filterReadOnlyTools(tools: Tool[]): {
  allowed: Tool[];
  blockedNames: string[];
} {
  const allowed: Tool[] = [];
  const blockedNames: string[] = [];

  for (const t of tools) {
    const rawName = t.name ?? "";
    const normalized = normalizeToolNameTokens(rawName);
    const isMutating = MUTATING_TOOL_RE.test(normalized);
    const isReadOnly = READONLY_TOOL_RE.test(normalized);
    if (isReadOnly && !isMutating) {
      allowed.push(t);
    } else {
      blockedNames.push(rawName || "unnamed_tool");
    }
  }
  return { allowed, blockedNames };
}

function collectStringArgs(val: unknown, out: string[]): void {
  if (typeof val === "string") {
    out.push(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectStringArgs(item, out);
    return;
  }
  if (val && typeof val === "object") {
    for (const v of Object.values(val as Record<string, unknown>)) {
      collectStringArgs(v, out);
    }
  }
}

/**
 * Layer 2 (Runtime Argument-Aware): Enforced via `source.act(..., { guardToolCall })` in `/plan` mode.
 * - Re-verifies static read-only allowlist/denylist
 * - Blocks `sh_job` unless `action` is strictly `list`, `status`, or `tail` (blocks `kill`)
 * - Blocks external `http://` / `https://` URLs in arguments (no network egress)
 * - Blocks reading sensitive credential/secret file paths (`.env`, `.ssh/`, `id_rsa`, `.aws/credentials`, etc.)
 */
export function evaluatePlanToolCallGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
): PlanGuardVerdict {
  const normalized = normalizeToolNameTokens(toolName);
  if (!READONLY_TOOL_RE.test(normalized) || MUTATING_TOOL_RE.test(normalized)) {
    return {
      allowed: false,
      reason: `PLAN MODE: tool '${toolName}' is blocked (not a verified local read-only tool).`,
    };
  }

  if (toolName === "sh_job") {
    const action = typeof args?.action === "string" ? args.action.toLowerCase() : "";
    if (action !== "list" && action !== "status" && action !== "tail") {
      return {
        allowed: false,
        reason: `PLAN MODE: sh_job(action='${action}') is blocked. Only list/status/tail are allowed.`,
      };
    }
  }

  const stringValues: string[] = [];
  collectStringArgs(args ?? {}, stringValues);
  for (const s of stringValues) {
    if (EXTERNAL_URL_RE.test(s)) {
      return {
        allowed: false,
        reason: "PLAN MODE: external URL argument blocked to prevent network egress.",
      };
    }
    if (SENSITIVE_PATH_RE.test(s)) {
      return {
        allowed: false,
        reason: `PLAN MODE: accessing sensitive credential/secret path '${s}' is blocked.`,
      };
    }
  }

  return { allowed: true };
}

function slugifyGoal(goal: string): string {
  const clean = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || "plan";
}

export function loadActivePlan(scopeId?: string): PlanRecord | undefined {
  const plansDir = getPlansDir(scopeId);
  const activeFile = path.join(plansDir, "active-plan.json");
  try {
    if (!fs.existsSync(activeFile)) return undefined;
    const rec = JSON.parse(fs.readFileSync(activeFile, "utf8")) as PlanRecord;
    if (!rec || typeof rec.markdown !== "string") return undefined;
    if (rec.filePath && isConfinedToDir(rec.filePath, plansDir) && fs.existsSync(rec.filePath)) {
      const diskMd = fs.readFileSync(rec.filePath, "utf8").trim();
      if (diskMd) rec.markdown = diskMd;
    }
    return rec;
  } catch {
    return undefined;
  }
}

export async function loadActivePlanAsync(scopeId?: string): Promise<PlanRecord | undefined> {
  const rustRes = await callRustDaemon<{ plan: PlanRecord | null }>({
    op: "plan_load",
    scope_id: sanitizeScopeId(scopeId),
  });
  if (rustRes) return rustRes.plan ?? undefined;
  return loadActivePlan(scopeId);
}

export function saveActivePlan(
  goal: string,
  markdown: string,
  status: PlanStatus = "draft",
  scopeId?: string,
): PlanRecord {
  const sid = sanitizeScopeId(scopeId);
  const plansDir = getPlansDir(sid);
  const activeFile = path.join(plansDir, "active-plan.json");
  fs.mkdirSync(plansDir, { recursive: true });
  const existing = loadActivePlan(sid);
  const nowIso = new Date().toISOString();
  const id = existing && existing.goal === goal ? existing.id : `${Date.now()}-${slugifyGoal(goal)}`;
  const filePath =
    existing && existing.goal === goal ? existing.filePath : path.join(plansDir, `${id}.md`);

  const cleanMd = markdown.trim();
  writeFileAtomic(filePath, `${cleanMd}\n`);

  const rec: PlanRecord = {
    id,
    goal,
    status,
    markdown: cleanMd,
    filePath,
    createdAt: existing && existing.goal === goal ? existing.createdAt : nowIso,
    updatedAt: nowIso,
    scopeId: sid,
  };
  writeFileAtomic(activeFile, JSON.stringify(rec, null, 2));
  return rec;
}

export async function saveActivePlanAsync(
  goal: string,
  markdown: string,
  status: PlanStatus = "draft",
  scopeId?: string,
): Promise<PlanRecord> {
  const sid = sanitizeScopeId(scopeId);
  const rustRes = await callRustDaemon<{ plan: PlanRecord }>({
    op: "plan_save",
    goal,
    markdown,
    status,
    scope_id: sid,
  });
  if (rustRes?.plan) return rustRes.plan;
  return saveActivePlan(goal, markdown, status, sid);
}

export function approveActivePlan(scopeId?: string): PlanRecord | undefined {
  const sid = sanitizeScopeId(scopeId);
  const rec = loadActivePlan(sid);
  if (!rec) return undefined;
  rec.status = "approved";
  rec.updatedAt = new Date().toISOString();
  writeFileAtomic(path.join(getPlansDir(sid), "active-plan.json"), JSON.stringify(rec, null, 2));
  return rec;
}

export async function approveActivePlanAsync(scopeId?: string): Promise<PlanRecord | undefined> {
  const sid = sanitizeScopeId(scopeId);
  const rustRes = await callRustDaemon<{ plan: PlanRecord | null }>({
    op: "plan_approve",
    scope_id: sid,
  });
  if (rustRes) return rustRes.plan ?? undefined;
  return approveActivePlan(sid);
}

export function clearActivePlan(scopeId?: string): boolean {
  const sid = sanitizeScopeId(scopeId);
  const activeFile = path.join(getPlansDir(sid), "active-plan.json");
  try {
    if (fs.existsSync(activeFile)) {
      fs.unlinkSync(activeFile);
      return true;
    }
  } catch {
    // Ignore
  }
  return false;
}

export async function clearActivePlanAsync(scopeId?: string): Promise<boolean> {
  const sid = sanitizeScopeId(scopeId);
  const rustRes = await callRustDaemon<{ cleared: boolean }>({
    op: "plan_clear",
    scope_id: sid,
  });
  if (rustRes) return Boolean(rustRes.cleared);
  return clearActivePlan(sid);
}

export function injectPinnedPlan(
  messages: WireMessage[],
  plan: PlanRecord | undefined,
): WireMessage[] {
  if (!plan || !plan.markdown.trim()) return messages;

  const header =
    plan.status === "approved" ? PINNED_PLAN_HEADER_APPROVED : PINNED_PLAN_HEADER_DRAFT;
  const directive =
    plan.status === "approved"
      ? "Follow this approved plan step-by-step and verify each milestone."
      : "READ-ONLY PLAN MODE IS ACTIVE. Do NOT claim to have modified files or executed commands. Refine the plan until the user runs /plan approve.";

  const pinnedBlock = `${header}\n${directive}\n\n${plan.markdown.trim()}`;

  const alreadyInjected = messages.some(
    (m) =>
      m.role === "system" &&
      (m.content.includes(PINNED_PLAN_HEADER_DRAFT) ||
        m.content.includes(PINNED_PLAN_HEADER_APPROVED)),
  );
  if (alreadyInjected) {
    return messages.map((m) => {
      if (
        m.role === "system" &&
        (m.content.includes(PINNED_PLAN_HEADER_DRAFT) ||
          m.content.includes(PINNED_PLAN_HEADER_APPROVED))
      ) {
        const markerIdx = Math.min(
          ...[
            m.content.indexOf(PINNED_PLAN_HEADER_DRAFT),
            m.content.indexOf(PINNED_PLAN_HEADER_APPROVED),
          ].filter((i) => i >= 0),
        );
        const prefix = m.content.slice(0, markerIdx).trimEnd();
        return {
          ...m,
          content: prefix ? `${prefix}\n\n${pinnedBlock}` : pinnedBlock,
        };
      }
      return m;
    });
  }

  if (messages.length > 0 && messages[0].role === "system") {
    return [
      {
        ...messages[0],
        content: `${messages[0].content.trimEnd()}\n\n${pinnedBlock}`,
      },
      ...messages.slice(1),
    ];
  }

  return [{ role: "system", content: pinnedBlock }, ...messages];
}

export function buildPlanGenerationInstruction(goal: string, allowedToolNames: string[]): string {
  const toolNote =
    allowedToolNames.length > 0
      ? `Local read-only inspection tools available if needed: ${allowedToolNames.slice(0, 12).join(", ")}${allowedToolNames.length > 12 ? ` (+${allowedToolNames.length - 12} more)` : ""}. All mutating, shell, network-egress, and credential-reading calls are blocked.`
      : "No mutating tools are available in Plan Mode. Produce the blueprint directly from conversation context.";

  const goalLine = goal.trim()
    ? `Target Goal: ${goal.trim()}`
    : "Target Goal: Plan the next implementation phase based on our conversation above.";

  return (
    `[SILICON PLAN MODE — READ-ONLY ARCHITECTURAL BLUEPRINT]\n` +
    `${goalLine}\n` +
    `${toolNote}\n\n` +
    `Produce a concise, actionable engineering implementation plan in Markdown using these exact sections:\n` +
    `## Goal\n` +
    `## Constraints & Trade-offs\n` +
    `## Ordered Execution Steps\n` +
    `(Use a numbered Markdown checklist: \`1. [ ] ...\`)\n` +
    `## Files & Tools Impacted\n` +
    `## Verification Plan\n` +
    `## Open Questions (omit if none)`
  );
}
