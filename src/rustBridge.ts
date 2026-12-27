import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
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

interface PendingDaemonCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent singleton client for `silicon-harness --daemon` (Tokio multi-threaded `kqueue` event loop).
 * - Eliminates per-call OS process spawns (~0.2-0.5ms warm round-trip vs ~11ms spawn).
 * - Multiplexes concurrent async requests over a single NDJSON pipe with zero event-loop blocking.
 * - Auto-restarts cleanly if the daemon ever exits.
 */
class RustDaemonClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private lineBuf = "";
  private nextId = 1;
  private pending = new Map<string, PendingDaemonCall>();

  private ensureStarted(): ChildProcessWithoutNullStreams | null {
    if (!hasRustEngine()) return null;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const child = spawn(RUST_BIN, ["--daemon"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    child.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      this.lineBuf += chunk.toString("utf8");
      if (this.lineBuf.length > MAX_OUTPUT_BYTES) {
        this.lineBuf = "";
        return;
      }
      let nlIdx = this.lineBuf.indexOf("\n");
      while (nlIdx !== -1) {
        const line = this.lineBuf.slice(0, nlIdx).trim();
        this.lineBuf = this.lineBuf.slice(nlIdx + 1);
        if (line) {
          this.handleLine(line);
        }
        nlIdx = this.lineBuf.indexOf("\n");
      }
    });

    const failAll = (reason: string) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
      if (this.proc === child) {
        this.proc = null;
        this.lineBuf = "";
      }
    };

    child.on("error", (err) => failAll(`daemon error: ${err.message}`));
    child.on("close", (code) => failAll(`daemon exited (${code ?? "signal"})`));
    this.proc = child;
    return child;
  }

  private handleLine(line: string): void {
    try {
      const msg = JSON.parse(line) as {
        id?: string;
        ok?: boolean;
        result?: unknown;
        error?: string;
      };
      if (!msg.id) return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || "daemon RPC error"));
      }
    } catch {
      // Ignore malformed line
    }
  }

  async call<T = Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T | null> {
    const child = this.ensureStarted();
    if (!child) return null;

    const effectiveTimeout =
      timeoutMs ?? (payload.op === "tool_exec" ? EXEC_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);
    const id = String(this.nextId++);

    return await new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject: () => resolve(null),
        timer,
      });

      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(null);
      }
    });
  }

  shutdown(): void {
    if (this.proc) {
      try {
        this.proc.stdin.end();
        this.proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      this.proc = null;
    }
  }
}

const daemonSingleton = new RustDaemonClient();

/**
 * Async, non-blocking multiplexed RPC to the persistent Rust Tokio `kqueue` daemon.
 * Returns `null` if the Rust binary is missing or times out.
 */
export async function callRustDaemon<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T | null> {
  return daemonSingleton.call<T>(payload, timeoutMs);
}

export function shutdownRustDaemon(): void {
  daemonSingleton.shutdown();
}

/**
 * Synchronous bounded RPC fallback for synchronous callers (`plan_load`, `learn_list`, etc.).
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
        // Ignore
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
 * Atomic write helper: writes to a temporary sibling file and renames over targetPath.
 */
export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}
