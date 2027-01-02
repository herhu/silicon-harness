import { type Tool, tool } from "@lmstudio/sdk";
import { z } from "zod";
import { type PlanGuardOptions, evaluatePlanToolCallGuard } from "./plan";

export const DEFAULT_LAZY_MCP_THRESHOLD = 12;

export interface ToolSchemaInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  paramKeys: string[];
}

export interface DeferredSearchMatch {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  score: number;
}

export function summarizeZodSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return undefined;
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (!def) return undefined;
  const typeName = typeof def.typeName === "string" ? def.typeName : undefined;
  const desc = typeof def.description === "string" ? def.description : undefined;
  if (typeof def.shape === "function") {
    const shape = def.shape() as Record<string, unknown>;
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(shape)) props[k] = summarizeZodSchema(v);
    return { type: "object", description: desc, properties: props };
  }
  if (def.innerType) {
    const inner = summarizeZodSchema(def.innerType);
    return desc && inner && typeof inner === "object"
      ? { ...(inner as Record<string, unknown>), description: desc }
      : inner;
  }
  if (def.schema) return summarizeZodSchema(def.schema);
  if (Array.isArray(def.values)) return { type: "enum", enum: def.values, description: desc };
  if (def.type) return { type: "array", items: summarizeZodSchema(def.type), description: desc };
  return { type: typeName?.replace(/^Zod/, "").toLowerCase() ?? "any", description: desc };
}

export function extractToolSchemaInfo(t: Tool): ToolSchemaInfo {
  const raw = t as unknown as {
    name?: string;
    description?: string;
    parametersJsonSchema?: unknown;
    parametersSchema?: unknown;
  };
  const name = raw.name ?? "";
  const description = raw.description ?? "";
  const paramsRaw =
    raw.parametersJsonSchema !== undefined
      ? raw.parametersJsonSchema
      : summarizeZodSchema(raw.parametersSchema) ?? {};
  const parameters =
    paramsRaw && typeof paramsRaw === "object" && !Array.isArray(paramsRaw)
      ? (paramsRaw as Record<string, unknown>)
      : {};
  const props =
    parameters.properties && typeof parameters.properties === "object" && !Array.isArray(parameters.properties)
      ? Object.keys(parameters.properties as Record<string, unknown>)
      : [];
  return { name, description, parameters, paramKeys: props };
}

function tokenizeToolText(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? [];
  const out: string[] = [];
  for (const tok of raw) {
    if (tok.length <= 1) continue;
    out.push(tok);
    if (/[._-]/.test(tok)) {
      for (const part of tok.split(/[._-]+/)) {
        if (part.length >= 2) out.push(part);
      }
    }
  }
  return out;
}

function bm25Field(
  qTerms: string[],
  docTerms: string[],
  avgDl: number,
  idf: Map<string, number>,
): number {
  if (qTerms.length === 0 || docTerms.length === 0) return 0;
  const k1 = 1.2;
  const b = 0.75;
  const dl = docTerms.length;
  const norm = k1 * (1 - b + b * (dl / Math.max(1, avgDl)));
  const tfMap = new Map<string, number>();
  for (const t of docTerms) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
  const seen = new Set<string>();
  let score = 0;
  for (const q of qTerms) {
    if (seen.has(q)) continue;
    seen.add(q);
    const tf = tfMap.get(q) ?? 0;
    if (tf === 0) continue;
    const w = idf.get(q) ?? 1.0;
    score += w * ((tf * (k1 + 1)) / (tf + norm));
  }
  return score;
}

function buildIdf(qTerms: string[], docs: string[][]): Map<string, number> {
  const n = Math.max(1, docs.length);
  const out = new Map<string, number>();
  for (const q of qTerms) {
    if (out.has(q)) continue;
    let df = 0;
    for (const d of docs) if (d.includes(q)) df++;
    out.set(q, Math.max(0.15, Math.log((n - df + 0.5) / (df + 0.5) + 1)));
  }
  return out;
}

