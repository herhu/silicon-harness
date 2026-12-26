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

export function hasRustEngine(): boolean {
  return fs.existsSync(RUST_BIN);
}

/**
 * Synchronous sub-millisecond RPC to the Pure Rust `silicon-harness --harness-rpc` engine.
 * Returns `null` if the Rust binary is not installed (allowing transparent TS fallback for Hub users).
 */
export function callRustRpcSync<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
): T | null {
  if (!hasRustEngine()) return null;
  try {
    const out = execFileSync(RUST_BIN, ["--harness-rpc"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: process.env,
      maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(out.trim()) as T;
  } catch {
    return null;
  }
}

export function callRustCompactAsync<T>(payload: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(RUST_BIN, ["--compact-stdin"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`silicon-harness --compact-stdin exited ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()) as T);
      } catch (e) {
        reject(new Error(`Invalid JSON from Rust bridge: ${String(e)}`));
      }
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}
