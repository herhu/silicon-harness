import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import type { WireMessage } from "./fallback";
import { writeFileAtomic } from "./rustBridge";
import { getStateRoot, sanitizeScopeId } from "./scope";
import { isPathInJobLogs, isPathInToolResults } from "./toolStorage";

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

export interface PlanGuardOptions {
  workspaceRoot?: string;
  /** Plain comma-separated external MCP tool names opted in by the user (e.g., `r2_cmd, analyze_function`). */
  allowedMcpTools?: string[];
}

const PINNED_PLAN_HEADER_DRAFT = "[PINNED IMPLEMENTATION PLAN — DRAFT / READ-ONLY MODE]";
const PINNED_PLAN_HEADER_APPROVED = "[PINNED IMPLEMENTATION PLAN — APPROVED]";

export const PLAN_NATIVE_ALLOWLIST = new Set([
  "sh_read",
  "sh_grep",
  "sh_skill",
  "sh_job",
  "sh_web_search",
  "sh_web_fetch",
  "sh_tool_search",
]);

const MUTATING_TOOL_RE =
  /(?:^|[_.\-/])(exec|execute|bash|shell|terminal|run|cmd|command|write|edit|patch|delete|remove|rm|create|update|insert|drop|push|commit|deploy|install|uninstall|kill|stop|start|send|post|put|mutate|modify|apply|move|rename|mkdir|chmod|chown|set|add|trash|archive|upload|reset|format|eval|click|type|submit|reboot|power|curl|wget|http|https|fetch|browser|navigate|download)(?:$|[_.\-/])/i;

const SENSITIVE_PATH_RE =
  /(?:^|[/\\])(\.env(?:\.[^/\\]+)?|\.ssh(?:[/\\]|$)|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|\.aws(?:[/\\]|$)|\.kube[/\\]config|\.git-credentials|\.npmrc|\.netrc|[^/\\]+\.(?:pem|key|p12|pfx)|etc[/\\](?:shadow|passwd))(?:$|[/\\])/i;

const PATH_ARG_KEYS = new Set([
  "path",
  "cwd",
  "file",
  "filepath",
  "file_path",
  "dir",
  "directory",
  "root",
  "target",
  "source",
]);

function normalizeCamel(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

function getPlansDir(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  return sid === "default"
    ? path.join(getStateRoot(), "plans")
    : path.join(getStateRoot(), "scopes", sid, "plans");
}

function expandPath(raw: string, baseCwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? raw : path.resolve(baseCwd, raw);
}

export function parseAllowedMcpList(raw?: string): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Simple, fail-closed read-only `/plan` tool filter:
 * - Always allows native read-only tools (`sh_read`, `sh_grep`, `sh_skill`, `sh_job`).
 * - Allows any user-specified external MCP tool in `allowedMcpTools` (e.g., `r2_cmd`, `analyze_function`).
 * - Blocks everything else (including `sh_exec`, `sh_edit`, `sh_fs`, `terminal_execute`, etc.).
 */
export function filterReadOnlyTools(
  tools: Tool[],
  allowedMcpTools: string[] = [],
): { allowed: Tool[]; blockedNames: string[] } {
  const extraSet = new Set(allowedMcpTools.map((n) => n.toLowerCase()));
  const allowed: Tool[] = [];
  const blockedNames: string[] = [];

  for (const t of tools) {
    const name = t.name ?? "";
    const lower = name.toLowerCase();
    if (PLAN_NATIVE_ALLOWLIST.has(name) || extraSet.has(lower)) {
      allowed.push(t);
    } else {
      blockedNames.push(name || "unnamed_tool");
    }
  }
  return { allowed, blockedNames };
}

/**
 * Runtime argument guard for read-only `/plan` mode:
 * - Re-verifies allowlist
 * - Blocks `sh_job(action="kill")` (only `list`/`status`/`tail` allowed)
 * - Blocks sensitive credential files (`.env`, `.ssh`, `.aws`, `.pem`)
 * - Enforces workspace confinement when `workspaceRoot` is set
 */
export function evaluatePlanToolCallGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  options?: PlanGuardOptions,
): PlanGuardVerdict {
  const extraSet = new Set((options?.allowedMcpTools ?? []).map((n) => n.toLowerCase()));
  const allowedByName =
    PLAN_NATIVE_ALLOWLIST.has(toolName) || extraSet.has(toolName.toLowerCase());

  if (!allowedByName) {
    return {
      allowed: false,
      reason: `PLAN MODE: tool '${toolName}' is blocked (read-only mode; run /plan approve to unlock).`,
    };
  }

  if (toolName === "sh_job") {
    const action = String(args?.action ?? "").trim().toLowerCase();
    if (action !== "list" && action !== "status" && action !== "tail") {
      return {
        allowed: false,
        reason: `PLAN MODE: sh_job(action='${action}') is blocked. Only list/status/tail are allowed.`,
      };
    }
  }

  if (!PLAN_NATIVE_ALLOWLIST.has(toolName) && MUTATING_TOOL_RE.test(normalizeCamel(toolName))) {
    // User explicitly opted this tool in via `allowedMcpTools`; still allow unless sensitive path hit below
  }

  const wsRoot = options?.workspaceRoot?.trim() ? path.resolve(options.workspaceRoot.trim()) : undefined;
  const baseCwd =
    typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : wsRoot ?? process.cwd();

  for (const [key, val] of Object.entries(args ?? {})) {
    if (typeof val !== "string" || !val.trim()) continue;
    const lk = key.toLowerCase();
    if (SENSITIVE_PATH_RE.test(val)) {
      return {
        allowed: false,
        reason: `PLAN MODE: reading sensitive credential path '${val}' is blocked.`,
      };
    }
    if (PATH_ARG_KEYS.has(lk) && wsRoot) {
      const resolved = path.resolve(expandPath(val.trim(), baseCwd));
      let realTarget = resolved;
      let realWs = wsRoot;
      try {
        realWs = fs.realpathSync(wsRoot);
        realTarget = fs.realpathSync(resolved);
      } catch {
        // Use logical resolved path for non-existent paths
      }
      if (SENSITIVE_PATH_RE.test(realTarget)) {
        return {
          allowed: false,
          reason: `PLAN MODE: path '${val}' resolves to sensitive file '${realTarget}'.`,
        };
      }
      const allowToolResultsRead =
        (toolName === "sh_read" || toolName === "sh_grep") &&
        (isPathInToolResults(realTarget) || isPathInJobLogs(realTarget));
      if (!allowToolResultsRead && realTarget !== realWs && !realTarget.startsWith(realWs + path.sep)) {
        return {
          allowed: false,
          reason: `PLAN MODE: path '${val}' escapes workspace root (${realWs}).`,
        };
      }
    }
  }

  return { allowed: true };
}

