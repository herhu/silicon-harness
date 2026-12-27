import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getStateRoot } from "./scope";

export const EXPECTED_DAEMON_PROTOCOL = 3;
export const EXPECTED_HARNESS_VERSION = "3.1.0";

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
const MAX_STDERR_RING_CHARS = 4_096;
const MAX_PENDING_CALLS = 64;
const MAX_CONSECUTIVE_TIMEOUTS = 2;

const SAFE_DAEMON_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
]);

/**
 * Builds a least-privilege environment for the Rust daemon by stripping host secrets
 * (`*_SECRET*`, `*_TOKEN*`, `*_KEY*`, `AWS_*`, `GITHUB_*`, `OPENAI_*`, `ANTHROPIC_*`, etc.).
 */
export function buildLeastPrivilegeDaemonEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of SAFE_DAEMON_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) {
      clean[key] = sourceEnv[key];
    }
  }
  clean.SILICON_HARNESS_HOME = getStateRoot();
  return clean;
}

export interface BinaryVerificationResult {
  ok: boolean;
  binPath: string;
  realPath?: string;
  sha256?: string;
  pinned: boolean;
  pinSource?: "env" | "release_lockfile" | "local_trust_file" | "unpinned_dev";
  warning?: string;
  reason?: string;
}

interface CachedDigest {
  cacheKey: string;
  sha256: string;
}

let cachedBinaryDigest: CachedDigest | null = null;

function isPosix(): boolean {
  return process.platform !== "win32";
}

function checkParentDirectorySecurity(realBinPath: string): string | null {
  if (!isPosix()) return null;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const homeDir = path.resolve(os.homedir());
  let dir = path.dirname(realBinPath);

  for (let depth = 0; depth < 12; depth++) {
    try {
      const st = fs.statSync(dir);
      const isSticky = (st.mode & 0o1000) !== 0;
      if ((st.mode & 0o002) !== 0 && !isSticky) {
        return `refused_world_writable_parent_dir (${dir})`;
      }
      if ((st.mode & 0o020) !== 0 && st.uid !== 0 && (uid === undefined || st.uid !== uid)) {
        return `refused_group_writable_parent_dir (${dir})`;
      }
      if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
        return `refused_untrusted_parent_owner (${dir}, uid=${st.uid})`;
      }
    } catch {
      return `unreadable_parent_dir (${dir})`;
    }
    const parent = path.dirname(dir);
    if (parent === dir || dir === homeDir) break;
    dir = parent;
  }
  return null;
}

interface ExpectedSha256Candidate {
  sha256: string;
  source: "env" | "release_lockfile" | "local_trust_file";
}

function loadExpectedSha256Candidates(): ExpectedSha256Candidate[] {
  const envHash = process.env.SILICON_HARNESS_SHA256?.trim().toLowerCase();
  if (envHash) return [{ sha256: envHash, source: "env" }];

  const candidates: ExpectedSha256Candidate[] = [];

  // 1. Independently published SLSA-attested release digest in rust-engine.lock.json (zero TOFU)
  try {
    const lockCandidates = [
      path.join(__dirname, "..", "rust-engine.lock.json"),
      path.join(process.cwd(), "rust-engine.lock.json"),
    ];
    const platKey = `${process.platform}-${process.arch}`;
    for (const lp of lockCandidates) {
      if (!fs.existsSync(lp)) continue;
      const lock = JSON.parse(fs.readFileSync(lp, "utf8")) as {
        releaseDigests?: Record<string, string>;
      };
      const digest = lock.releaseDigests?.[platKey]?.trim().toLowerCase();
      if (digest && /^[0-9a-f]{64}$/.test(digest)) {
        candidates.push({ sha256: digest, source: "release_lockfile" });
      }
      break;
    }
  } catch {
    // Fall through to local trust file
  }

  // 2. Explicit local source-build pin created by `npm run trust-rust`
  const lockFile = path.join(getStateRoot(), "trusted-binary.sha256");
  if (fs.existsSync(lockFile)) {
    try {
      const raw = fs.readFileSync(lockFile, "utf8").trim();
      const first = raw.split(/\s+/)[0]?.toLowerCase();
      if (first && /^[0-9a-f]{64}$/.test(first)) {
        candidates.push({ sha256: first, source: "local_trust_file" });
      }
    } catch {
      // Ignore unreadable lockfile
    }
  }
  return candidates;
}

