import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Tool } from "@lmstudio/sdk";
import { writeFileAtomic } from "./rustBridge";
import { getStateRoot } from "./scope";
import { extractToolSchemaInfo } from "./toolGateway";

const MAX_AUDITED_SCOPES = 32;

export function canonicalJsonStable(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === "object") {
      const src = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(src).sort()) {
        const val = src[k];
        if (val !== undefined) out[k] = normalize(val);
      }
      return out;
    }
    return v;
  };
  try {
    return JSON.stringify(normalize(value));
  } catch {
    return "{}";
  }
}

function sha16(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

/**
 * Deterministic tool ordering: native `sh_*` tools sorted alphabetically,
 * followed by external MCP tools sorted alphabetically. Prevents random
 * MCP server registration order from busting Metal KV caches.
 */
export function sortToolsDeterministically(tools: Tool[]): Tool[] {
  const cmp = (a: Tool, b: Tool): number => {
    const an = a.name ?? "";
    const bn = b.name ?? "";
    const lowerCmp = an.toLowerCase().localeCompare(bn.toLowerCase());
    return lowerCmp !== 0 ? lowerCmp : an.localeCompare(bn);
  };
  const native = tools.filter((t) => (t.name ?? "").startsWith("sh_")).sort(cmp);
  const external = tools.filter((t) => !(t.name ?? "").startsWith("sh_")).sort(cmp);
  return [...native, ...external];
}

export interface ToolFingerprint {
  toolsOrderHash: string;
  toolNames: string[];
  perToolHashes: Record<string, string>;
  estimatedSchemaTokens: number;
}

export function computeToolFingerprint(tools: Tool[]): ToolFingerprint {
  const perToolHashes: Record<string, string> = {};
  const toolNames: string[] = [];
  const orderParts: string[] = [];
  let totalJsonChars = 0;

  for (const t of tools) {
    const info = extractToolSchemaInfo(t);
    const canonical = canonicalJsonStable({
      name: info.name,
      description: info.description,
      parameters: info.parameters,
    });
    const h = sha16(canonical);
    perToolHashes[info.name] = h;
    toolNames.push(info.name);
    orderParts.push(`${info.name}:${h}`);
    totalJsonChars += canonical.length;
  }

  return {
    toolsOrderHash: sha16(orderParts.join("|")),
    toolNames,
    perToolHashes,
    estimatedSchemaTokens: totalJsonChars > 0 ? Math.ceil(totalJsonChars / 3.8) : 0,
  };
}

export function computeSystemPrefixHash(messages: Array<{ role: string; content: string }>): string {
  const sysText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n---\n");
  return sha16(sysText);
}

export type KvBreakReason =
  | "model_changed"
  | "system_prompt_changed"
  | "tools_added"
  | "tools_removed"
  | "tool_schema_mutated"
  | "tool_order_changed"
  | "history_or_slot_eviction"
  | "none";

export interface KvTurnSnapshot {
  modelId: string;
  systemPrefixHash: string;
  toolsOrderHash: string;
  toolNames: string[];
  perToolHashes: Record<string, string>;
  timestampMs: number;
}

export interface KvBreakDiagnosis {
  broke: boolean;
  reasons: KvBreakReason[];
  summary: string;
  addedTools: string[];
  removedTools: string[];
  mutatedTools: string[];
  effectiveKvPct?: number;
  evalTokens?: number;
  timestampMs: number;
}

interface PersistedKvScope {
  lastSnapshot: KvTurnSnapshot;
  lastDiagnosis: KvBreakDiagnosis;
}

function getKvAuditPath(): string {
  return path.join(getStateRoot(), "kv-audit.json");
}

function loadKvAuditMap(): Record<string, PersistedKvScope> {
  try {
    const p = getKvAuditPath();
    if (!fs.existsSync(p)) return {};
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, PersistedKvScope>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveKvAuditMap(map: Record<string, PersistedKvScope>): void {
  try {
    const entries = Object.entries(map).sort(
      (a, b) => (b[1]?.lastSnapshot?.timestampMs ?? 0) - (a[1]?.lastSnapshot?.timestampMs ?? 0),
    );
    const trimmed: Record<string, PersistedKvScope> = {};
    for (const [k, v] of entries.slice(0, MAX_AUDITED_SCOPES)) trimmed[k] = v;
    writeFileAtomic(getKvAuditPath(), JSON.stringify(trimmed));
  } catch {
    // Never break inference on audit write failures
  }
}

export function diagnoseKvTransition(
  prev: KvTurnSnapshot | undefined,
  curr: Omit<KvTurnSnapshot, "timestampMs">,
  telemetry?: { effectiveKvPct?: number; evalTokens?: number },
): KvBreakDiagnosis {
  const now = Date.now();
  if (!prev) {
    return {
      broke: false,
      reasons: ["none"],
      summary: "first turn (baseline recorded)",
      addedTools: [],
      removedTools: [],
      mutatedTools: [],
      effectiveKvPct: telemetry?.effectiveKvPct,
      evalTokens: telemetry?.evalTokens,
      timestampMs: now,
    };
  }

  const reasons: KvBreakReason[] = [];
  const addedTools: string[] = [];
  const removedTools: string[] = [];
  const mutatedTools: string[] = [];

  if (prev.modelId && curr.modelId && prev.modelId !== curr.modelId) {
    reasons.push("model_changed");
  }
  if (prev.systemPrefixHash !== curr.systemPrefixHash) {
    reasons.push("system_prompt_changed");
  }

  const prevSet = new Set(prev.toolNames);
  const currSet = new Set(curr.toolNames);
  for (const name of curr.toolNames) {
    if (!prevSet.has(name)) addedTools.push(name);
  }
  for (const name of prev.toolNames) {
    if (!currSet.has(name)) removedTools.push(name);
  }
  for (const name of curr.toolNames) {
    if (
      prevSet.has(name) &&
      prev.perToolHashes[name] !== undefined &&
      curr.perToolHashes[name] !== undefined &&
      prev.perToolHashes[name] !== curr.perToolHashes[name]
    ) {
      mutatedTools.push(name);
    }
  }

  if (addedTools.length > 0) reasons.push("tools_added");
  if (removedTools.length > 0) reasons.push("tools_removed");
  if (mutatedTools.length > 0) reasons.push("tool_schema_mutated");
  if (
    addedTools.length === 0 &&
    removedTools.length === 0 &&
    mutatedTools.length === 0 &&
    prev.toolsOrderHash !== curr.toolsOrderHash
  ) {
    reasons.push("tool_order_changed");
  }

  const telemetryDrop =
    telemetry?.effectiveKvPct !== undefined &&
    telemetry.effectiveKvPct < 85 &&
    (telemetry.evalTokens ?? 0) >= 1_500;
  if (reasons.length === 0 && telemetryDrop) {
    reasons.push("history_or_slot_eviction");
  }

  const broke = reasons.length > 0;
  if (!broke) {
    return {
      broke: false,
      reasons: ["none"],
      summary: "prefix & tool schemas bit-stable",
      addedTools,
      removedTools,
      mutatedTools,
      effectiveKvPct: telemetry?.effectiveKvPct,
      evalTokens: telemetry?.evalTokens,
      timestampMs: now,
    };
  }

  const parts: string[] = [];
  if (reasons.includes("model_changed")) parts.push("model changed");
  if (reasons.includes("system_prompt_changed")) parts.push("system prefix changed");
  if (addedTools.length > 0) parts.push(`+${addedTools.length} tool(s): ${addedTools.slice(0, 3).join(", ")}`);
  if (removedTools.length > 0) parts.push(`-${removedTools.length} tool(s): ${removedTools.slice(0, 3).join(", ")}`);
  if (mutatedTools.length > 0) parts.push(`schema mutated: ${mutatedTools.slice(0, 3).join(", ")}`);
  if (reasons.includes("tool_order_changed")) parts.push("tool order changed");
  if (reasons.includes("history_or_slot_eviction")) {
    parts.push(`slot/history miss (KV ~${telemetry?.effectiveKvPct}%, ${telemetry?.evalTokens?.toLocaleString()} eval tok)`);
  }

  return {
    broke: true,
    reasons,
    summary: parts.join(" · "),
    addedTools,
    removedTools,
    mutatedTools,
    effectiveKvPct: telemetry?.effectiveKvPct,
    evalTokens: telemetry?.evalTokens,
    timestampMs: now,
  };
}

export function recordAndDiagnoseKvTurn(
  scopeId: string,
  current: Omit<KvTurnSnapshot, "timestampMs">,
  telemetry?: { effectiveKvPct?: number; evalTokens?: number },
): KvBreakDiagnosis {
  const key = scopeId || "default";
  const map = loadKvAuditMap();
  const prev = map[key]?.lastSnapshot;
  const diagnosis = diagnoseKvTransition(prev, current, telemetry);
  map[key] = {
    lastSnapshot: { ...current, timestampMs: diagnosis.timestampMs },
    lastDiagnosis: diagnosis,
  };
  saveKvAuditMap(map);
  return diagnosis;
}

export function getLastKvDiagnosis(scopeId: string): KvBreakDiagnosis | undefined {
  const map = loadKvAuditMap();
  return map[scopeId || "default"]?.lastDiagnosis;
}