export function loadActivePlan(scopeId?: string): PlanRecord | undefined {
  const dir = getPlansDir(scopeId);
  const metaPath = path.join(dir, "active-plan.json");
  try {
    if (!fs.existsSync(metaPath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as PlanRecord;
    if (!parsed.id || !parsed.markdown) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function slugifyGoal(goal: string): string {
  const s = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || "plan";
}

export function saveActivePlan(
  goal: string,
  markdown: string,
  status: PlanStatus = "draft",
  scopeId?: string,
  projectRoot?: string,
): PlanRecord {
  const dir = getPlansDir(scopeId);
  fs.mkdirSync(dir, { recursive: true });
  const existing = loadActivePlan(scopeId);
  const cleanGoal = goal.trim() || existing?.goal || "Implementation Plan";
  const sameGoal =
    Boolean(existing) &&
    existing!.goal.trim().toLowerCase() === cleanGoal.toLowerCase();
  const now = new Date().toISOString();
  const id = sameGoal ? existing!.id : `plan-${Date.now()}-${slugifyGoal(cleanGoal)}`;
  const mdPath = path.join(dir, `${id}.md`);
  const record: PlanRecord = {
    id,
    goal: cleanGoal,
    status,
    markdown: markdown.trim(),
    filePath: mdPath,
    createdAt: sameGoal ? existing!.createdAt : now,
    updatedAt: now,
    scopeId: sanitizeScopeId(scopeId),
  };
  writeFileAtomic(mdPath, `${record.markdown}\n`);
  if (projectRoot?.trim() && fs.existsSync(projectRoot)) {
    const mirrorPath = path.join(path.resolve(projectRoot), ".silicon", "plans", `${id}.md`);
    try {
      writeFileAtomic(mirrorPath, `${record.markdown}\n`);
    } catch {
      // Never block plan save if project dir is read-only
    }
  }
  writeFileAtomic(path.join(dir, "active-plan.json"), JSON.stringify(record, null, 2));
  return record;
}

export function approveActivePlan(scopeId?: string, projectRoot?: string): PlanRecord | undefined {
  const existing = loadActivePlan(scopeId);
  if (!existing) return undefined;
  return saveActivePlan(existing.goal, existing.markdown, "approved", scopeId, projectRoot);
}

export function clearActivePlan(scopeId?: string): boolean {
  const metaPath = path.join(getPlansDir(scopeId), "active-plan.json");
  if (!fs.existsSync(metaPath)) return false;
  try {
    fs.unlinkSync(metaPath);
    return true;
  } catch {
    return false;
  }
}

export function buildPlanGenerationInstruction(goal: string, allowedToolNames: string[]): string {
  const toolHint =
    allowedToolNames.length > 0
      ? `Read-only inspection tools available: ${allowedToolNames.join(", ")}.`
      : "No tools attached — draft the plan from conversation context.";
  return (
    `[SILICON /PLAN — READ-ONLY PLANNING MODE]\n` +
    `Goal: ${goal}\n` +
    `${toolHint}\n` +
    `Do NOT attempt to modify files or run mutating commands.\n` +
    `Output a clear, actionable Markdown implementation plan with:\n` +
    `## Goal\n## Files & Architecture\n## Ordered Execution Steps\n## Risks & Verification`
  );
}

export function injectPinnedPlan(messages: WireMessage[], plan?: PlanRecord): WireMessage[] {
  if (!plan?.markdown) return messages;
  const header = plan.status === "approved" ? PINNED_PLAN_HEADER_APPROVED : PINNED_PLAN_HEADER_DRAFT;
  const block = `${header}\nGoal: ${plan.goal}\n\n${plan.markdown}`;

  const out = messages.map((m) => ({ ...m }));
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    if (
      !out[sysIdx].content.includes(PINNED_PLAN_HEADER_DRAFT) &&
      !out[sysIdx].content.includes(PINNED_PLAN_HEADER_APPROVED)
    ) {
      out[sysIdx].content = `${out[sysIdx].content.trimEnd()}\n\n${block}`;
    }
  } else {
    out.unshift({ role: "system", content: block });
  }
  return out;
}
