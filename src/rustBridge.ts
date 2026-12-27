import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getStateRoot } from "./scope";

export const EXPECTED_DAEMON_PROTOCOL = 2;
export const EXPECTED_HARNESS_VERSION = "2.0.0";

export function resolveRustBinPath(): string {
  return (
    process.env.SILICON_HARNESS_BIN?.trim() ||
    path.join(
      os.homedir(),
      "projects",
      "harness-compact",
      "target",
      "release",
      "silicon-harness",
    )
  );
}

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const EXEC_RPC_TIMEOUT_MS = 50_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface BinaryVerificationResult {
  ok: boolean;
  binPath: string;
  sha256?: string;
  reason?: string;
}

/**
 * Verifies the optional Rust engine binary before spawning:
 * 1. Exists and is a regular executable file.
 * 2. Not world-writable (`(mode & 0o002) === 0`).
 * 3. If `SILICON_HARNESS_SHA256` or `<stateRoot>/trusted-binary.sha256` is configured,
 *    verifies exact SHA-256 digest match (fails closed on mismatch!).
 */
export function verifyRustBinarySecurity(binPath = resolveRustBinPath()): BinaryVerificationResult {
  if (!fs.existsSync(binPath)) {
    return { ok: false, binPath, reason: "binary_not_found" };
  }
  try {
    const stat = fs.statSync(binPath);
    if (!stat.isFile()) {
      return { ok: false, binPath, reason: "not_a_regular_file" };
    }
    if ((stat.mode & 0o002) !== 0) {
      return { ok: false, binPath, reason: "refused_world_writable_binary" };
    }

    let expectedHash = process.env.SILICON_HARNESS_SHA256?.trim().toLowerCase();
    if (!expectedHash) {
      const lockFile = path.join(getStateRoot(), "trusted-binary.sha256");
      if (fs.existsSync(lockFile)) {
        expectedHash = fs.readFileSync(lockFile, "utf8").trim().split(/\s+/)[0]?.toLowerCase();
      }
    }

    if (expectedHash) {
      const actualHash = crypto
        .createHash("sha256")
        .update(fs.readFileSync(binPath))
        .digest("hex")
        .toLowerCase();
      if (actualHash !== expectedHash) {
        return {
          ok: false,
          binPath,
          sha256: actualHash,
          reason: `sha256_mismatch (expected ${expectedHash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…)`,
        };
      }
      return { ok: true, binPath, sha256: actualHash };
    }

    return { ok: true, binPath };
  } catch (err) {
    return {
      ok: false,
      binPath,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function hasRustEngine(): boolean {
  return verifyRustBinarySecurity().ok;
}

interface PendingDaemonCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent singleton client for `silicon-harness --daemon` (Tokio multi-threaded `kqueue` event loop).
 * Performs binary security check + one-time `ping` protocol v2 handshake on boot.
 */
class RustDaemonClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private procBinPath = "";
  private lineBuf = "";
  private nextId = 1;
  private pending = new Map<string, PendingDaemonCall>();
  private handshakePromise: Promise<boolean> | null = null;
  private protocolVerified = false;
  private lastWarning: string | null = null;

  get warning(): string | null {
    return this.lastWarning;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams | null {
    const check = verifyRustBinarySecurity();
    if (!check.ok) {
      if (check.reason && check.reason !== "binary_not_found") {
        this.lastWarning = `Rust engine rejected (${check.reason}); using TypeScript fallback.`;
      }
      return null;
    }
    this.lastWarning = null;

    if (
      this.proc &&
      !this.proc.killed &&
      this.proc.exitCode === null &&
      this.procBinPath === check.binPath
    ) {
      return this.proc;
    }

    if (this.proc) {
      this.shutdown();
    }

    const child = spawn(check.binPath, ["--daemon"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SILICON_HARNESS_HOME: getStateRoot() },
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
        this.procBinPath = "";
        this.lineBuf = "";
        this.protocolVerified = false;
        this.handshakePromise = null;
      }
    };

    child.on("error", (err) => failAll(`daemon error: ${err.message}`));
    child.on("close", (code) => failAll(`daemon exited (${code ?? "signal"})`));
    this.proc = child;
    this.procBinPath = check.binPath;
    this.protocolVerified = false;
    this.handshakePromise = null;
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

  private rawCall<T>(
    child: ChildProcessWithoutNullStreams,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T | null> {
    const id = String(this.nextId++);
    return new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);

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

  private async ensureHandshake(child: ChildProcessWithoutNullStreams): Promise<boolean> {
    if (this.protocolVerified) return true;
    if (!this.handshakePromise) {
      this.handshakePromise = (async () => {
        const res = await this.rawCall<{ version?: string; protocol?: number }>(
          child,
          { op: "ping" },
          5_000,
        );
        if (res && res.protocol === EXPECTED_DAEMON_PROTOCOL) {
          this.protocolVerified = true;
          return true;
        }
        this.lastWarning = `Rust daemon protocol mismatch (expected v${EXPECTED_DAEMON_PROTOCOL}, got ${res?.protocol ?? "none"}); falling back to TS.`;
        this.shutdown();
        return false;
      })();
    }
    return this.handshakePromise;
  }

  async call<T = Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T | null> {
    const child = this.ensureStarted();
    if (!child) return null;

    if (payload.op !== "ping") {
      const ok = await this.ensureHandshake(child);
      if (!ok) return null;
    }

    const effectiveTimeout =
      timeoutMs ?? (payload.op === "tool_exec" ? EXEC_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);
    return this.rawCall<T>(child, payload, effectiveTimeout);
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
      this.procBinPath = "";
      this.protocolVerified = false;
      this.handshakePromise = null;
    }
  }
}

const daemonSingleton = new RustDaemonClient();

export async function callRustDaemon<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T | null> {
  return daemonSingleton.call<T>(payload, timeoutMs);
}

export function getRustBridgeWarning(): string | null {
  return daemonSingleton.warning;
}

export function shutdownRustDaemon(): void {
  daemonSingleton.shutdown();
}

export function callRustRpcSync<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  timeoutMs?: number,
): T | null {
  const check = verifyRustBinarySecurity();
  if (!check.ok) return null;
  const effectiveTimeout =
    timeoutMs ?? (payload.op === "tool_exec" ? EXEC_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);
  try {
    const out = execFileSync(check.binPath, ["--harness-rpc"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, SILICON_HARNESS_HOME: getStateRoot() },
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
  const check = verifyRustBinarySecurity();
  if (!check.ok) {
    return Promise.reject(new Error(`Rust binary check failed: ${check.reason ?? "unavailable"}`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(check.binPath, ["--compact-stdin"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SILICON_HARNESS_HOME: getStateRoot() },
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
 * Crash-safe atomic write with `fsyncSync` + rename so concurrent chats never see partial files.
 */
export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}
