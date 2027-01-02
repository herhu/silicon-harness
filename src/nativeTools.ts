import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { type Tool, tool } from "@lmstudio/sdk";
import { z } from "zod";
import { listLearnedSkills, readLearnedSkill } from "./learn";
import { assertPathInSandbox, listProjectSkills, readProjectSkill } from "./project";
import { callRustDaemon, hasRustEngine } from "./rustBridge";

export interface NativeToolsOptions {
  defaultCwd?: string;
  scopeId?: string;
  sandboxRoot?: string;
  projectRoot?: string;
  enableWebTools?: boolean;
  webSearchProvider?: string;
  webSearchApiKey?: string;
  searxngUrl?: string;
}

const MAX_FALLBACK_READ_CHARS = 16_000;

function expandPath(raw: string, baseCwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? raw : path.resolve(baseCwd, raw);
}

async function streamReadFileLinesFallback(
  filePath: string,
  offset: number,
  limit: number,
): Promise<string> {
  const maxLines = Math.max(1, Math.min(800, limit));
  const startLine = Math.max(0, offset);
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const collected: string[] = [];
  let charCount = 0;
  let lineIdx = 0;
  let truncated = false;

  try {
    for await (const line of rl) {
      if (lineIdx < startLine) {
        lineIdx++;
        continue;
      }
      if (collected.length >= maxLines) break;
      const formatted = `${String(lineIdx + 1).padStart(4)}: ${line}`;
      if (charCount + formatted.length > MAX_FALLBACK_READ_CHARS) {
        collected.push(formatted.slice(0, Math.max(0, MAX_FALLBACK_READ_CHARS - charCount)));
        truncated = true;
        break;
      }
      collected.push(formatted);
      charCount += formatted.length + 1;
      lineIdx++;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const out = collected.join("\n");
  return truncated
    ? `${out}\n...[output truncated at ${MAX_FALLBACK_READ_CHARS} chars to protect local KV cache]`
    : out;
}

async function requireRustOrFallback<T>(
  rpcPayload: Record<string, unknown>,
  fallbackFn: () => Promise<T> | T,
): Promise<T> {
  if (hasRustEngine()) {
    const res = await callRustDaemon<T>(rpcPayload);
    if (res !== null) return res;
  }
  return fallbackFn();
}

/**
 * 9 lean, Pure-Rust-backed native harness tools running over the persistent Tokio daemon:
 * - `sh_exec`: Process-group isolated shell execution with auto-backgrounding past 20s
 * - `sh_job`: Status, tail, list, or kill background jobs by PGID
 * - `sh_read`: Streaming line-range file reader + directory listing (safe on multi-GB files in both Rust & TS)
 * - `sh_grep`: Parallel `.gitignore`-aware regex content search
 * - `sh_edit`: FuzzyCascade 9-stage code editor or atomic file write
 * - `sh_fs`: Safe mkdir / move / copy / delete with root hardline protection
 * - `sh_skill`: On-demand scoped + global learned skill body loader (16 KB bounded, symlink-confined)
 * - `sh_web_search`: Tiered web search with URL canonicalization, host diversity & BM25+RRF reranking
 * - `sh_web_fetch`: SSRF+DNS-pinned fetch with Readability HTML→Markdown, 30-min cache & `focus` extraction
 */
export function buildNativeWorkspaceTools(options: NativeToolsOptions = {}): Tool[] {
  const defaultCwd = options.defaultCwd?.trim() || undefined;
  const scopeId = options.scopeId;

  const shExec = tool({
    name: "sh_exec",
    description:
      "Run a shell command in its own process group (guarded by the 12-pattern Hardline Safety Floor). " +
      "Commands running longer than wait_ms (default 20000ms) automatically promote to a background job_id so LM Studio never hits 60s MCP timeouts.",
    parameters: {
      command: z.string().min(1).describe("Shell command to execute"),
      cwd: z.string().optional().describe("Optional working directory for this call"),
      wait_ms: z
        .number()
        .int()
        .min(1000)
        .max(45000)
        .optional()
        .describe("Max ms to wait inline before auto-backgrounding (default 20000, max 45000)"),
      login_shell: z
        .boolean()
        .optional()
        .describe("Set true only if the command needs ~/.zshrc aliases/functions (default false)"),
    },
    implementation: async ({ command, cwd, wait_ms, login_shell }) => {
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_exec",
        command,
        cwd: cwd ?? defaultCwd,
        wait_ms,
        login_shell: Boolean(login_shell),
      });
      if (res) return res;
      return {
        error:
          "Rust silicon-harness binary not found at ~/.silicon-harness/bin/silicon-harness. Run `bash scripts/install-rust-engine.sh` (prebuilt, no Cargo needed), build from source (`cd rust && cargo build --release --bin silicon-harness`), or set SILICON_HARNESS_BIN.",
      };
    },
  });

  const shJob = tool({
    name: "sh_job",
    description:
      "Inspect, tail logs, list, or kill (entire process group) background shell jobs started by sh_exec.",
    parameters: {
      action: z.enum(["status", "tail", "list", "kill"]).describe("Job action"),
      job_id: z.string().optional().describe("Target job_id (required for status/tail/kill)"),
      tail_chars: z
        .number()
        .int()
        .min(500)
        .max(16000)
        .optional()
        .describe("Max trailing log characters to return (default 6000)"),
    },
    implementation: async ({ action, job_id, tail_chars }) => {
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_job",
        action,
        job_id,
        tail_chars,
      });
      return res ?? { error: "Verified Rust silicon-harness daemon unavailable." };
    },
  });

  const shRead = tool({
    name: "sh_read",
    description:
      "Stream-read a line range from a file (safe on multi-GB files) or list a directory.",
    parameters: {
      path: z.string().min(1).describe("File or directory path (supports ~ and relative paths)"),
      cwd: z.string().optional().describe("Base directory for relative paths"),
      offset: z.number().int().min(0).optional().describe("0-based starting line (default 0)"),
      limit: z.number().int().min(1).max(800).optional().describe("Max lines to read (default 200)"),
      list_dir: z.boolean().optional().describe("Force directory listing mode"),
      show_hidden: z.boolean().optional().describe("Include dot-files when listing a directory"),
    },
    implementation: async ({ path: targetPath, cwd, offset, limit, list_dir, show_hidden }) => {
      const effectiveCwd = cwd ?? defaultCwd;
      return requireRustOrFallback(
        {
          op: "tool_read",
          path: targetPath,
          cwd: effectiveCwd,
          offset,
          limit,
          list_dir: Boolean(list_dir),
          show_hidden: Boolean(show_hidden),
        },
        async () => {
          const resolved = expandPath(targetPath, effectiveCwd ?? process.cwd());
          if (list_dir || fs.statSync(resolved).isDirectory()) {
            return {
              path: resolved,
              entries: fs.readdirSync(resolved).filter((n) => show_hidden || !n.startsWith(".")),
            };
          }
          const content = await streamReadFileLinesFallback(resolved, offset ?? 0, limit ?? 200);
          return { path: resolved, content };
        },
      );
    },
  });

  const shGrep = tool({
    name: "sh_grep",
    description:
      "Multi-core .gitignore-aware regex content search across files (replaces slow shell grep -rn).",
    parameters: {
      pattern: z.string().min(1).describe("Regular expression pattern to search for"),
      path: z.string().optional().describe("Root file or directory to search (default '.')"),
      cwd: z.string().optional().describe("Base directory for relative paths"),
      max_results: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Max matching lines to return (default 50)"),
    },
    implementation: async ({ pattern, path: searchPath, cwd, max_results }) => {
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_grep",
        pattern,
        path: searchPath,
        cwd: cwd ?? defaultCwd,
        max_results,
      });
      return res ?? { error: "Verified Rust silicon-harness daemon unavailable." };
    },
  });

  const shEdit = tool({
    name: "sh_edit",
    description:
      "Edit an existing file using 9-stage FuzzyCascade (handles indentation/whitespace drift) OR write a full file with write_content.",
    parameters: {
      path: z.string().min(1).describe("Target file path"),
      cwd: z.string().optional().describe("Base directory for relative paths"),
      old_string: z.string().optional().describe("Snippet to replace (FuzzyCascade)"),
      new_string: z.string().optional().describe("Replacement snippet"),
      write_content: z
        .string()
        .optional()
        .describe("If set, creates or overwrites the entire file with this content"),
    },
    implementation: async ({ path: targetPath, cwd, old_string, new_string, write_content }) => {
      if (options.sandboxRoot) {
        const check = assertPathInSandbox(targetPath, options.sandboxRoot, cwd ?? defaultCwd);
        if (!check.ok) return { ok: false, error: check.error };
      }
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_edit",
        path: targetPath,
        cwd: cwd ?? defaultCwd,
        old_string,
        new_string,
        write_content,
      });
      return res ?? { error: "Verified Rust silicon-harness daemon unavailable." };
    },
  });

  const shFs = tool({
    name: "sh_fs",
    description: "Safe filesystem operations: mkdir, move, copy, or delete (with root protection).",
    parameters: {
      action: z.enum(["mkdir", "move", "copy", "delete"]).describe("Filesystem operation"),
      source: z.string().min(1).describe("Source or target path"),
      destination: z.string().optional().describe("Destination path (for move/copy)"),
      cwd: z.string().optional().describe("Base directory for relative paths"),
      overwrite: z.boolean().optional().describe("Overwrite if destination exists"),
      recursive: z.boolean().optional().describe("Recursive delete for directories (default true)"),
    },
    implementation: async ({ action, source, destination, cwd, overwrite, recursive }) => {
      if (options.sandboxRoot) {
        const srcCheck = assertPathInSandbox(source, options.sandboxRoot, cwd ?? defaultCwd);
        if (!srcCheck.ok) return { ok: false, error: srcCheck.error };
        if (destination) {
          const dstCheck = assertPathInSandbox(destination, options.sandboxRoot, cwd ?? defaultCwd);
          if (!dstCheck.ok) return { ok: false, error: dstCheck.error };
        }
      }
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_fs",
        action,
        source,
        destination,
        cwd: cwd ?? defaultCwd,
        overwrite: Boolean(overwrite),
        recursive: recursive ?? true,
      });
      return res ?? { error: "Verified Rust silicon-harness daemon unavailable." };
    },
  });

  const shSkill = tool({
    name: "sh_skill",
    description:
      "List available learned skills (scoped + global) or load the bounded Markdown procedure body of a learned skill on demand (read-only safe, permitted in /plan mode).",
    parameters: {
      action: z.enum(["list", "read"]).describe("List learned skills or read a skill body"),
      name: z.string().optional().describe("Skill name/slug to load (required when action='read')"),
    },
    implementation: async ({ action, name }) => {
      if (action === "list") {
        const projSkills = listProjectSkills(options.projectRoot).map((s) => ({
          ...s,
          scope: "project" as const,
        }));
        const learned = listLearnedSkills(scopeId);
        const seen = new Set(projSkills.map((s) => s.slug));
        return {
          skills: [...projSkills, ...learned.filter((s) => !seen.has(s.slug))],
        };
      }
      if (!name?.trim()) {
        return { ok: false, error: "Skill 'name' is required when action='read'." };
      }
      const projRead = readProjectSkill(name.trim(), options.projectRoot);
      if (projRead.ok) return projRead;
      return readLearnedSkill(name.trim(), scopeId);
    },
  });

  const tools: Tool[] = [shExec, shJob, shRead, shGrep, shEdit, shFs, shSkill];

  if (options.enableWebTools !== false) {
    const shWebSearch = tool({
      name: "sh_web_search",
      description:
        "Search the live web using tiered providers (Brave/Tavily/SearXNG or zero-key DuckDuckGo) " +
        "with URL canonicalization, host diversity, and BM25+RRF reranking. Read-only & allowed in /plan mode.",
      parameters: {
        query: z.string().min(1).describe("Search query (local secrets are blocked before egress)"),
        max_results: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("Maximum results to return (1-10, default 5)"),
        domains: z
          .array(z.string())
          .optional()
          .describe("Optional domain allowlist (e.g., ['docs.rs', 'github.com'])"),
        provider: z
          .enum(["auto", "duckduckgo", "brave", "tavily", "searxng"])
          .optional()
          .describe("Override configured search provider (default 'auto')"),
      },
      implementation: async ({ query, max_results, domains, provider }) => {
        const res = await callRustDaemon<{
          ok?: boolean;
          formatted?: string;
          error?: string;
        }>({
          op: "tool_web_search",
          query,
          max_results,
          domains,
          provider: provider ?? (options.webSearchProvider?.trim() || "auto"),
          api_key: options.webSearchApiKey?.trim() || undefined,
          searxng_url: options.searxngUrl?.trim() || undefined,
        });
        if (!res) {
          return { ok: false, error: "Verified Rust silicon-harness daemon unavailable." };
        }
        return res.ok ? (res.formatted ?? res) : { ok: false, error: res.error ?? "Web search failed." };
      },
    });

    const shWebFetch = tool({
      name: "sh_web_fetch",
      description:
        "Fetch a public http/https URL with SSRF+DNS pinning, Readability HTML-to-Markdown conversion, " +
        "30-min cache, and optional heading-aware BM25 `focus` extraction (<1ms on cached follow-ups). Allowed in /plan mode.",
      parameters: {
        url: z.string().min(1).describe("Public http:// or https:// URL to fetch"),
        focus: z
          .string()
          .optional()
          .describe("Optional topic/heading to extract relevant sections from cached Markdown"),
        max_chars: z
          .number()
          .int()
          .min(500)
          .max(16000)
          .optional()
          .describe("Maximum returned characters (500-16000, default 8000)"),
      },
      implementation: async ({ url, focus, max_chars }) => {
        const res = await callRustDaemon<{
          ok?: boolean;
          content?: string;
          error?: string;
        }>({
          op: "tool_web_fetch",
          url,
          focus,
          max_chars,
        });
        if (!res) {
          return { ok: false, error: "Verified Rust silicon-harness daemon unavailable." };
        }
        return res.ok ? (res.content ?? res) : { ok: false, error: res.error ?? "Web fetch failed." };
      },
    });

    tools.push(shWebSearch, shWebFetch);
  }

  return tools;
}