/**
 * Field-weighted Okapi BM25 search over deferred MCP tools (`3.0*name + 1.0*description + 0.8*paramKeys`),
 * plus direct `"select:<tool_name>"` lookup.
 */
export function searchDeferredTools(
  deferred: Tool[],
  query: string,
  maxResults = 5,
): { matches: DeferredSearchMatch[]; totalDeferred: number } {
  const trimmed = query.trim();
  const limit = Math.max(1, Math.min(10, maxResults));
  const infos = deferred.map(extractToolSchemaInfo);

  if (trimmed.toLowerCase().startsWith("select:")) {
    const target = trimmed.slice(7).trim().toLowerCase();
    const direct = infos
      .filter((info) => info.name.toLowerCase() === target)
      .slice(0, limit)
      .map((info) => ({
        name: info.name,
        description: info.description,
        parameters: info.parameters,
        score: 100,
      }));
    if (direct.length > 0) {
      return { matches: direct, totalDeferred: infos.length };
    }
  }

  const qTerms = tokenizeToolText(trimmed);
  if (qTerms.length === 0) {
    return {
      matches: infos.slice(0, limit).map((i) => ({
        name: i.name,
        description: i.description,
        parameters: i.parameters,
        score: 0,
      })),
      totalDeferred: infos.length,
    };
  }

  const nameDocs = infos.map((i) => tokenizeToolText(i.name));
  const descDocs = infos.map((i) => tokenizeToolText(i.description));
  const paramDocs = infos.map((i) => tokenizeToolText(i.paramKeys.join(" ")));

  const avgName = nameDocs.reduce((a, d) => a + d.length, 0) / Math.max(1, infos.length);
  const avgDesc = descDocs.reduce((a, d) => a + d.length, 0) / Math.max(1, infos.length);
  const avgParam = paramDocs.reduce((a, d) => a + d.length, 0) / Math.max(1, infos.length);

  const idfName = buildIdf(qTerms, nameDocs);
  const idfDesc = buildIdf(qTerms, descDocs);
  const idfParam = buildIdf(qTerms, paramDocs);

  const scored: DeferredSearchMatch[] = infos
    .map((info, idx) => {
      const sName = bm25Field(qTerms, nameDocs[idx], avgName, idfName);
      const sDesc = bm25Field(qTerms, descDocs[idx], avgDesc, idfDesc);
      const sParam = bm25Field(qTerms, paramDocs[idx], avgParam, idfParam);
      const exactBonus = info.name.toLowerCase().includes(trimmed.toLowerCase()) ? 1.5 : 0;
      const total = 3.0 * sName + 1.0 * sDesc + 0.8 * sParam + exactBonus;
      return {
        name: info.name,
        description: info.description,
        parameters: info.parameters,
        score: Math.round(total * 1000) / 1000,
      };
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);

  return { matches: scored, totalDeferred: infos.length };
}

export interface LazyProxyOptions {
  isReadOnlyPlanMode: boolean;
  planGuardOptions?: PlanGuardOptions;
}

/**
 * Builds the 2 static, KV-cache-frozen proxy tools (`sh_tool_search` + `sh_tool_call`)
 * that collapse 50–150+ MCP tool schemas (~15k tok) into ~350 fixed tokens.
 */
export function buildLazyMcpProxyTools(
  deferredMcpTools: Tool[],
  options: LazyProxyOptions,
): Tool[] {
  const exactMap = new Map<string, Tool>();
  const lowerMap = new Map<string, Tool>();
  for (const t of deferredMcpTools) {
    if (!t.name) continue;
    exactMap.set(t.name, t);
    lowerMap.set(t.name.toLowerCase(), t);
  }

  const shToolSearch = tool({
    name: "sh_tool_search",
    description:
      `Search ${deferredMcpTools.length} deferred external MCP tools by keyword (BM25) or "select:<exact_name>" ` +
      "to inspect their parameter schemas before calling them via sh_tool_call. Safe in /plan mode.",
    parameters: {
      query: z
        .string()
        .min(1)
        .describe('Keywords (e.g. "decompile android class") or "select:<tool_name>"'),
      max_results: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("Maximum tools to return (1-10, default 5)"),
    },
    implementation: async ({ query, max_results }) => {
      const res = searchDeferredTools(deferredMcpTools, query, max_results ?? 5);
      if (res.matches.length === 0) {
        return {
          ok: true,
          total_deferred: res.totalDeferred,
          matches: [],
          note: `No deferred MCP tool matched "${query}". Try broader keywords.`,
        };
      }
      return {
        ok: true,
        total_deferred: res.totalDeferred,
        matches: res.matches.map((m) => ({
          name: m.name,
          description: m.description,
          parameters: m.parameters,
        })),
      };
    },
  });

  const shToolCall = tool({
    name: "sh_tool_call",
    description:
      "Invoke a deferred external MCP tool discovered via sh_tool_search. " +
      "Enforces /plan read-only allowlists, secret redaction, and disk persistence for large outputs.",
    parameters: {
      tool_name: z.string().min(1).describe("Exact MCP tool name returned by sh_tool_search"),
      arguments: z
        .record(z.unknown())
        .optional()
        .describe("JSON arguments object matching the tool's schema"),
    },
    implementation: async (params, ctx) => {
      const targetName = params.tool_name.trim();
      const targetArgs = params.arguments ?? {};

      if (options.isReadOnlyPlanMode) {
        const verdict = evaluatePlanToolCallGuard(
          targetName,
          targetArgs,
          options.planGuardOptions,
        );
        if (!verdict.allowed) {
          return { ok: false, error: verdict.reason ?? `PLAN MODE: '${targetName}' is blocked.` };
        }
      }

      const target = exactMap.get(targetName) ?? lowerMap.get(targetName.toLowerCase());
      if (!target) {
        const suggestions = searchDeferredTools(deferredMcpTools, targetName, 3).matches.map(
          (m) => m.name,
        );
        return {
          ok: false,
          error: `Unknown deferred MCP tool '${targetName}'.${suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : " Use sh_tool_search first."}`,
        };
      }

      const anyTool = target as unknown as {
        implementation?: (args: Record<string, unknown>, c: unknown) => Promise<unknown> | unknown;
      };
      if (typeof anyTool.implementation !== "function") {
        return { ok: false, error: `Tool '${targetName}' has no callable implementation.` };
      }
      return anyTool.implementation(targetArgs, ctx);
    },
  });

  const hasOptedInMcp = (options.planGuardOptions?.allowedMcpTools?.length ?? 0) > 0;
  if (options.isReadOnlyPlanMode && !hasOptedInMcp) {
    return [shToolSearch];
  }
  return [shToolSearch, shToolCall];
}

export interface LazyGatewayResult {
  activeTools: Tool[];
  deferredCount: number;
  gatewayActive: boolean;
  deferredToolNames: string[];
}

export function applyLazyMcpGateway(
  nativeTools: Tool[],
  mcpTools: Tool[],
  options: {
    enabled: boolean;
    threshold?: number;
    isReadOnlyPlanMode: boolean;
    planGuardOptions?: PlanGuardOptions;
  },
): LazyGatewayResult {
  const threshold = options.threshold ?? DEFAULT_LAZY_MCP_THRESHOLD;
  if (!options.enabled || mcpTools.length <= threshold) {
    return {
      activeTools: [...nativeTools, ...mcpTools],
      deferredCount: 0,
      gatewayActive: false,
      deferredToolNames: [],
    };
  }
  const proxyTools = buildLazyMcpProxyTools(mcpTools, {
    isReadOnlyPlanMode: options.isReadOnlyPlanMode,
    planGuardOptions: options.planGuardOptions,
  });
  return {
    activeTools: [...nativeTools, ...proxyTools],
    deferredCount: mcpTools.length,
    gatewayActive: true,
    deferredToolNames: mcpTools.map((t) => t.name).filter((n): n is string => Boolean(n)),
  };
}
