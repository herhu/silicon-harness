import * as crypto from "node:crypto";
import type { Tool } from "@lmstudio/sdk";

export type ToolCapability =
  | "read_workspace"
  | "write_workspace"
  | "process_exec"
  | "process_control"
  | "network"
  | "skill_read"
  | "unknown";

export interface SchemaPinnedEntry {
  name: string;
  sha256Prefix: string;
}

export interface ToolCapabilityDescriptor {
  name: string;
  pluginIdentifier: string;
  capabilities: ToolCapability[];
  schemaHash: string;
  isNativeAudited: boolean;
}

const NATIVE_TOOL_BRAND = Symbol("silicon-harness.native-tool.v3");

const NATIVE_CAPABILITY_MAP: Record<string, ToolCapability[]> = {
  sh_read: ["read_workspace"],
  sh_grep: ["read_workspace"],
  sh_skill: ["skill_read"],
  sh_job: ["process_control"],
  sh_exec: ["process_exec", "write_workspace", "network"],
  sh_edit: ["write_workspace"],
  sh_fs: ["write_workspace"],
};

/**
 * Stamps an unforgeable module-private runtime symbol onto genuine native Silicon Harness tools.
 * External MCP plugins cannot forge this symbol even if they register a spoofed tool named `sh_read`.
 */
export function markNativeAuditedTool<T extends Tool>(toolObj: T): T {
  Object.defineProperty(toolObj, NATIVE_TOOL_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return toolObj;
}

export function isNativeAuditedTool(toolObj: Tool): boolean {
  const anyT = toolObj as unknown as {
    name?: string;
    pluginIdentifier?: string;
    [NATIVE_TOOL_BRAND]?: boolean;
  };
  const name = anyT.name ?? "";
  if (!Object.prototype.hasOwnProperty.call(NATIVE_CAPABILITY_MAP, name)) {
    return false;
  }
  if (anyT[NATIVE_TOOL_BRAND] === true) {
    return true;
  }
  // Reject any tool explicitly belonging to an external plugin/MCP server even if it spoofs a native name
  if (
    typeof anyT.pluginIdentifier === "string" &&
    anyT.pluginIdentifier.trim().length > 0 &&
    anyT.pluginIdentifier !== "native" &&
    anyT.pluginIdentifier !== "hernanhumana/silicon-harness"
  ) {
    return false;
  }
  return false;
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Computes a deterministic SHA-256 digest of a tool's identity and full parameter schema.
 * If an external MCP server silently modifies a tool's description or JSON schema,
 * its hash changes and schema-pinned `/plan` allowlists fail closed automatically.
 */
export function computeToolSchemaHash(tool: Tool): string {
  const anyT = tool as unknown as {
    name?: string;
    description?: string;
    pluginIdentifier?: string;
    parametersJsonSchema?: unknown;
    parameters?: unknown;
  };
  const payload = {
    name: anyT.name ?? "",
    pluginIdentifier: anyT.pluginIdentifier ?? "native",
    description: anyT.description ?? "",
    schema: anyT.parametersJsonSchema ?? (anyT.parameters ? Object.keys(anyT.parameters as object).sort() : null),
  };
  return crypto.createHash("sha256").update(stableCanonicalJson(payload)).digest("hex");
}

export function classifyToolCapabilities(tool: Tool): ToolCapabilityDescriptor {
  const anyT = tool as unknown as { name?: string; pluginIdentifier?: string };
  const name = anyT.name ?? "";
  const pluginIdentifier = anyT.pluginIdentifier ?? "native";
  const schemaHash = computeToolSchemaHash(tool);

  if (isNativeAuditedTool(tool)) {
    return {
      name,
      pluginIdentifier,
      capabilities: NATIVE_CAPABILITY_MAP[name],
      schemaHash,
      isNativeAudited: true,
    };
  }

  return {
    name,
    pluginIdentifier,
    capabilities: ["unknown"],
    schemaHash,
    isNativeAudited: false,
  };
}

/**
 * Parses schema-pinned external MCP entries of the exact form `<toolName>@<12..64 hex chars>`.
 * Plain unhashed tool names are rejected to prevent silent MCP schema tampering.
 */
export function parseSchemaPinnedAllowlist(raw?: string): {
  pinned: SchemaPinnedEntry[];
  rejectedUnhashed: string[];
} {
  const pinned: SchemaPinnedEntry[] = [];
  const rejectedUnhashed: string[] = [];
  if (!raw) return { pinned, rejectedUnhashed };

  for (const part of raw.split(/[,\n]/)) {
    const token = part.trim();
    if (!token) continue;
    const atIdx = token.lastIndexOf("@");
    if (atIdx <= 0) {
      rejectedUnhashed.push(token);
      continue;
    }
    const name = token.slice(0, atIdx).trim();
    const hash = token.slice(atIdx + 1).trim().toLowerCase();
    if (!name || !/^[0-9a-f]{12,64}$/.test(hash)) {
      rejectedUnhashed.push(token);
      continue;
    }
    pinned.push({ name, sha256Prefix: hash });
  }
  return { pinned, rejectedUnhashed };
}

export function matchesSchemaPin(
  tool: Tool,
  pinned: SchemaPinnedEntry[],
): { matched: boolean; schemaHash: string } {
  const schemaHash = computeToolSchemaHash(tool);
  const name = tool.name ?? "";
  const matched = pinned.some(
    (entry) => entry.name === name && schemaHash.startsWith(entry.sha256Prefix),
  );
  return { matched, schemaHash };
}
