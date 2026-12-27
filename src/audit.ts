import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getStateRoot, sanitizeScopeId } from "./scope";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditEntry {
  seq: number;
  timestamp: string;
  scopeId: string;
  event: string;
  tool: string;
  capability: string;
  verdict: "ALLOW" | "DENY" | "REDACTED" | "INFO";
  reason: string;
  redactions: number;
  prevHash: string;
  entryHash: string;
}

export interface AuditVerification {
  valid: boolean;
  entries: number;
  headHash: string;
  brokenAtSeq?: number;
  error?: string;
}

export function getAuditLogPath(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  return path.join(getStateRoot(), "audit", `${sid}.audit.jsonl`);
}

function computeEntryHash(entry: Omit<AuditEntry, "entryHash">): string {
  // Alphabetically sorted keys matching Rust `crates/core/src/audit.rs` 1:1
  const canonical = JSON.stringify({
    capability: entry.capability,
    event: entry.event,
    prevHash: entry.prevHash,
    reason: entry.reason,
    redactions: entry.redactions,
    scopeId: entry.scopeId,
    seq: entry.seq,
    timestamp: entry.timestamp,
    tool: entry.tool,
    verdict: entry.verdict,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Appends a tamper-evident hash-chained JSONL entry (`prevHash -> entryHash`).
 */
export function appendPolicyAudit(params: {
  scopeId?: string;
  event: string;
  tool: string;
  capability: string;
  verdict: "ALLOW" | "DENY" | "REDACTED" | "INFO";
  reason: string;
  redactions?: number;
}): AuditEntry {
  const sid = sanitizeScopeId(params.scopeId);
  const logPath = getAuditLogPath(sid);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  let lastSeq: number | undefined;
  let prevHash = GENESIS_HASH;
  if (fs.existsSync(logPath)) {
    try {
      const raw = fs.readFileSync(logPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        const parsed = JSON.parse(t) as Partial<AuditEntry>;
        if (typeof parsed.seq === "number" && typeof parsed.entryHash === "string") {
          lastSeq = parsed.seq;
          prevHash = parsed.entryHash;
        }
      }
    } catch {
      // Proceed from last valid entry
    }
  }

  const base: Omit<AuditEntry, "entryHash"> = {
    seq: lastSeq !== undefined ? lastSeq + 1 : 0,
    timestamp: new Date().toISOString(),
    scopeId: sid,
    event: params.event,
    tool: params.tool,
    capability: params.capability,
    verdict: params.verdict,
    reason: params.reason,
    redactions: params.redactions ?? 0,
    prevHash,
  };
  const entry: AuditEntry = {
    ...base,
    entryHash: computeEntryHash(base),
  };

  const fd = fs.openSync(logPath, "a", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return entry;
}

/**
 * Cryptographically verifies the entire hash chain from `GENESIS_HASH` to head.
 * Detects any single-byte modification, insertion, or deletion.
 */
export function verifyPolicyAuditChain(scopeId?: string): AuditVerification {
  const logPath = getAuditLogPath(scopeId);
  if (!fs.existsSync(logPath)) {
    return { valid: true, entries: 0, headHash: GENESIS_HASH };
  }

  let expectedPrev = GENESIS_HASH;
  let expectedSeq = 0;
  let count = 0;

  try {
    const raw = fs.readFileSync(logPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      let rec: AuditEntry;
      try {
        rec = JSON.parse(t) as AuditEntry;
      } catch {
        return {
          valid: false,
          entries: count,
          headHash: expectedPrev,
          brokenAtSeq: expectedSeq,
          error: `corrupt JSON at seq ${expectedSeq}`,
        };
      }
      if (rec.seq !== expectedSeq || rec.prevHash !== expectedPrev) {
        return {
          valid: false,
          entries: count,
          headHash: expectedPrev,
          brokenAtSeq: expectedSeq,
          error: `chain link mismatch at seq ${expectedSeq}`,
        };
      }
      const recomputed = computeEntryHash({
        seq: rec.seq,
        timestamp: rec.timestamp,
        scopeId: rec.scopeId,
        event: rec.event,
        tool: rec.tool,
        capability: rec.capability,
        verdict: rec.verdict,
        reason: rec.reason,
        redactions: rec.redactions,
        prevHash: rec.prevHash,
      });
      if (rec.entryHash !== recomputed) {
        return {
          valid: false,
          entries: count,
          headHash: expectedPrev,
          brokenAtSeq: rec.seq,
          error: `hash tamper detected at seq ${rec.seq}`,
        };
      }
      expectedPrev = rec.entryHash;
      expectedSeq++;
      count++;
    }
    return { valid: true, entries: count, headHash: expectedPrev };
  } catch (err) {
    return {
      valid: false,
      entries: count,
      headHash: expectedPrev,
      brokenAtSeq: expectedSeq,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
