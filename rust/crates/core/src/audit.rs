//! Tamper-evident hash-chained policy audit log (v3.0 — Proof-Carrying Plan Execution).
//! Every entry chains `prev_hash -> entry_hash = sha256(canonical_json(entry_without_hash))`.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub seq: u64,
    pub timestamp: String,
    pub scope_id: String,
    pub event: String,
    pub tool: String,
    pub capability: String,
    pub verdict: String,
    pub reason: String,
    pub redactions: usize,
    pub prev_hash: String,
    pub entry_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditVerification {
    pub valid: bool,
    pub entries: usize,
    pub head_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broken_at_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn sanitize_scope(scope_id: &str) -> String {
    let clean: String = scope_id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(40)
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean
    }
}

pub fn audit_log_path(data_dir: &Path, scope_id: &str) -> PathBuf {
    data_dir
        .join("audit")
        .join(format!("{}.audit.jsonl", sanitize_scope(scope_id)))
}

fn compute_entry_hash(entry: &AuditEntry) -> String {
    let canonical = serde_json::json!({
        "capability": entry.capability,
        "event": entry.event,
        "prevHash": entry.prev_hash,
        "reason": entry.reason,
        "redactions": entry.redactions,
        "scopeId": entry.scope_id,
        "seq": entry.seq,
        "timestamp": entry.timestamp,
        "tool": entry.tool,
        "verdict": entry.verdict,
    });
    let payload = serde_json::to_string(&canonical).unwrap_or_default();
    let mut h = Sha256::new();
    h.update(payload.as_bytes());
    hex::encode(h.finalize())
}

#[allow(clippy::too_many_arguments)]
pub fn append_audit_entry(
    data_dir: &Path,
    scope_id: &str,
    event: &str,
    tool: &str,
    capability: &str,
    verdict: &str,
    reason: &str,
    redactions: usize,
) -> Result<AuditEntry> {
    let log_path = audit_log_path(data_dir, scope_id);
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let mut last_seq: Option<u64> = None;
    let mut prev_hash = GENESIS_HASH.to_string();
    if log_path.exists() {
        let f = fs::File::open(&log_path)?;
        for line in BufReader::new(f).lines().map_while(Result::ok) {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            if let Ok(rec) = serde_json::from_str::<AuditEntry>(t) {
                last_seq = Some(rec.seq);
                prev_hash = rec.entry_hash;
            }
        }
    }

    let mut entry = AuditEntry {
        seq: last_seq.map(|s| s + 1).unwrap_or(0),
        timestamp: chrono::Utc::now().to_rfc3339(),
        scope_id: sanitize_scope(scope_id),
        event: event.to_string(),
        tool: tool.to_string(),
        capability: capability.to_string(),
        verdict: verdict.to_string(),
        reason: reason.to_string(),
        redactions,
        prev_hash,
        entry_hash: String::new(),
    };
    entry.entry_hash = compute_entry_hash(&entry);

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)?;
    writeln!(file, "{}", serde_json::to_string(&entry)?)?;
    file.sync_all()?;
    Ok(entry)
}

pub fn verify_audit_chain(data_dir: &Path, scope_id: &str) -> AuditVerification {
    let log_path = audit_log_path(data_dir, scope_id);
    if !log_path.exists() {
        return AuditVerification {
            valid: true,
            entries: 0,
            head_hash: GENESIS_HASH.to_string(),
            broken_at_seq: None,
            error: None,
        };
    }

    let Ok(f) = fs::File::open(&log_path) else {
        return AuditVerification {
            valid: false,
            entries: 0,
            head_hash: GENESIS_HASH.to_string(),
            broken_at_seq: Some(0),
            error: Some("failed to open audit log".to_string()),
        };
    };

    let mut expected_prev = GENESIS_HASH.to_string();
    let mut expected_seq = 0u64;
    let mut count = 0usize;

    for line in BufReader::new(f).lines().map_while(Result::ok) {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(rec) = serde_json::from_str::<AuditEntry>(t) else {
            return AuditVerification {
                valid: false,
                entries: count,
                head_hash: expected_prev,
                broken_at_seq: Some(expected_seq),
                error: Some(format!("corrupt JSON at seq {expected_seq}")),
            };
        };
        if rec.seq != expected_seq || rec.prev_hash != expected_prev {
            return AuditVerification {
                valid: false,
                entries: count,
                head_hash: expected_prev,
                broken_at_seq: Some(expected_seq),
                error: Some(format!(
                    "chain link mismatch at seq {expected_seq} (got seq={} prev={})",
                    rec.seq, rec.prev_hash
                )),
            };
        }
        let recomputed = compute_entry_hash(&rec);
        if rec.entry_hash != recomputed {
            return AuditVerification {
                valid: false,
                entries: count,
                head_hash: expected_prev,
                broken_at_seq: Some(rec.seq),
                error: Some(format!("hash tamper detected at seq {}", rec.seq)),
            };
        }
        expected_prev = rec.entry_hash;
        expected_seq += 1;
        count += 1;
    }

    AuditVerification {
        valid: true,
        entries: count,
        head_hash: expected_prev,
        broken_at_seq: None,
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_chain_verifies_and_detects_single_byte_tampering() {
        let tmp = std::env::temp_dir().join(format!("silicon-audit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let e0 = append_audit_entry(&tmp, "chat-a", "plan_guard", "sh_read", "read_workspace", "ALLOW", "ok", 0).unwrap();
        let e1 = append_audit_entry(&tmp, "chat-a", "plan_guard", "sh_exec", "process_exec", "DENY", "blocked", 0).unwrap();
        assert_eq!(e0.seq, 0);
        assert_eq!(e1.seq, 1);
        assert_eq!(e1.prev_hash, e0.entry_hash);

        let v_ok = verify_audit_chain(&tmp, "chat-a");
        assert!(v_ok.valid);
        assert_eq!(v_ok.entries, 2);

        // Tamper with a single word in the log file
        let p = audit_log_path(&tmp, "chat-a");
        let raw = fs::read_to_string(&p).unwrap().replace("DENY", "ALLOW");
        fs::write(&p, raw).unwrap();

        let v_bad = verify_audit_chain(&tmp, "chat-a");
        assert!(!v_bad.valid);
        assert_eq!(v_bad.broken_at_seq, Some(1));
        let _ = fs::remove_dir_all(&tmp);
    }
}
