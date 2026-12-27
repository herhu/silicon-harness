import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import type { WireMessage } from "./fallback";

import { callRustRpcSync, writeFileAtomic } from "./rustBridge";

export type PlanStatus = "draft" | "approved";

export interface PlanRecord {
  id: string;
  goal: string;
  status: PlanStatus;
  markdown: string;
  filePath: string;
  createdAt: string;
  updatedAt: string;
}

const PLANS_DIR = path.join(os.homedir(), ".silicon-harness", "plans");
const ACTIVE_PLAN_FILE = path.join(PLANS_DIR, "active-plan.json");

const PINNED_PLAN_HEADER_DRAFT = "[PINNED IMPLEMENTATION PLAN — DRAFT / READ-ONLY MODE]";
const PINNED_PLAN_HEADER_APPROVED = "[PINNED IMPLEMENTATION PLAN — APPROVED]";

const MUTATING_TOOL_RE =
  /(?:^|[_.\-/])(exec|execute|bash|shell|terminal|run|cmd|command|write|edit|patch|delete|remove|rm|create|update|insert|drop|push|commit|deploy|install|uninstall|kill|stop|start|send|post|put|mutate|modify|apply|move|rename|mkdir|chmod|chown|set|add|trash|archive|upload|reset|format|eval|eval_js|click|type|submit|reboot|power)(?:$|[_.\-/])/i;

const READONLY_TOOL_RE =
  /(?:^|[_.\-/])(read|get|list|ls|find|search|grep|glob|job|inspect|view|show|cat|stat|info|status|describe|analyze|disassemble|decompile|xref|xrefs|strings|symbols|functions|sections|headers|check|verify|diff|log|logs|decode|count|tree|outline|schema|version|help|dump|peek|ps)(?:$|[_.\-/])/i;

function normalizeToolNameTokens(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
}

function isConfinedToDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir) + path.sep;
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase);
}

/**
 * Fail-closed read-only tool filter for /plan mode.
 */
export function filterReadOnlyTools(tools: Tool[]): {
  allowed: Tool[];
  blockedNames: string[];
} {
  // Prefer Pure Rust Rattle-contract tool gate when binary is present
  const names = tools.map((t) => t.name ?? "unnamed_tool");
  const rustRes = callRustRpcSync<{ allowed: string[]; blocked: string[] }>({
    op: "gate_tools",
    tool_names: names,
  });
  if (rustRes && Array.isArray(rustRes.allowed)) {
    const allowSet = new Set(rustRes.allowed);
    return {
      allowed: tools.filter((t) => allowSet.has(t.name ?? "unnamed_tool")),
      blockedNames: rustRes.blocked ?? [],
    };
  }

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

function slugifyGoal(goal: string): string {
  const clean = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || "plan";
}

export function loadActivePlan(): PlanRecord | undefined {
  const rustRes = callRustRpcSync<{ plan: PlanRecord | null }>({ op: "plan_load" });
  if (rustRes) return rustRes.plan ?? undefined;
  try {
    if (!fs.existsSync(ACTIVE_PLAN_FILE)) return undefined;
    const rec = JSON.parse(fs.readFileSync(ACTIVE_PLAN_FILE, "utf8")) as PlanRecord;
    if (!rec || typeof rec.markdown !== "string") return undefined;
    if (
      rec.filePath &&
      isConfinedToDir(rec.filePath, PLANS_DIR) &&
      fs.existsSync(rec.filePath)
    ) {
      const diskMd = fs.readFileSync(rec.filePath, "utf8").trim();
      if (diskMd) rec.markdown = diskMd;
    }
    return rec;
  } catch {
    return undefined;
  }
}

export function saveActivePlan(goal: string, markdown: string, status: PlanStatus = "draft"): PlanRecord {
  const rustRes = callRustRpcSync<{ plan: PlanRecord }>({
    op: "plan_save",
    goal,
    markdown,
    status,
  });
  if (rustRes?.plan) return rustRes.plan;

  fs.mkdirSync(PLANS_DIR, { recursive: true });
  const existing = loadActivePlan();
  const nowIso = new Date().toISOString();
  const id = existing && existing.goal === goal ? existing.id : `${Date.now()}-${slugifyGoal(goal)}`;
  const filePath = existing && existing.goal === goal ? existing.filePath : path.join(PLANS_DIR, `${id}.md`);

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
  };
  writeFileAtomic(ACTIVE_PLAN_FILE, JSON.stringify(rec, null, 2));
  return rec;
}

export function approveActivePlan(): PlanRecord | undefined {
  const rustRes = callRustRpcSync<{ plan: PlanRecord | null }>({ op: "plan_approve" });
  if (rustRes) return rustRes.plan ?? undefined;

  const rec = loadActivePlan();
  if (!rec) return undefined;
  rec.status = "approved";
  rec.updatedAt = new Date().toISOString();
  writeFileAtomic(ACTIVE_PLAN_FILE, JSON.stringify(rec, null, 2));
  return rec;
}

export function clearActivePlan(): boolean {
  const rustRes = callRustRpcSync<{ cleared: boolean }>({ op: "plan_clear" });
  if (rustRes) return Boolean(rustRes.cleared);

  try {
    if (fs.existsSync(ACTIVE_PLAN_FILE)) {
      fs.unlinkSync(ACTIVE_PLAN_FILE);
      return true;
    }
  } catch {
    // Ignore
  }
  return false;
}

export function injectPinnedPlan(messages: WireMessage[], plan: PlanRecord | undefined): WireMessage[] {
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
      ? `Read-only inspection tools available if needed: ${allowedToolNames.slice(0, 12).join(", ")}${allowedToolNames.length > 12 ? ` (+${allowedToolNames.length - 12} more)` : ""}. All mutating/shell tools are physically disabled.`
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
