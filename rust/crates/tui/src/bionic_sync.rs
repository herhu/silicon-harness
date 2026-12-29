use crate::mcp_server::update_live_hud_fields;
use anyhow::Result;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use silicon_core::hippocampus::{HippocampusStore, ToolEpisodeEvent};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn default_bionic_root() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".lmstudio")
        .join("apps")
        .join("bionic")
}

fn load_sync_state(data_dir: &Path) -> BTreeMap<String, i64> {
    let path = data_dir.join("bionic-sync-state.json");
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<BTreeMap<String, i64>>(&s).ok())
        .unwrap_or_default()
}

fn save_sync_state(data_dir: &Path, state: &BTreeMap<String, i64>) -> Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let path = data_dir.join("bionic-sync-state.json");
    let tmp = data_dir.join(format!("bionic-sync-state.json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, serde_json::to_string_pretty(state)?)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

fn find_bionic_dbs(bionic_root: &Path) -> Vec<(PathBuf, Option<String>)> {
    let mut out = Vec::new();
    let projects_dir = bionic_root.join("projects");
    let Ok(entries) = std::fs::read_dir(&projects_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let proj_path = entry.path();
        if !proj_path.is_dir() {
            continue;
        }
        let db = proj_path.join(".internal").join("ng-sessions.sqlite");
        if db.is_file() {
            let ws_dir = proj_path.join("workspace");
            let ws_opt = if ws_dir.is_dir() {
                Some(ws_dir.display().to_string())
            } else {
                None
            };
            out.push((db, ws_opt));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn extract_text_parts(parts: &[Value]) -> String {
    let mut out = Vec::new();
    for p in parts {
        if p.get("type").and_then(|v| v.as_str()) == Some("text")
            && let Some(t) = p.get("text").and_then(|v| v.as_str())
        {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
    }
    out.join("\n")
}

fn ingest_single_db(
    db_path: &Path,
    workspace_root: Option<&str>,
    cursor: i64,
    store: &HippocampusStore,
) -> Result<(usize, i64)> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_millis(1_000))?;

    // Only ingest up through the last completed assistantTurnEnd boundary so in-progress turns wait cleanly.
    let max_turn_end: Option<i64> = conn.query_row(
        "SELECT MAX(rowid) FROM chat_entries
         WHERE json_extract(entry_json, '$.type') = 'forkPoint'
           AND json_extract(entry_json, '$.forkPoint') = 'assistantTurnEnd'",
        [],
        |r| r.get(0),
    )?;
    let Some(cutoff) = max_turn_end else {
        return Ok((0, cursor));
    };
    if cutoff <= cursor {
        return Ok((0, cursor));
    }

    let mut stmt = conn.prepare(
        "SELECT rowid, entry_json FROM chat_entries
         WHERE rowid > ?1 AND rowid <= ?2
         ORDER BY rowid ASC",
    )?;
    let rows = stmt.query_map([cursor, cutoff], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })?;

    let mut ingested = 0usize;
    let mut user_chunks: Vec<String> = Vec::new();
    let mut asst_chunks: Vec<String> = Vec::new();
    let mut tool_events: Vec<ToolEpisodeEvent> = Vec::new();

    for row in rows {
        let Ok((_rowid, raw)) = row else { continue };
        let Ok(entry) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let entry_type = entry.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match entry_type {
            "message" => {
                let role = entry
                    .get("message")
                    .and_then(|m| m.get("role"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let parts = entry
                    .get("message")
                    .and_then(|m| m.get("parts"))
                    .and_then(|v| v.as_array())
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                match role {
                    "user" => {
                        let txt = extract_text_parts(parts);
                        if !txt.is_empty() {
                            user_chunks.push(txt);
                        }
                    }
                    "assistant" => {
                        let txt = extract_text_parts(parts);
                        if !txt.is_empty() {
                            asst_chunks.push(txt);
                        }
                        for p in parts {
                            if p.get("type").and_then(|v| v.as_str()) == Some("toolCallRequest") {
                                let name = p
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("tool");
                                let summary = p
                                    .get("parameters")
                                    .and_then(|v| v.get("command").or_else(|| v.get("tool_name")))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                tool_events.push(ToolEpisodeEvent {
                                    tool: name.to_string(),
                                    status: "ok".to_string(),
                                    file_path: None,
                                    summary,
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
            "forkPoint" => {
                if entry.get("forkPoint").and_then(|v| v.as_str()) == Some("assistantTurnEnd") {
                    let user_text = user_chunks.join("\n").trim().to_string();
                    let asst_text = asst_chunks.join("\n").trim().to_string();
                    let is_trivial =
                        user_text.chars().count() <= 12 && tool_events.is_empty();
                    if !is_trivial && (!user_text.is_empty() || !asst_text.is_empty()) {
                        let rec = store.record_episode(
                            Some("bionic"),
                            workspace_root,
                            &user_text,
                            &asst_text,
                            &tool_events,
                        )?;
                        if rec.recorded {
                            ingested += 1;
                        }
                    }
                    user_chunks.clear();
                    asst_chunks.clear();
                    tool_events.clear();
                }
            }
            _ => {}
        }
    }

    Ok((ingested, cutoff))
}

fn global_counts(data_dir: &Path) -> (u64, u64) {
    let db_path = data_dir.join("memory.sqlite");
    let Ok(conn) = Connection::open(&db_path) else {
        return (0, 0);
    };
    let _ = conn.busy_timeout(Duration::from_millis(1_000));
    let active_mem: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM memories WHERE tombstoned = 0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let pending_ep: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM episodes WHERE consolidated = 0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    (active_mem.max(0) as u64, pending_ep.max(0) as u64)
}

/// Scans Bionic project `ng-sessions.sqlite` files read-only, ingests newly completed turns
/// into `~/.silicon-harness/memory.sqlite`, and updates live counts in `live-hud-bionic.json`.
pub fn run_sync_bionic_sleep(data_dir: &Path, bionic_root_override: Option<&Path>) -> Result<Value> {
    let owned_root = default_bionic_root();
    let bionic_root = bionic_root_override.unwrap_or(&owned_root);
    let store = HippocampusStore::open_default(data_dir)?;
    let mut state = load_sync_state(data_dir);
    let mut total_ingested = 0usize;

    for (db_path, ws_opt) in find_bionic_dbs(bionic_root) {
        let key = db_path.display().to_string();
        let cursor = *state.get(&key).unwrap_or(&0);
        if let Ok((ingested, new_cursor)) =
            ingest_single_db(&db_path, ws_opt.as_deref(), cursor, &store)
        {
            total_ingested += ingested;
            if new_cursor > cursor {
                state.insert(key, new_cursor);
            }
        }
    }

    save_sync_state(data_dir, &state)?;
    let (total_memories, pending_episodes) = global_counts(data_dir);
    update_live_hud_fields(
        data_dir,
        None,
        None,
        None,
        Some(total_memories),
        Some(pending_episodes),
        None,
    );

    Ok(json!({
        "ingested": total_ingested,
        "pendingEpisodes": pending_episodes,
        "totalMemories": total_memories,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_bionic_ingests_completed_turns_skips_in_progress_and_is_idempotent() {
        let tmp = std::env::temp_dir().join(format!(
            "silicon-bionic-sync-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let data_dir = tmp.join("state");
        let db_dir = tmp.join("bionic/projects/proj-1/.internal");
        std::fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("ng-sessions.sqlite");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, is_transient INTEGER DEFAULT 0);
                 CREATE TABLE chat_entries (id TEXT PRIMARY KEY, entry_json TEXT NOT NULL);",
            )
            .unwrap();
            let entries = vec![
                // Trivial greeting turn -> skipped
                ("e1", json!({"type":"message","message":{"role":"user","parts":[{"type":"text","text":"hey"}]}})),
                ("e2", json!({"type":"message","message":{"role":"assistant","parts":[{"type":"text","text":"Hi!"}]}})),
                ("e3", json!({"type":"forkPoint","forkPoint":"assistantTurnEnd"})),
                // Real completed turn -> ingested
                ("e4", json!({"type":"message","message":{"role":"user","parts":[{"type":"text","text":"Fix the Swift Canvas type-checker timeout in macOS CI"}]}})),
                ("e5", json!({"type":"message","message":{"role":"assistant","parts":[{"type":"text","text":"Extracted drawParticles and drawPet helpers cleanly."}]}})),
                ("e6", json!({"type":"forkPoint","forkPoint":"assistantTurnEnd"})),
                // In-progress turn after last assistantTurnEnd -> skipped until complete
                ("e7", json!({"type":"message","message":{"role":"user","parts":[{"type":"text","text":"Still working on something longer here"}]}})),
            ];
            for (id, val) in entries {
                conn.execute(
                    "INSERT INTO chat_entries (id, entry_json) VALUES (?1, ?2)",
                    [id, &val.to_string()],
                )
                .unwrap();
            }
        }

        let r1 = run_sync_bionic_sleep(&data_dir, Some(&tmp.join("bionic"))).unwrap();
        assert_eq!(r1["ingested"], 1);
        assert_eq!(r1["pendingEpisodes"], 1);

        // Idempotent second run ingests 0 duplicates
        let r2 = run_sync_bionic_sleep(&data_dir, Some(&tmp.join("bionic"))).unwrap();
        assert_eq!(r2["ingested"], 0);
        assert_eq!(r2["pendingEpisodes"], 1);

        let hud: Value = serde_json::from_str(
            &std::fs::read_to_string(data_dir.join("live-hud-bionic.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(hud["memoriesPending"], 1);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
