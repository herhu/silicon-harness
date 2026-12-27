import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import {
  type SchemaPinnedEntry,
  classifyToolCapabilities,
  isNativeAuditedTool,
  matchesSchemaPin,
  parseSchemaPinnedAllowlist,
} from "./capabilities";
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
  capability?: string;
  reason?: string;
}

export interface PlanGuardOptions {
  workspaceRoot?: string;
  /** Schema-pinned external MCP entries `<name>@<12..64 hex>` */
  pinnedExternalTools?: SchemaPinnedEntry[];
  /** Map of connected tool name -> Tool object for schema-hash re-verification */
  toolRegistry?: Map<string, Tool>;
}

const PINNED_PLAN_HEADER_DRAFT = "[PINNED IMPLEMENTATION PLAN — DRAFT / READ-ONLY MODE]";
const PINNED_PLAN_HEADER_APPROVED = "[PINNED IMPLEMENTATION PLAN — APPROVED]";
const MAX_STATE_BYTES = 262_144;
export const MAX_PLAN_BYTES = 65_536;

export const PLAN_NATIVE_ALLOWLIST = new Set(["sh_read", "sh_grep", "sh_skill", "sh_job"]);

const MUTATING_TOOL_RE =
  /(?:^|[_.\-/])(exec|execute|bash|shell|terminal|run|cmd|command|write|edit|patch|delete|remove|rm|create|update|insert|drop|push|commit|deploy|install|uninstall|kill|stop|start|send|post|put|mutate|modify|apply|move|rename|mkdir|chmod|chown|set|add|trash|archive|upload|reset|format|eval|eval_js|click|type|submit|reboot|power|url|uri|web|webpage|page|site|feed|remote|http|https|curl|wget|net|network|socket|dns|webhook|api|endpoint|proxy|request|browser|navigate|download|fetch|query|lookup|scrape|crawl|graphql|rest|rpc|sql|db|database|mail|email|slack|cloud|bucket|s3)(?:$|[_.\-/])/i;

const READONLY_TOOL_RE =
  /(?:^|[_.\-/])(read|get|list|ls|find|search|grep|glob|job|skill|inspect|view|show|cat|stat|info|status|describe|analyze|disassemble|decompile|xref|xrefs|strings|symbols|functions|sections|headers|check|verify|diff|log|logs|decode|count|tree|outline|schema|version|help|dump|peek|ps)(?:$|[_.\-/])/i;

/**
 * Blocks ANY-length RFC 3986 URI scheme (1..infinity chars, with or without `//`,
 * including embedded after `=`, `,`, `;`, quotes, brackets, whitespace, or start)
 * AND protocol-relative hosts including dotless (`//localhost`, `x=//localhost`).
 */
const EXTERNAL_URL_RE =
  /(?:(?:^|[\s'"(\[{=,;:])\/\/[^\s/]+|(?:^|[\s'"(\[{=,;])[a-z][a-z0-9+.-]*:(?:\/\/|[^\s'"<>\\]+))/i;

