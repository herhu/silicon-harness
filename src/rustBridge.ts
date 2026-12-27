import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const RUST_BIN =
  process.env.SILICON_HARNESS_BIN ??
  path.join(
    os.homedir(),
    "projects",
    "harness-compact",
    "target",
    "release",
    "silicon-harness",
  );

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const EXEC_RPC_TIMEOUT_MS = 50_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export function hasRustEngine(): boolean {
  return fs.existsSync(RUST_BIN);
}

/**
 * Synchronous bounded RPC to the Pure Rust `silicon-harness --harness-rpc` engine.
 * Enforces explicit timeouts (`50s` for `tool_exec`, `15s` for other RPCs) and `8 MB` buffer caps
 * so a hung subprocess can never stall LM Studio. Returns `null` if unavailable or timed out.
 */
export function callRustRpcSync<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  timeoutMs?: number,
): T | null {
  if (!hasRustEngine()) return null;
  const effectiveTimeout =
    timeoutMs ?? (payload.op === "tool_exec" ? EXEC_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);
  try {
    const out = execFileSync(RUST_BIN, ["--harness-rpc"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: process.env,
      timeout: effectiveTimeout,
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    return JSON.parse(out.trim()) as T;
  } catch {
    return null;
  }
}

export function callRustCompactAsync<T>(
  payload: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(RUST_BIN, ["--compact-stdin"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err?: Error, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val as T);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error
      }
      finish(new Error(`silicon-harness --compact-stdin timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += d.toString();
      }
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 65_536) {
        stderr += d.toString();
      }
    });
    child.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`silicon-harness --compact-stdin exited ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        finish(undefined, JSON.parse(stdout.trim()) as T);
      } catch (e) {
        finish(new Error(`Invalid JSON from Rust bridge: ${String(e)}`));
      }
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

/**
 * Atomic write helper: writes to a temporary sibling file and renames over targetPath
 * so concurrent chats never observe half-written JSON/Markdown files.
 */
export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}
