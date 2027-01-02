import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomic } from "./rustBridge";

export type RemoteStreamEvent =
  | { type: "turn_start"; mode?: "mirror" | "direct"; sessionId?: string; ts?: number }
  | { type: "thinking_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_start"; name: string; label?: string; command?: string }
  | { type: "tool_end"; name: string; isErr?: boolean; preview?: string; badge?: string; elapsedMs?: number; output?: string }
  | { type: "turn_done" };

let cachedActive = false;
let cachedAtMs = 0;
const ACTIVE_CACHE_TTL_MS = 450;

function dataDir(): string {
  const custom = process.env.SILICON_HARNESS_HOME?.trim();
  return custom || path.join(os.homedir(), ".silicon-harness");
}

function stateFilePath(): string {
  return path.join(dataDir(), "remote-state.json");
}

export function getRemoteEventsPath(): string {
  return path.join(dataDir(), "remote-events.jsonl");
}

export function getRemoteCancelPath(): string {
  return path.join(dataDir(), "remote-cancel.json");
}

export function resetRemoteCacheForTest(): void {
  cachedActive = false;
  cachedAtMs = 0;
}

/**
 * Fast zero-overhead check (`statSync` + 450 ms TTL cache).
 * Returns `false` in < 0.05 ms when Remote Control is off.
 */
export function isRemoteActive(): boolean {
  const now = Date.now();
  if (now - cachedAtMs < ACTIVE_CACHE_TTL_MS) {
    return cachedActive;
  }
  cachedAtMs = now;
  try {
    const raw = fs.readFileSync(stateFilePath(), "utf8");
    const parsed = JSON.parse(raw) as { active?: boolean };
    cachedActive = Boolean(parsed.active);
  } catch {
    cachedActive = false;
  }
  return cachedActive;
}

export function readRemoteState(): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(stateFilePath(), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function emitRemoteEvent(event: RemoteStreamEvent): void {
  if (!isRemoteActive()) return;
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    const p = getRemoteEventsPath();
    const line = JSON.stringify({ ...event, ts: Date.now() }) + "\n";
    if (event.type === "turn_start") {
      fs.writeFileSync(p, line, "utf8");
    } else {
      fs.appendFileSync(p, line, "utf8");
    }
  } catch {
    // Non-fatal: never interrupt LM Studio generation
  }
}

export function requestRemoteCancel(): void {
  writeFileAtomic(getRemoteCancelPath(), JSON.stringify({ timestampMs: Date.now() }));
}

export function consumeRemoteCancel(turnStartedAtMs: number): boolean {
  if (!isRemoteActive()) return false;
  try {
    const raw = fs.readFileSync(getRemoteCancelPath(), "utf8");
    const parsed = JSON.parse(raw) as { timestampMs?: number };
    if (typeof parsed.timestampMs === "number" && parsed.timestampMs >= turnStartedAtMs) {
      fs.unlinkSync(getRemoteCancelPath());
      return true;
    }
  } catch {
    // File missing or unreadable
  }
  return false;
}

/**
 * Coalesces rapid token fragments (~50 ms) so remote streaming adds zero I/O overhead.
 */
export function createRemoteDeltaBatcher() {
  let thinkBuf = "";
  let textBuf = "";
  let lastFlushMs = 0;

  const flush = (force = false) => {
    if (!isRemoteActive()) {
      thinkBuf = "";
      textBuf = "";
      return;
    }
    const now = Date.now();
    if (!force && now - lastFlushMs < 50) return;
    lastFlushMs = now;
    if (thinkBuf) {
      emitRemoteEvent({ type: "thinking_delta", delta: thinkBuf });
      thinkBuf = "";
    }
    if (textBuf) {
      emitRemoteEvent({ type: "text_delta", delta: textBuf });
      textBuf = "";
    }
  };

  return {
    pushThinking(chunk: string) {
      if (!chunk || !isRemoteActive()) return;
      thinkBuf += chunk;
      flush(false);
    },
    pushText(chunk: string) {
      if (!chunk || !isRemoteActive()) return;
      textBuf += chunk;
      flush(false);
    },
    flush() {
      flush(true);
    },
  };
}
