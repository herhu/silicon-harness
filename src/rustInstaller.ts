import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { getManagedRustBinPath, hasRustEngine } from "./rustBridge";

const execFileAsync = promisify(execFile);

const REPO_SLUG = "herhu/silicon-harness";
const DOWNLOAD_TIMEOUT_MS = 30_000;
const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

export type RustInstallState = "idle" | "installed" | "downloading" | "failed" | "unsupported";

export interface RustInstallStatus {
  state: RustInstallState;
  detail?: string;
}

let status: RustInstallStatus = { state: "idle" };
let inFlightPromise: Promise<boolean> | null = null;
let lastFailureAt = 0;

export function resolveReleaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin" && arch === "arm64") {
    return "silicon-harness-macos-arm64.tar.gz";
  }
  if (platform === "darwin" && arch === "x64") {
    return "silicon-harness-macos-x86_64.tar.gz";
  }
  if (platform === "linux" && arch === "x64") {
    return "silicon-harness-linux-x86_64.tar.gz";
  }
  return null;
}

export function parseSha256Sums(content: string, assetName: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Matches standard `shasum -a 256` / `sha256sum` output: "<64-hex>  <filename>" or "<64-hex> *<filename>"
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const digest = m[1].toLowerCase();
    const file = path.basename(m[2].trim());
    if (file === assetName) {
      return digest;
    }
  }
  return null;
}

export function getRustInstallStatus(): RustInstallStatus {
  if (hasRustEngine()) {
    return { state: "installed", detail: getManagedRustBinPath() };
  }
  return { ...status };
}

function findBinaryRecursive(dir: string, targetName: string): string | null {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === targetName) return full;
    if (entry.isDirectory()) {
      const nested = findBinaryRecursive(full, targetName);
      if (nested) return nested;
    }
  }
  return null;
}

async function fetchWithFallback(urls: string[], mode: "text" | "buffer"): Promise<string | Buffer> {
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        headers: { "User-Agent": "silicon-harness-installer" },
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        continue;
      }
      if (mode === "text") {
        return await res.text();
      }
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "download failed"));
}

export async function ensureRustEngineInstalled(version?: string): Promise<boolean> {
  if (hasRustEngine()) {
    status = { state: "installed", detail: getManagedRustBinPath() };
    return true;
  }
  // Never override an explicit SILICON_HARNESS_BIN path
  if (process.env.SILICON_HARNESS_BIN?.trim()) {
    return false;
  }
  if (inFlightPromise) {
    return inFlightPromise;
  }
  if (lastFailureAt > 0 && Date.now() - lastFailureAt < FAILURE_COOLDOWN_MS) {
    return false;
  }

  const assetName = resolveReleaseAssetName();
  if (!assetName) {
    status = {
      state: "unsupported",
      detail: `no prebuilt binary for ${process.platform}/${process.arch}`,
    };
    return false;
  }

  inFlightPromise = (async () => {
    status = { state: "downloading", detail: `downloading ${assetName}...` };
    let tmpDir: string | null = null;
    try {
      const bases: string[] = [];
      if (version && /^\d+\.\d+\.\d+/.test(version.trim())) {
        bases.push(`https://github.com/${REPO_SLUG}/releases/download/v${version.trim()}`);
      }
      bases.push(`https://github.com/${REPO_SLUG}/releases/latest/download`);

      const sumsText = (await fetchWithFallback(
        bases.map((b) => `${b}/SHA256SUMS.txt`),
        "text",
      )) as string;
      const expectedSha = parseSha256Sums(sumsText, assetName);
      if (!expectedSha) {
        throw new Error(`SHA256SUMS.txt missing checksum for ${assetName}`);
      }

      const tarBuf = (await fetchWithFallback(
        bases.map((b) => `${b}/${assetName}`),
        "buffer",
      )) as Buffer;
      const actualSha = crypto.createHash("sha256").update(tarBuf).digest("hex").toLowerCase();
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch for ${assetName}`);
      }

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "silicon-harness-dl-"));
      const tarPath = path.join(tmpDir, assetName);
      const extractDir = path.join(tmpDir, "extract");
      fs.mkdirSync(extractDir, { recursive: true });
      fs.writeFileSync(tarPath, tarBuf);

      await execFileAsync("tar", ["-xzf", tarPath, "-C", extractDir], { timeout: 20_000 });
      const binName = process.platform === "win32" ? "silicon-harness.exe" : "silicon-harness";
      const extractedBin = findBinaryRecursive(extractDir, binName);
      if (!extractedBin) {
        throw new Error(`Archive ${assetName} did not contain ${binName}`);
      }

      const destPath = getManagedRustBinPath();
      const destDir = path.dirname(destPath);
      fs.mkdirSync(destDir, { recursive: true });
      const stagedPath = path.join(destDir, `.tmp-${process.pid}-${Date.now()}-${binName}`);
      fs.copyFileSync(extractedBin, stagedPath);
      fs.chmodSync(stagedPath, 0o755);
      fs.renameSync(stagedPath, destPath);

      lastFailureAt = 0;
      status = { state: "installed", detail: destPath };
      return true;
    } catch (err) {
      lastFailureAt = Date.now();
      const msg = err instanceof Error ? err.message : String(err);
      status = { state: "failed", detail: msg };
      return false;
    } finally {
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
      inFlightPromise = null;
    }
  })();

  return inFlightPromise;
}