function checkBinaryMetadata(binPath: string):
  | { ok: true; realPath: string; stat: fs.Stats; cacheKey: string }
  | { ok: false; reason: string } {
  if (!fs.existsSync(binPath)) {
    return { ok: false, reason: "binary_not_found" };
  }
  try {
    const realPath = fs.realpathSync(binPath);
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      return { ok: false, reason: "not_a_regular_file" };
    }
    if (isPosix()) {
      if ((stat.mode & 0o111) === 0) {
        return { ok: false, reason: "binary_not_executable" };
      }
      if ((stat.mode & 0o002) !== 0) {
        return { ok: false, reason: "refused_world_writable_binary" };
      }
      if ((stat.mode & 0o020) !== 0) {
        return { ok: false, reason: "refused_group_writable_binary" };
      }
      if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) {
        return { ok: false, reason: `refused_untrusted_binary_owner (uid=${stat.uid})` };
      }
      const parentErr = checkParentDirectorySecurity(realPath);
      if (parentErr) {
        return { ok: false, reason: parentErr };
      }
    }
    const cacheKey = `${realPath}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    return { ok: true, realPath, stat, cacheKey };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function computeSha256Async(realPath: string, cacheKey: string): Promise<string> {
  if (cachedBinaryDigest && cachedBinaryDigest.cacheKey === cacheKey) {
    return cachedBinaryDigest.sha256;
  }
  const sha = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(realPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
  cachedBinaryDigest = { cacheKey, sha256: sha };
  return sha;
}

function computeSha256Sync(realPath: string, cacheKey: string): string {
  if (cachedBinaryDigest && cachedBinaryDigest.cacheKey === cacheKey) {
    return cachedBinaryDigest.sha256;
  }
  const sha = crypto
    .createHash("sha256")
    .update(fs.readFileSync(realPath))
    .digest("hex")
    .toLowerCase();
  cachedBinaryDigest = { cacheKey, sha256: sha };
  return sha;
}

export async function verifyRustBinarySecurityAsync(
  binPath = resolveRustBinPath(),
): Promise<BinaryVerificationResult> {
  const meta = checkBinaryMetadata(binPath);
  if (!meta.ok) {
    return { ok: false, binPath, pinned: false, reason: meta.reason };
  }

  const candidates = loadExpectedSha256Candidates();
  if (candidates.length === 0) {
    if (process.env.SILICON_HARNESS_ALLOW_UNPINNED === "1") {
      return {
        ok: true,
        binPath,
        realPath: meta.realPath,
        pinned: false,
        pinSource: "unpinned_dev",
        warning:
          "Rust binary running unpinned (SILICON_HARNESS_ALLOW_UNPINNED=1); run `npm run trust-rust` to pin SHA-256.",
      };
    }
    return {
      ok: false,
      binPath,
      realPath: meta.realPath,
      pinned: false,
      reason: "sha256_pin_required (run `npm run trust-rust` or set SILICON_HARNESS_SHA256)",
    };
  }

  try {
    const actualHash = await computeSha256Async(meta.realPath, meta.cacheKey);
    const matched = candidates.find((c) => c.sha256 === actualHash);
    if (!matched) {
      const primary = candidates[0];
      return {
        ok: false,
        binPath,
        realPath: meta.realPath,
        sha256: actualHash,
        pinned: true,
        pinSource: primary.source,
        reason: `sha256_mismatch (expected ${primary.sha256.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…)`,
      };
    }
    return {
      ok: true,
      binPath,
      realPath: meta.realPath,
      sha256: actualHash,
      pinned: true,
      pinSource: matched.source,
    };
  } catch (err) {
    return {
      ok: false,
      binPath,
      realPath: meta.realPath,
      pinned: true,
      pinSource: candidates[0].source,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function verifyRustBinarySecurity(binPath = resolveRustBinPath()): BinaryVerificationResult {
  const meta = checkBinaryMetadata(binPath);
  if (!meta.ok) {
    return { ok: false, binPath, pinned: false, reason: meta.reason };
  }
  const candidates = loadExpectedSha256Candidates();
  if (candidates.length === 0) {
    if (process.env.SILICON_HARNESS_ALLOW_UNPINNED === "1") {
      return {
        ok: true,
        binPath,
        realPath: meta.realPath,
        pinned: false,
        pinSource: "unpinned_dev",
        warning: "Rust binary running unpinned (SILICON_HARNESS_ALLOW_UNPINNED=1).",
      };
    }
    return {
      ok: false,
      binPath,
      realPath: meta.realPath,
      pinned: false,
      reason: "sha256_pin_required (run `npm run trust-rust` or set SILICON_HARNESS_SHA256)",
    };
  }
  try {
    const actualHash = computeSha256Sync(meta.realPath, meta.cacheKey);
    const matched = candidates.find((c) => c.sha256 === actualHash);
    if (!matched) {
      const primary = candidates[0];
      return {
        ok: false,
        binPath,
        realPath: meta.realPath,
        sha256: actualHash,
        pinned: true,
        pinSource: primary.source,
        reason: `sha256_mismatch (expected ${primary.sha256.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…)`,
      };
    }
    return {
      ok: true,
      binPath,
      realPath: meta.realPath,
      sha256: actualHash,
      pinned: true,
      pinSource: matched.source,
    };
  } catch (err) {
    return {
      ok: false,
      binPath,
      realPath: meta.realPath,
      pinned: true,
      pinSource: candidates[0].source,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function hasRustEngineAsync(): Promise<boolean> {
  return (await verifyRustBinarySecurityAsync()).ok;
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
 * Awaits `stdin` drain when backpressured, bounded by `timeoutMs`.
 */
export async function writeLineWithBackpressure(
  stream: NodeJS.WritableStream,
  line: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const ok = stream.write(line);
      if (ok) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (res: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stream.removeListener("drain", onDrain);
        stream.removeListener("error", onErr);
        stream.removeListener("close", onErr);
        resolve(res);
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
 * Writes an explicit `op: "cancel"` JSON-RPC frame awaiting `drain` on backpressured streams.
 */
export async function sendCancelWithBackpressure(
  stream: NodeJS.WritableStream,
  cancelId: string,
  targetId: string,
  timeoutMs = 1_500,
): Promise<boolean> {
  const line = `${JSON.stringify({ id: cancelId, op: "cancel", target_id: targetId })}\n`;
  return writeLineWithBackpressure(stream, line, timeoutMs);
}

class RustDaemonClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private procBinPath = "";
  private lineBuf = "";
  private stdoutDecoder = new StringDecoder("utf8");
  private stderrRing = "";
  private nextId = 1;
  private pending = new Map<string, PendingDaemonCall>();
  private inFlightCancels = new Set<Promise<void>>();
  private handshakePromise: Promise<boolean> | null = null;
  private protocolVerified = false;
  private lastWarning: string | null = null;
  private consecutiveTimeouts = 0;

  get warning(): string | null {
    return this.lastWarning;
  }

  get recentStderr(): string {
    return this.stderrRing;
  }

  private async ensureStarted(): Promise<ChildProcessWithoutNullStreams | null> {
    const check = await verifyRustBinarySecurityAsync();
    if (!check.ok) {
      if (check.reason && check.reason !== "binary_not_found") {
        this.lastWarning = `Rust engine rejected (${check.reason}); using TypeScript fallback.`;
      }
      return null;
    }
    this.lastWarning = check.warning ?? null;
    const launchPath = check.realPath ?? check.binPath;

    if (
      this.proc &&
      !this.proc.killed &&
      this.proc.exitCode === null &&
      this.procBinPath === launchPath
    ) {
      return this.proc;
    }

    if (this.proc) {
      this.shutdown();
    }

    const child = spawn(launchPath, ["--daemon"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildLeastPrivilegeDaemonEnv(),
    });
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
        this.protocolVerified = false;
        this.handshakePromise = null;
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    this.stdoutDecoder = stdoutDecoder;
    this.stderrRing = "";

    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrRing += chunk.toString("utf8");
      if (this.stderrRing.length > MAX_STDERR_RING_CHARS) {
        this.stderrRing = this.stderrRing.slice(-MAX_STDERR_RING_CHARS);
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      this.lineBuf += stdoutDecoder.write(chunk);
      if (this.lineBuf.length > MAX_OUTPUT_BYTES) {
        this.lastWarning = "Rust daemon stdout exceeded 8 MiB framing limit — recycling daemon.";
        failAll("daemon framing overflow");
        this.shutdown();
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

    child.on("error", (err) => failAll(`daemon error: ${err.message}`));
    child.on("close", (code) => failAll(`daemon exited (${code ?? "signal"})`));
    this.proc = child;
    this.procBinPath = launchPath;
    this.protocolVerified = false;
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
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || "daemon RPC error"));
      }
    } catch {
      // Ignore malformed line
    }
  }

  private sendCancel(child: ChildProcessWithoutNullStreams, targetId: string): Promise<boolean> {
    const cancelId = `cancel-${this.nextId++}`;
    const cancelWork = (async (): Promise<boolean> => {
      if (child.killed || child.exitCode !== null || child.stdin.destroyed) {
        return false;
      }
      let resolveAck!: (ok: boolean) => void;
      const ackPromise = new Promise<boolean>((resolve) => {
        resolveAck = resolve;
      });
      const ackTimer = setTimeout(() => {
        this.pending.delete(cancelId);
        resolveAck(false);
      }, 1_500);
      this.pending.set(cancelId, {
        resolve: () => resolveAck(true),
        reject: () => resolveAck(true),
        timer: ackTimer,
      });

      const wrote = await sendCancelWithBackpressure(child.stdin, cancelId, targetId, 1_500);
      if (!wrote) {
        clearTimeout(ackTimer);
        this.pending.delete(cancelId);
        return false;
      }
      await ackPromise;
      return true;
    })();

    const tracked = cancelWork.then(() => undefined, () => undefined);
    this.inFlightCancels.add(tracked);
    void tracked.finally(() => this.inFlightCancels.delete(tracked));
    return cancelWork;
  }

  private async rawCall<T>(
    child: ChildProcessWithoutNullStreams,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T | null> {
    if (
      this.pending.size >= MAX_PENDING_CALLS ||
      child.stdin.writableLength > MAX_OUTPUT_BYTES
    ) {
      this.lastWarning = `Rust daemon backpressure limit reached (${this.pending.size} pending calls); falling back to TS.`;
      return null;
    }

    const id = String(this.nextId++);
    const line = `${JSON.stringify({ id, ...payload })}\n`;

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
          this.lastWarning = "Rust daemon timed out repeatedly — recycling daemon cleanly.";
          await this.shutdownAsync();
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
    if (this.protocolVerified) return true;
    if (!this.handshakePromise) {
      this.handshakePromise = (async () => {
        const res = await this.rawCall<{ version?: string; protocol?: number }>(
          child,
          { op: "ping" },
          5_000,
        );
        if (
          res &&
          res.protocol === EXPECTED_DAEMON_PROTOCOL &&
          res.version === EXPECTED_HARNESS_VERSION
        ) {
          this.protocolVerified = true;
          return true;
        }
        this.lastWarning = `Rust daemon mismatch (expected v${EXPECTED_HARNESS_VERSION} proto ${EXPECTED_DAEMON_PROTOCOL}, got v${res?.version ?? "none"} proto ${res?.protocol ?? "none"}); falling back to TS.`;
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
    const child = await this.ensureStarted();
    if (!child) return null;

    if (payload.op !== "ping") {
      const ok = await this.ensureHandshake(child);
      if (!ok) return null;
    }

    const effectiveTimeout =
      timeoutMs ?? (payload.op === "tool_exec" ? EXEC_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);
    return this.rawCall<T>(child, payload, effectiveTimeout);
  }

  async shutdownAsync(): Promise<void> {
    if (this.inFlightCancels.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightCancels));
    }
    this.shutdown();
  }

  shutdown(): void {
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      this.procBinPath = "";
      this.lineBuf = "";
      this.stdoutDecoder.end();
      this.stdoutDecoder = new StringDecoder("utf8");
      this.protocolVerified = false;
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

export async function shutdownRustDaemonAsync(): Promise<void> {
  await daemonSingleton.shutdownAsync();
}

export async function callRustCompactAsync<T>(
  payload: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<T> {
  const check = await verifyRustBinarySecurityAsync();
  if (!check.ok) {
    throw new Error(`Rust binary check failed: ${check.reason ?? "unavailable"}`);
  }
  const launchPath = check.realPath ?? check.binPath;
  return new Promise((resolve, reject) => {
    const child = spawn(launchPath, ["--compact-stdin"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildLeastPrivilegeDaemonEnv(),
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
    void (async () => {
      const wrote = await writeLineWithBackpressure(child.stdin, JSON.stringify(payload), timeoutMs);
      if (!wrote) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
        finish(new Error("silicon-harness --compact-stdin backpressure write failed"));
        return;
      }
      child.stdin.end();
    })();
  });
}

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
  if (isPosix()) {
    try {
      const dirFd = fs.openSync(dir, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Best-effort directory sync
    }
  }
}
