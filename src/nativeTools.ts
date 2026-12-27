import * as fs from "node:fs";
import * as path from "node:path";
import { type Tool, tool } from "@lmstudio/sdk";
import { z } from "zod";
import { listLearnedSkills, readLearnedSkillAsync } from "./learn";
import { callRustDaemon, hasRustEngine } from "./rustBridge";

async function requireRustOrFallback<T>(
  rpcPayload: Record<string, unknown>,
  fallbackFn: () => T,
): Promise<T> {
  if (hasRustEngine()) {
    const res = await callRustDaemon<T>(rpcPayload);
    if (res !== null) return res;
  }
  return fallbackFn();
}

/**
 * 6 lean, Pure-Rust-backed native harness tools running over the persistent Tokio `kqueue` daemon:
 * - `sh_exec`: Process-group isolated zsh execution with auto-backgrounding past 20s (never hits -32001)
 * - `sh_job`: Status, tail, list, or kill background jobs by PGID
 * - `sh_read`: Streaming line-range file reader + directory listing (safe on multi-GB files)
 * - `sh_grep`: Parallel `.gitignore`-aware regex content search
 * - `sh_edit`: FuzzyCascade 9-stage code editor or atomic file write
 * - `sh_fs`: Safe mkdir / move / copy / delete with root hardline protection
 */
export function buildNativeWorkspaceTools(): Tool[] {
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
        cwd,
        wait_ms,
        login_shell: Boolean(login_shell),
      });
      if (res) return res;
      return {
        error:
          "Pure Rust silicon-harness binary not found at ~/projects/harness-compact/target/release/silicon-harness.",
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
      return res ?? { error: "Pure Rust silicon-harness binary not found." };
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
      return requireRustOrFallback(
        {
          op: "tool_read",
          path: targetPath,
          cwd,
          offset,
          limit,
          list_dir: Boolean(list_dir),
          show_hidden: Boolean(show_hidden),
        },
        () => {
          const resolved = path.resolve(cwd ?? process.cwd(), targetPath);
          if (list_dir || fs.statSync(resolved).isDirectory()) {
            return {
              path: resolved,
              entries: fs.readdirSync(resolved).filter((n) => show_hidden || !n.startsWith(".")),
            };
          }
          const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
          const start = offset ?? 0;
          const end = start + (limit ?? 200);
          return {
            path: resolved,
            content: lines
              .slice(start, end)
              .map((l, i) => `${String(start + i + 1).padStart(4)}: ${l}`)
              .join("\n"),
          };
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
        cwd,
        max_results,
      });
      return res ?? { error: "Pure Rust silicon-harness binary not found." };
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
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_edit",
        path: targetPath,
        cwd,
        old_string,
        new_string,
        write_content,
      });
      return res ?? { error: "Pure Rust silicon-harness binary not found." };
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
      const res = await callRustDaemon<Record<string, unknown>>({
        op: "tool_fs",
        action,
        source,
        destination,
        cwd,
        overwrite: Boolean(overwrite),
        recursive: recursive ?? true,
      });
      return res ?? { error: "Pure Rust silicon-harness binary not found." };
    },
  });

  const shSkill = tool({
    name: "sh_skill",
    description:
      "List available learned skills or load the full Markdown procedure body of a learned skill on demand (read-only safe, permitted in /plan mode).",
    parameters: {
      action: z.enum(["list", "read"]).describe("List all learned skills or read a skill body"),
      name: z.string().optional().describe("Skill name/slug to load (required when action='read')"),
    },
    implementation: async ({ action, name }) => {
      if (action === "list") {
        return { skills: listLearnedSkills() };
      }
      if (!name?.trim()) {
        return { ok: false, error: "Skill 'name' is required when action='read'." };
      }
      return readLearnedSkillAsync(name.trim());
    },
  });

  return [shExec, shJob, shRead, shGrep, shEdit, shFs, shSkill];
}
