import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { redactSecrets } from "./redact";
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

export function getJobLogsRoot(): string {
  return path.join(getStateRoot(), "logs");
}

export function getToolResultsDir(scopeId?: string): string {
  return path.join(getToolResultsRoot(), sanitizeScopeId(scopeId));
}

function isPathInsideRoot(targetPath: string, rootDir: string): boolean {
  try {
    const root = path.resolve(rootDir);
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

/**
 * Realpath-confined check verifying `targetPath` is strictly inside
 * `<stateRoot>/tool-results/` (blocks `..` traversal and symlink escapes).
 */
export function isPathInToolResults(targetPath: string): boolean {
  return isPathInsideRoot(targetPath, getToolResultsRoot());
}

/**
 * Realpath-confined check verifying `targetPath` is strictly inside
 * `<stateRoot>/logs/` (blocks `..` traversal and symlink escapes).
 */
export function isPathInJobLogs(targetPath: string): boolean {
  return isPathInsideRoot(targetPath, getJobLogsRoot());
}

/**
 * Strips a single outer `<untrusted_tool_result ...>...</untrusted_tool_result>`
 * envelope so persisted `.txt` files keep 1-to-1 line numbering.
 */
function unwrapUntrustedEnvelope(text: string): string {
  const m = text.match(/^\s*<untrusted_tool_result\b[^>]*>\r?\n?([\s\S]*?)\r?\n?<\/untrusted_tool_result>\s*$/);
  return m ? m[1] : text;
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
  existingFullLogPath?: string,
): PersistResult {
  if (PERSIST_OPT_OUT_TOOLS.has(toolName) || redactedText.length <= thresholdChars) {
    return { persisted: false, text: redactedText };
  }

  try {
    const headLen = 1_200;
    const tailLen = 600;

    // Fast lossless path for sh_exec / sh_job when Rust already wrote the full log
    if (
      existingFullLogPath &&
      isPathInJobLogs(existingFullLogPath) &&
      fs.existsSync(existingFullLogPath)
    ) {
      const st = fs.statSync(existingFullLogPath);
      const totalBytes = st.size;
      let totalLines: number | undefined;
      let previewBody: string;

      if (totalBytes <= 2 * 1024 * 1024) {
        const fullContent = fs.readFileSync(existingFullLogPath, "utf8");
        totalLines = fullContent.split(/\r?\n/).length;
        if (fullContent.length > headLen + tailLen + 32) {
          const head = redactSecrets(fullContent.slice(0, headLen)).redactedText;
          const tail = redactSecrets(fullContent.slice(fullContent.length - tailLen)).redactedText;
          previewBody = `${head}\n... [middle persisted on disk] ...\n${tail}`;
        } else {
          previewBody = redactSecrets(fullContent).redactedText;
        }
      } else {
        const fd = fs.openSync(existingFullLogPath, "r");
        try {
          const headBuf = Buffer.alloc(Math.min(4_096, totalBytes));
          const headRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
          const tailSize = Math.min(2_048, totalBytes);
          const tailBuf = Buffer.alloc(tailSize);
          const tailRead = fs.readSync(fd, tailBuf, 0, tailSize, Math.max(0, totalBytes - tailSize));
          const head = redactSecrets(headBuf.subarray(0, headRead).toString("utf8").slice(0, headLen)).redactedText;
          const tail = redactSecrets(tailBuf.subarray(0, tailRead).toString("utf8").slice(-tailLen)).redactedText;
          previewBody = `${head}\n... [middle persisted on disk] ...\n${tail}`;
        } finally {
          fs.closeSync(fd);
        }
      }

      const lineMeta = totalLines !== undefined ? ` (${totalLines} lines)` : "";
      const preview =
        `${previewBody}\n\n` +
        `[Persisted full output: ${totalBytes.toLocaleString()} bytes${lineMeta} -> ${existingFullLogPath}]\n` +
        `[Use sh_read(path="${existingFullLogPath}", offset=0, limit=200) or sh_grep(pattern="...", path="${existingFullLogPath}") to inspect any section losslessly]`;

      return {
        persisted: true,
        text: preview,
        filePath: existingFullLogPath,
        totalBytes,
        totalLines,
      };
    }

    const cleanText = unwrapUntrustedEnvelope(redactedText);
    const dir = getToolResultsDir(scopeId);
    fs.mkdirSync(dir, { recursive: true });
    const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "tool";
    const rand = crypto.randomBytes(2).toString("hex");
    const filePath = path.join(dir, `${safeTool}-${Date.now()}-${rand}.txt`);

    writeFileAtomic(filePath, cleanText);
    pruneOldToolResults(dir);

    const totalBytes = Buffer.byteLength(cleanText, "utf8");
    const totalLines = cleanText.split(/\r?\n/).length;
    const previewBody =
      cleanText.length > headLen + tailLen + 32
        ? `${cleanText.slice(0, headLen)}\n... [middle persisted on disk] ...\n${cleanText.slice(cleanText.length - tailLen)}`
        : cleanText;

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