const URL_EVASION_CHARS_RE =
  /[\x00-\x1F\x7F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function stripUrlEvasionChars(input: string): string {
  return input.replace(URL_EVASION_CHARS_RE, "");
}

function containsExternalUrl(raw: string, decoded: string): boolean {
  if (EXTERNAL_URL_RE.test(raw) || EXTERNAL_URL_RE.test(decoded)) {
    return true;
  }
  const strippedRaw = stripUrlEvasionChars(raw);
  const strippedDec = decodeFixpoint(stripUrlEvasionChars(decoded));
  const strippedDec2 = stripUrlEvasionChars(strippedDec);
  return (
    EXTERNAL_URL_RE.test(strippedRaw) ||
    EXTERNAL_URL_RE.test(strippedDec) ||
    EXTERNAL_URL_RE.test(strippedDec2)
  );
}

const SENSITIVE_PATH_RE =
  /(?:^|[/\\])(\.env(?:\.[^/\\]+)?|\.ssh(?:[/\\]|$)|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|\.aws(?:[/\\]|$)|\.kube[/\\]config|\.config[/\\]gcloud|\.docker[/\\]config\.json|\.lmstudio[/\\]credentials|\.git-credentials|\.pgpass|\.npmrc|\.netrc|\.pypirc|secrets?\.ya?ml|credentials\.json|keychain|[^/\\]+\.(?:pem|key|p12|pfx)|etc[/\\](?:shadow|passwd))(?:$|[/\\])/i;

const MUTATING_ACTION_RE =
  /(?:^|[_.\-/\s])(kill|terminate|stop|cancel|delete|remove|rm|write|edit|patch|create|update|set|put|post|send|upload|exec|execute|run|move|rename|copy|mkdir|chmod|chown|apply|mutate|drop|reset|clear|purge)(?:$|[_.\-/\s])/i;

const NETWORK_ARG_KEYS = new Set(["url", "uri", "endpoint", "webhook", "host", "proxy"]);
const ACTION_ARG_KEYS = new Set(["action", "op", "operation", "method", "mode"]);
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

function normalizeToolNameTokens(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

function decodeHtmlAndSlashes(input: string): string {
  return input
    .replace(/&colon;/gi, ":")
    .replace(/&#58;/g, ":")
    .replace(/&#x3a;/gi, ":")
    .replace(/&#47;/g, "/")
    .replace(/&#x2f;/gi, "/")
    .replace(/\\/g, "/");
}

function decodeFixpoint(input: string): string {
  let cur = decodeHtmlAndSlashes(input);
  for (let i = 0; i < 5; i++) {
    let pct = cur;
    try {
      pct = decodeURIComponent(cur);
    } catch {
      pct = cur.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
    const next = decodeHtmlAndSlashes(pct);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function isNameSafeIfPinned(rawName: string): boolean {
  const normalized = normalizeToolNameTokens(rawName);
  return READONLY_TOOL_RE.test(normalized) && !MUTATING_TOOL_RE.test(normalized);
}

function getPlansDir(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  if (sid === "default") {
    return path.join(getStateRoot(), "plans");
  }
  return path.join(getStateRoot(), "scopes", sid, "plans");
}

function readBoundedSync(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function canonicalizeBestEffort(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const suffix: string[] = [];
    let cur = path.resolve(p);
    for (let i = 0; i < 32; i++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      suffix.push(path.basename(cur));
      cur = parent;
      try {
        const base = fs.realpathSync(cur);
        return path.join(base, ...suffix.reverse());
      } catch {
        // Walk up
      }
    }
    return path.resolve(p);
  }
}

function expandTildePath(raw: string, baseCwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? raw : path.resolve(baseCwd, raw);
}

function isConfinedToDir(targetPath: string, baseDir: string): boolean {
  try {
    const canonBase = fs.realpathSync(baseDir);
    const canonTarget = fs.realpathSync(targetPath);
    return canonTarget === canonBase || canonTarget.startsWith(canonBase + path.sep);
  } catch {
    return false;
  }
}

export function parseAllowedMcpList(raw?: string): {
  pinned: SchemaPinnedEntry[];
  rejectedUnhashed: string[];
} {
  return parseSchemaPinnedAllowlist(raw);
}

/**
 * Layer 1 (Static Capability + Schema-Hash Gate):
 * - Allows ONLY our 4 audited native read-only tools (`sh_read`, `sh_grep`, `sh_skill`, `sh_job`)
 * - External MCP tools are allowed ONLY when pinned by `<name>@<sha256-prefix>` matching
 *   `computeToolSchemaHash(tool)` AND cleared by the acronym-aware denylist.
 * - Unknown tools fail closed.
 */
export function filterReadOnlyTools(
  tools: Tool[],
  pinnedExternalTools: SchemaPinnedEntry[] = [],
): {
  allowed: Tool[];
  blockedNames: string[];
} {
  const allowed: Tool[] = [];
  const blockedNames: string[] = [];

  for (const t of tools) {
    const rawName = t.name ?? "";
    if (PLAN_NATIVE_ALLOWLIST.has(rawName) && isNativeAuditedTool(t)) {
      allowed.push(t);
      continue;
    }
    if (
      pinnedExternalTools.length > 0 &&
      isNameSafeIfPinned(rawName) &&
      matchesSchemaPin(t, pinnedExternalTools).matched
    ) {
      allowed.push(t);
      continue;
    }
    blockedNames.push(rawName || "unnamed_tool");
  }
  return { allowed, blockedNames };
}

function collectKeyStringPairs(
  val: unknown,
  parentKey: string,
  out: Array<[string, string]>,
): void {
  if (typeof val === "string") {
    out.push([parentKey, val]);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectKeyStringPairs(item, parentKey, out);
    return;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      collectKeyStringPairs(v, k, out);
    }
  }
}

/**
 * Layer 2 (Runtime Argument + Realpath + Fail-Closed Workspace Guard):
 * - Re-verifies capability allowlist + schema-hash pin for external MCP tools
 * - Requires `workspaceRoot` for path-reading tools (`sh_read`, `sh_grep`); fails closed when absent!
 * - Blocks non-read-only actions on ANY `*job*` tool AND compound mutating actions on any tool
 * - Blocks protocol-relative (`//host`) & any-scheme URLs under ANY key after fixpoint decoding
 * - Resolves symlinks (`realpathSync`) and blocks sensitive credential paths & workspace escapes
 */
export function evaluatePlanToolCallGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  options?: PlanGuardOptions,
): PlanGuardVerdict {
  const registeredTool = options?.toolRegistry?.get(toolName);
  const isNativeAllowed =
    PLAN_NATIVE_ALLOWLIST.has(toolName) &&
    (registeredTool === undefined || isNativeAuditedTool(registeredTool));
  let capability = "unknown";

  if (isNativeAllowed) {
    capability =
      toolName === "sh_skill"
        ? "skill_read"
        : toolName === "sh_job"
          ? "process_control"
          : "read_workspace";
  } else {
    const pinned = options?.pinnedExternalTools ?? [];
    const schemaOk =
      registeredTool !== undefined &&
      isNameSafeIfPinned(toolName) &&
      matchesSchemaPin(registeredTool, pinned).matched;
    if (!schemaOk) {
      return {
        allowed: false,
        capability: "unknown",
        reason: `PLAN MODE: tool '${toolName}' is blocked (requires authenticated native capability or schema-hash pin '<name>@<sha256>').`,
      };
    }
    capability = classifyToolCapabilities(registeredTool).capabilities.join(",");
  }

  // Fail closed when workspaceRoot is absent for ALL path/external tools (only sh_skill & sh_job exempt)
  if (toolName !== "sh_skill" && toolName !== "sh_job" && !options?.workspaceRoot?.trim()) {
    return {
      allowed: false,
      capability,
      reason: `PLAN MODE: '${toolName}' requires an active Working Directory (workspaceRoot); failing closed when absent.`,
    };
  }

  const normalizedTokens = normalizeToolNameTokens(toolName)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const isJobTool =
    toolName === "sh_job" || normalizedTokens.includes("job") || normalizedTokens.includes("jobs");

  if (isJobTool) {
    const actionRaw = args?.action ?? args?.op;
    const action = typeof actionRaw === "string" ? actionRaw.trim().toLowerCase() : "";
    if (action !== "list" && action !== "status" && action !== "tail") {
      return {
        allowed: false,
        capability,
        reason: `PLAN MODE: ${toolName}(action='${action}') is blocked. Only list/status/tail are allowed.`,
      };
    }
  }

  const pairs: Array<[string, string]> = [];
  collectKeyStringPairs(args ?? {}, "", pairs);

  const canonWs = options?.workspaceRoot ? canonicalizeBestEffort(options.workspaceRoot) : undefined;
  const argCwd = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
  const baseCwd = argCwd ?? options?.workspaceRoot ?? process.cwd();

  for (const [key, val] of pairs) {
    const lk = key.toLowerCase();
    const trimmed = val.trim();
    const decoded = decodeFixpoint(val);
    const normAction = normalizeToolNameTokens(trimmed);

    if (ACTION_ARG_KEYS.has(lk) && MUTATING_ACTION_RE.test(normAction)) {
      return {
        allowed: false,
        capability,
        reason: `PLAN MODE: mutating parameter ${key}='${trimmed}' is blocked in read-only mode.`,
      };
    }

    if (NETWORK_ARG_KEYS.has(lk) && trimmed.length > 0) {
      return {
        allowed: false,
        capability,
        reason: `PLAN MODE: network parameter '${key}' is blocked to prevent egress.`,
      };
    }

    if (containsExternalUrl(val, decoded)) {
      return {
        allowed: false,
        capability,
        reason:
          "PLAN MODE: external, protocol-relative, or encoded URL argument blocked to prevent egress.",
      };
    }

    if (SENSITIVE_PATH_RE.test(val) || SENSITIVE_PATH_RE.test(decoded)) {
      return {
        allowed: false,
        capability,
        reason: `PLAN MODE: accessing sensitive credential/secret path '${val}' is blocked.`,
      };
    }

    if (PATH_ARG_KEYS.has(lk) && trimmed.length > 0) {
      const expanded = expandTildePath(trimmed, baseCwd);
      const resolved = canonicalizeBestEffort(expanded);
      if (SENSITIVE_PATH_RE.test(resolved)) {
        return {
          allowed: false,
          capability,
          reason: `PLAN MODE: symlink/resolved path '${trimmed}' targets sensitive path '${resolved}'.`,
        };
      }
      if (
        canonWs &&
        resolved !== canonWs &&
        !resolved.startsWith(canonWs + path.sep)
      ) {
        return {
          allowed: false,
          capability,
          reason: `PLAN MODE: path '${trimmed}' resolves outside active workspace (${canonWs}).`,
        };
      }
    }
  }

  return { allowed: true, capability };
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
    const rec = JSON.parse(readBoundedSync(activeFile, MAX_STATE_BYTES)) as PlanRecord;
    if (!rec || typeof rec.markdown !== "string") return undefined;
    if (rec.filePath && isConfinedToDir(rec.filePath, plansDir) && fs.existsSync(rec.filePath)) {
      const diskMd = readBoundedSync(rec.filePath, MAX_STATE_BYTES).trim();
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
  const cleanMd = markdown.trim();
  if (Buffer.byteLength(cleanMd, "utf8") > MAX_PLAN_BYTES) {
    throw new Error(`Plan exceeds quota (${MAX_PLAN_BYTES} bytes max).`);
  }
  const sid = sanitizeScopeId(scopeId);
  const plansDir = getPlansDir(sid);
  const activeFile = path.join(plansDir, "active-plan.json");
  fs.mkdirSync(plansDir, { recursive: true });
  const existing = loadActivePlan(sid);
  const nowIso = new Date().toISOString();
  const id = existing && existing.goal === goal ? existing.id : `${Date.now()}-${slugifyGoal(goal)}`;
  const filePath =
    existing && existing.goal === goal ? existing.filePath : path.join(plansDir, `${id}.md`);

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
      ? `Workspace-confined local read-only tools available: ${allowedToolNames.slice(0, 12).join(", ")}${allowedToolNames.length > 12 ? ` (+${allowedToolNames.length - 12} more)` : ""}. All mutating, shell, network-egress, secret-path, and outside-workspace calls are blocked and logged to the tamper-evident audit chain.`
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
