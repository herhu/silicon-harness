import { execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { getStateRoot } from "./scope";

const execFileAsync = promisify(execFile);
const LAUNCH_CHECK_INTERVAL_MS = 30_000;
let lastLaunchCheckMs = 0;

/**
 * Resolves the bundled Colo Swift source directory (repo checkout,
 * `.lmstudio/production.js` parent, or installed LM Studio plugin folder).
 * Falls back to legacy `macos/SiliconNotch` if present.
 */
export function resolveNotchSourceDir(): string | undefined {
  const candidates = [
    path.resolve(__dirname, "..", "macos", "Colo"),
    path.resolve(__dirname, "macos", "Colo"),
    path.join(
      os.homedir(),
      ".lmstudio",
      "extensions",
      "plugins",
      "hernanhumana",
      "silicon-harness",
      "macos",
      "Colo",
    ),
    path.resolve(__dirname, "..", "macos", "SiliconNotch"),
    path.resolve(__dirname, "macos", "SiliconNotch"),
    path.join(
      os.homedir(),
      ".lmstudio",
      "extensions",
      "plugins",
      "hernanhumana",
      "silicon-harness",
      "macos",
      "SiliconNotch",
    ),
  ];
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, "install.sh")) &&
      fs.existsSync(path.join(dir, "Sources", "AppMain.swift"))
    ) {
      return dir;
    }
  }
  return undefined;
}

/**
 * Finds the first valid installed Colo.app bundle (with legacy SiliconNotch.app fallback).
 * Accepts `customCandidates` for deterministic unit testing.
 */
export function findInstalledNotchApp(customCandidates?: string[]): string | undefined {
  let candidates: string[];
  if (customCandidates) {
    candidates = customCandidates;
  } else {
    if (process.platform !== "darwin") return undefined;
    candidates = [
      path.join(os.homedir(), "Applications", "Colo.app"),
      "/Applications/Colo.app",
      path.join(getStateRoot(), "Colo.app"),
      path.join(os.homedir(), "Applications", "SiliconNotch.app"),
      "/Applications/SiliconNotch.app",
      path.join(getStateRoot(), "SiliconNotch.app"),
    ];
    const srcDir = resolveNotchSourceDir();
    if (srcDir) {
      candidates.push(path.join(srcDir, "build", "Colo.app"));
      candidates.push(path.join(srcDir, "build", "SiliconNotch.app"));
    }
  }

  for (const appPath of candidates) {
    if (!appPath) continue;
    if (
      fs.existsSync(path.join(appPath, "Contents", "MacOS", "Colo")) ||
      fs.existsSync(path.join(appPath, "Contents", "MacOS", "SiliconNotch"))
    ) {
      return appPath;
    }
  }
  return undefined;
}

export function isNotchRunning(): boolean {
  if (process.platform !== "darwin") return false;
  for (const name of ["Colo", "SiliconNotch"]) {
    try {
      execFileSync("pgrep", ["-x", name], {
        timeout: 1_500,
        stdio: "ignore",
      });
      return true;
    } catch {
      // Check next binary name
    }
  }
  return false;
}

/**
 * Launches Colo.app in the background (`open -g`) with `--follow-lms`
 * if installed and not already running. Rate-limited unless `force` is true.
 * Never throws and never silently installs anything.
 */
export function ensureNotchLaunched(force = false): {
  launched: boolean;
  alreadyRunning: boolean;
  appPath?: string;
} {
  if (process.platform !== "darwin") {
    return { launched: false, alreadyRunning: false };
  }
  const now = Date.now();
  if (!force && now - lastLaunchCheckMs < LAUNCH_CHECK_INTERVAL_MS) {
    return { launched: false, alreadyRunning: false };
  }
  lastLaunchCheckMs = now;

  try {
    const appPath = findInstalledNotchApp();
    if (!appPath) {
      return { launched: false, alreadyRunning: false };
    }
    if (isNotchRunning()) {
      return { launched: false, alreadyRunning: true, appPath };
    }
    const child = spawn("open", ["-g", "-a", appPath, "--args", "--follow-lms"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return { launched: true, alreadyRunning: false, appPath };
  } catch {
    return { launched: false, alreadyRunning: false };
  }
}

export function quitNotchApp(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("osascript", ["-e", 'tell application "Colo" to quit'], {
      timeout: 3_000,
      stdio: "ignore",
    });
  } catch {
    // Fallback to pkill below
  }
  for (const name of ["Colo", "SiliconNotch"]) {
    try {
      execFileSync("pkill", ["-x", name], {
        timeout: 2_000,
        stdio: "ignore",
      });
    } catch {
      // Not running
    }
  }
  return !isNotchRunning();
}

export async function installNotchApp(): Promise<{
  ok: boolean;
  appPath?: string;
  message: string;
}> {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      message:
        "Colo is macOS-only (macOS 14+). On Windows/Linux, enable the built-in Bottom HUD Footer Card in plugin settings.",
    };
  }

  try {
    execFileSync("which", ["swiftc"], { timeout: 2_000, stdio: "ignore" });
  } catch {
    return {
      ok: false,
      message:
        "Xcode Command Line Tools (`swiftc`) are required. Run `xcode-select --install` in Terminal, then re-run `/colo install`.",
    };
  }

  const srcDir = resolveNotchSourceDir();
  if (!srcDir) {
    return {
      ok: false,
      message:
        "Bundled Colo source not found. Install via Terminal:\n" +
        "`curl -fsSL https://raw.githubusercontent.com/herhu/silicon-harness/main/macos/Colo/install.sh | bash`",
    };
  }

  const installScript = path.join(srcDir, "install.sh");
  try {
    const { stdout, stderr } = await execFileAsync("bash", [installScript], {
      timeout: 90_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const appPath = findInstalledNotchApp();
    const out = `${stdout}\n${stderr}`.trim();
    return {
      ok: true,
      appPath,
      message: out || `Installed ${appPath ?? "~/Applications/Colo.app"}`,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Failed to compile/install Colo: ${detail}`,
    };
  }
}
