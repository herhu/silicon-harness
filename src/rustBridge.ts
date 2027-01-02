import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const MIN_DAEMON_PROTOCOL = 3;
export const WARM_COMPACT_PROTOCOL = 4;
export const HIPPOCAMPUS_PROTOCOL = 5;

export function getManagedStateDir(): string {
  return process.env.SILICON_HARNESS_HOME?.trim() || path.join(os.homedir(), ".silicon-harness");
}

export function getManagedRustBinPath(): string {
  const exe = process.platform === "win32" ? "silicon-harness.exe" : "silicon-harness";
  return path.join(getManagedStateDir(), "bin", exe);
}

function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    return process.platform === "win32" || (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function resolveRustBinPath(): string {
  const envOverride = process.env.SILICON_HARNESS_BIN?.trim();
  if (envOverride) {
    return envOverride;
  }
  const exe = process.platform === "win32" ? "silicon-harness.exe" : "silicon-harness";
  const candidates = [
    getManagedRustBinPath(),
    path.resolve(__dirname, "..", "rust", "target", "release", exe),
    path.join(os.homedir(), "projects", "silicon-harness", "rust", "target", "release", exe),
    path.join(os.homedir(), "projects", "harness-compact", "target", "release", exe),
  ];
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  return candidates[0];
}

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const EXEC_RPC_TIMEOUT_MS = 50_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_CALLS = 64;
const MAX_CONSECUTIVE_TIMEOUTS = 2;

export function hasRustEngine(): boolean {
  return isExecutableFile(resolveRustBinPath());
}

interface PendingDaemonCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

async function writeLineWithBackpressure(
  stream: NodeJS.WritableStream,
  line: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      if (stream.write(line)) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stream.removeListener("drain", onDrain);
        stream.removeListener("error", onErr);
        stream.removeListener("close", onErr);
        resolve(ok);
      };
      const onDrain = () => done(true);
      const onErr = () => done(false);
      const timer = setTimeout(() => done(false), Math.max(500, Math.min(timeoutMs, 5_000)));
      stream.once("drain", onDrain);
      stream.once("error", onErr);
      stream.once("close", onErr);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Persistent Tokio NDJSON daemon client (`silicon-harness --daemon`).
 * Zero per-turn OS process spawns: handles `compact`, `tool_exec`, `tool_read`,
 * `tool_grep`, `tool_edit`, `tool_fs`, `tool_job`, and `cancel` over one warm pipe (~0.15 ms RPC).
 */
class RustDaemonClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private procBinPath = "";
  private lineBuf = "";
  private stdoutDecoder = new StringDecoder("utf8");
  private nextId = 1;
  private pending = new Map<string, PendingDaemonCall>();
  private handshakePromise: Promise<boolean> | null = null;
  private protocolVersion = 0;
  private daemonVersion = "";
  private consecutiveTimeouts = 0;

  get info(): { version: string; protocol: number } {
    return { version: this.daemonVersion, protocol: this.protocolVersion };
  }

  private ensureStarted(): ChildProcessWithoutNullStreams | null {
    if (!hasRustEngine()) return null;
    const binPath = resolveRustBinPath();

    if (
      this.proc &&
      !this.proc.killed &&
      this.proc.exitCode === null &&
      this.procBinPath === binPath
    ) {
      return this.proc;
    }

    if (this.proc) this.shutdown();

    const child = spawn(binPath, ["--daemon"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: process.env.HOME?.trim() || os.homedir(),
        SILICON_HARNESS_HOME: getManagedStateDir(),
      },
    });
    child.stderr.resume(); // Drain stderr without buffering
    child.unref();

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
        this.protocolVersion = 0;
        this.handshakePromise = null;
      }
    };

    const decoder = new StringDecoder("utf8");
    this.stdoutDecoder = decoder;

    child.stdout.on("data", (chunk: Buffer) => {
      this.lineBuf += decoder.write(chunk);
      if (this.lineBuf.length > MAX_OUTPUT_BYTES) {
        failAll("daemon framing overflow");
        this.shutdown();
        return;
      }
      let nlIdx = this.lineBuf.indexOf("\n");
      while (nlIdx !== -1) {
        const line = this.lineBuf.slice(0, nlIdx).trim();
        this.lineBuf = this.lineBuf.slice(nlIdx + 1);
        if (line) this.handleLine(line);
        nlIdx = this.lineBuf.indexOf("\n");
      }
    });

    child.on("error", (err) => failAll(`daemon error: ${err.message}`));
    child.on("close", (code) => failAll(`daemon exited (${code ?? "signal"})`));
    this.proc = child;
    this.procBinPath = binPath;
    this.protocolVersion = 0;
    this.handshakePromise = null;
    this.consecutiveTimeouts = 0;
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
      this.consecutiveTimeouts = 0;
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "daemon RPC error"));
    } catch {
      // Ignore malformed line
    }
  }

  private async sendCancel(child: ChildProcessWithoutNullStreams, targetId: string): Promise<void> {
    if (child.killed || child.exitCode !== null || child.stdin.destroyed) return;
    const cancelId = `cancel-${this.nextId++}`;
    await writeLineWithBackpressure(
      child.stdin,
      `${JSON.stringify({ id: cancelId, op: "cancel", target_id: targetId })}\n`,
      1_000,
    );
  }

  private async rawCall<T>(
    child: ChildProcessWithoutNullStreams,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T | null> {
    if (this.pending.size >= MAX_PENDING_CALLS) return null;

    const id = String(this.nextId++);
    const line = `${JSON.stringify({ ...payload, id })}\n`;

    let resolvePending!: (value: T | null) => void;
    const responsePromise = new Promise<T | null>((resolve) => {
      resolvePending = resolve;
    });

    const timer = setTimeout(() => {
      this.pending.delete(id);
      this.consecutiveTimeouts++;
      void (async () => {
        await this.sendCancel(child, id);
        if (this.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
          this.shutdown();
        }
        resolvePending(null);
      })();
    }, timeoutMs);

    this.pending.set(id, {
      resolve: (val) => resolvePending(val as T),
      reject: () => resolvePending(null),
      timer,
    });

    const wrote = await writeLineWithBackpressure(child.stdin, line, timeoutMs);
    if (!wrote) {
      clearTimeout(timer);
      this.pending.delete(id);
      return null;
    }

    return responsePromise;
  }

  private async ensureHandshake(child: ChildProcessWithoutNullStreams): Promise<boolean> {
    if (this.protocolVersion >= MIN_DAEMON_PROTOCOL) return true;
    if (!this.handshakePromise) {
      this.handshakePromise = (async () => {
        const res = await this.rawCall<{ version?: string; protocol?: number }>(
          child,
          { op: "ping" },
          4_000,
        );
        if (res && typeof res.protocol === "number" && res.protocol >= MIN_DAEMON_PROTOCOL) {
          this.protocolVersion = res.protocol;
          this.daemonVersion = res.version ?? "";
          return true;
        }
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
      if (payload.op === "compact" && this.protocolVersion < WARM_COMPACT_PROTOCOL) {
        return null;
      }
      if (
        typeof payload.op === "string" &&
        payload.op.startsWith("memory_") &&
        this.protocolVersion < HIPPOCAMPUS_PROTOCOL
      ) {
        return null;
      }
    }

    const effectiveTimeout =
      timeoutMs ?? (payload.op === "tool_exec" ? EXEC_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);
    return this.rawCall<T>(child, payload, effectiveTimeout);
  }

  shutdown(): void {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    this.procBinPath = "";
    this.lineBuf = "";
    this.stdoutDecoder.end();
    this.stdoutDecoder = new StringDecoder("utf8");
    this.protocolVersion = 0;
    this.handshakePromise = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("daemon shutdown"));
      this.pending.delete(id);
    }
    try {
      p.stdin.end();
      p.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }
}

const daemon = new RustDaemonClient();

export async function callRustDaemon<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T | null> {
  return daemon.call<T>(payload, timeoutMs);
}

export function getRustDaemonInfo(): { version: string; protocol: number } {
  return daemon.info;
}

export function shutdownRustDaemon(): void {
  daemon.shutdown();
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}
