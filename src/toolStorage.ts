import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./rustBridge";
import { getStateRoot, sanitizeScopeId } from "./scope";

export const PERSIST_THRESHOLD_CHARS = 4_096;
export const PERSIST_PREVIEW_CHARS = 2_000;
const MAX_FILES_PER_SCOPE = 100;
const MAX_FILE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Self-bounded tools that must NOT be persisted to disk (persisting `sh_read`
 * into a file that the model reads back with `sh_read` is circular).
 */
export const PERSIST_OPT_OUT_TOOLS = new Set([
  "sh_read",
  "sh_skill",
  "sh_web_fetch",
  "sh_web_search",
  "sh_tool_search",
]);

export function getToolResultsRoot(): string {
  return path.join(getStateRoot(), "tool-results");
}

export function getToolResultsDir(scopeId?: string): string {
  return path.join(getToolResultsRoot(), sanitizeScopeId(scopeId));
}

/**
 * Realpath-confined check verifying `targetPath` is strictly inside
 * `<stateRoot>/tool-results/` (blocks `..` traversal and symlink escapes).
 */
export function isPathInToolResults(targetPath: string): boolean {
  try {
    const root = path.resolve(getToolResultsRoot());
    const resolved = path.resolve(targetPath);
    let realRoot = root;
    let realTarget = resolved;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      // Directory may not exist yet
    }
    try {
      realTarget = fs.realpathSync(resolved);
    } catch {
      // Non-existent target falls back to logical resolved path
    }
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

function pruneOldToolResults(dir: string): void {
  try {
    const now = Date.now();
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".txt"))
      .map((f) => {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    files.forEach((entry, idx) => {
      if (idx >= MAX_FILES_PER_SCOPE || now - entry.mtimeMs > MAX_FILE_AGE_MS) {
        try {
          fs.unlinkSync(entry.full);
        } catch {
          // Ignore best-effort cleanup failure
        }
      }
    });
  } catch {
    // Never disturb tool return path on prune errors
  }
}

export interface PersistResult {
  persisted: boolean;
  text: string;
  filePath?: string;
  totalBytes?: number;
  totalLines?: number;
}

/**
 * Losslessly persists large (already secret-redacted!) tool outputs to disk
 * under `~/.silicon-harness/tool-results/<scopeId>/` and returns a concise
 * ~2 KB head+tail preview + exact path so local LLMs avoid permanent truncation.
 */
export function persistLargeToolOutput(
  toolName: string,
  redactedText: string,
  scopeId?: string,
  thresholdChars = PERSIST_THRESHOLD_CHARS,
): PersistResult {
  if (PERSIST_OPT_OUT_TOOLS.has(toolName) || redactedText.length <= thresholdChars) {
    return { persisted: false, text: redactedText };
  }

  try {
    const dir = getToolResultsDir(scopeId);
    fs.mkdirSync(dir, { recursive: true });
    const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "tool";
    const rand = crypto.randomBytes(2).toString("hex");
    const filePath = path.join(dir, `${safeTool}-${Date.now()}-${rand}.txt`);

    writeFileAtomic(filePath, redactedText);
    pruneOldToolResults(dir);

    const totalBytes = Buffer.byteLength(redactedText, "utf8");
    const totalLines = redactedText.split(/\r?\n/).length;
    const headLen = 1_200;
    const tailLen = 600;
    const previewBody =
      redactedText.length > headLen + tailLen + 32
        ? `${redactedText.slice(0, headLen)}\n... [middle persisted on disk] ...\n${redactedText.slice(redactedText.length - tailLen)}`
        : redactedText;

    const preview =
      `${previewBody}\n\n` +
      `[Persisted full output: ${totalBytes.toLocaleString()} bytes (${totalLines} lines) -> ${filePath}]\n` +
      `[Use sh_read(path="${filePath}", offset=0, limit=200) or sh_grep(pattern="...", path="${filePath}") to inspect any section losslessly]`;

    return {
      persisted: true,
      text: preview,
      filePath,
      totalBytes,
      totalLines,
    };
  } catch {
    return { persisted: false, text: redactedText };
  }
}
