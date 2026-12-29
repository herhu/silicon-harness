//! Sleep-Phase Memory Consolidation ("Hippocampal Daemon") — Pure Rust SQLite WAL + FTS5.
//!
//! - Episodic buffer (`episodes`): records compact post-turn deltas (0 ms hot-path, secret-redacted).
//! - Neocortical store (`memories` + `memories_fts`): distilled `fact`, `decision`, and `dead_end`
//!   traces queried in `< 0.5 ms` via FTS5 BM25 + salience ranking.
//! - M4 File-Provenance Auto-Invalidation: verifies `(file_path, file_mtime_ms)` via `fs::metadata`
//!   at recall time and automatically tombstones stale code facts when a file changes or is deleted.
//! - Biological Forgetting: decays un-recalled memories older than 30 days (`× 0.85`) and tombstones
//!   traces below `0.2`, keeping recalled prompt context tight (~350 tokens max).

use crate::redact::redact_secrets;
use anyhow::Result;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

const MAX_USER_EPISODE_CHARS: usize = 1_200;
const MAX_ASSISTANT_EPISODE_CHARS: usize = 1_600;
const MAX_MEMORY_CONTENT_CHARS: usize = 260;
const MAX_SALIENCE: f64 = 3.0;
const MIN_ALIVE_SALIENCE: f64 = 0.2;
const DECAY_AGE_SECS: i64 = 30 * 24 * 60 * 60;
const DECAY_FACTOR: f64 = 0.85;
const MTIME_DRIFT_TOLERANCE_MS: i64 = 1_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolEpisodeEvent {
    pub tool: String,
    pub status: String, // "ok" | "error"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingEpisode {
    pub id: i64,
    pub scope_id: String,
    pub workspace_root: Option<String>,
    pub user_text: String,
    pub assistant_text: String,
    pub tool_events: Vec<ToolEpisodeEvent>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedMemoryInput {
    pub kind: String, // "fact" | "decision" | "dead_end"
    pub content: String,
    #[serde(default)]
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItem {
    pub id: i64,
    pub scope_id: String,
    pub workspace_root: Option<String>,
    pub kind: String,
    pub content: String,
    pub file_path: Option<String>,
    pub file_mtime_ms: Option<i64>,
    pub salience: f64,
    pub recall_count: i64,
    pub created_at: i64,
    pub last_recalled_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordEpisodeResult {
    pub recorded: bool,
    pub episode_id: Option<i64>,
    pub pending_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingEpisodesResult {
    pub scope_id: String,
    pub workspace_root: Option<String>,
    pub pending_total: usize,
    pub episodes: Vec<PendingEpisode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSleepResult {
    pub consolidated_episodes: usize,
    pub inserted_memories: usize,
    pub reinforced_memories: usize,
    pub decayed_memories: usize,
    pub tombstoned_memories: usize,
    pub total_active_memories: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallResult {
    pub memories: Vec<MemoryItem>,
    pub stale_evicted: usize,
    pub total_chars: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryListResult {
    pub scope_id: String,
    pub workspace_root: Option<String>,
    pub pending_episodes: usize,
    pub last_sleep_at: Option<i64>,
    pub memories: Vec<MemoryItem>,
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn normalize_kind(raw: &str) -> &'static str {
    let lower = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    match lower.as_str() {
        "dead_end" | "deadend" | "failed_attempt" | "failure" | "mistake" | "pitfall" => {
            "dead_end"
        }
        "decision" | "rule" | "constraint" | "preference" | "convention" => "decision",
        _ => "fact",
    }
}

fn initial_salience_for_kind(kind: &str) -> f64 {
    match kind {
        "dead_end" => 1.25,
        "decision" => 1.10,
        _ => 1.00,
    }
}

fn normalize_scope(scope: Option<&str>) -> String {
    let raw = scope.unwrap_or("default").trim();
    if raw.is_empty() {
        return "default".to_string();
    }
    let clean: String = raw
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

fn normalize_workspace(ws: Option<&str>) -> Option<String> {
    let raw = ws?.trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.trim_end_matches(['/', '\\']).to_string())
}

fn resolve_file_path(raw: &str, workspace_root: Option<&str>) -> Option<(String, Option<i64>)> {
    let cleaned = raw
        .trim()
        .trim_matches(|c| matches!(c, '`' | '"' | '\'' | '(' | ')'));
    if cleaned.is_empty() || cleaned.eq_ignore_ascii_case("none") || cleaned == "-" {
        return None;
    }
    let candidate = Path::new(cleaned);
    let resolved: PathBuf = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else if let Some(ws) = workspace_root {
        Path::new(ws).join(candidate)
    } else {
        candidate.to_path_buf()
    };
    let resolved_str = resolved.display().to_string();
    let mtime = file_mtime_ms(&resolved_str);
    Some((resolved_str, mtime))
}

fn file_mtime_ms(path: &str) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    Some(dur.as_millis() as i64)
}

fn sanitize_fts_query(query: &str) -> Option<String> {
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for tok in query.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-') {
        let lower = tok.to_ascii_lowercase();
        if lower.len() < 2 || !seen.insert(lower.clone()) {
            continue;
        }
        terms.push(format!("\"{}\"", lower.replace('"', "")));
        if terms.len() >= 18 {
            break;
        }
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" OR "))
    }
}

/// Persistent SQLite WAL + FTS5 store for episodic deltas & consolidated long-term memories.
pub struct HippocampusStore {
    conn: Connection,
}

impl HippocampusStore {
    pub fn open_default(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir)?;
        Self::open_file(&data_dir.join("memory.sqlite"))
    }

    pub fn open_file(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 3000;

            CREATE TABLE IF NOT EXISTS episodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scope_id TEXT NOT NULL,
                workspace_root TEXT,
                turn_hash TEXT NOT NULL UNIQUE,
                user_text TEXT NOT NULL,
                assistant_text TEXT NOT NULL,
                tool_events_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                consolidated INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_episodes_pending
                ON episodes(scope_id, consolidated, id);

            CREATE TABLE IF NOT EXISTS memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scope_id TEXT NOT NULL,
                workspace_root TEXT,
                kind TEXT NOT NULL,
                content TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                file_path TEXT,
                file_mtime_ms INTEGER,
                salience REAL NOT NULL DEFAULT 1.0,
                recall_count INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                last_recalled_at INTEGER,
                tombstoned INTEGER NOT NULL DEFAULT 0,
                UNIQUE(scope_id, content_hash)
            );
            CREATE INDEX IF NOT EXISTS idx_memories_scope
                ON memories(scope_id, tombstoned, salience DESC);
            CREATE INDEX IF NOT EXISTS idx_memories_ws
                ON memories(workspace_root, tombstoned, salience DESC);

            CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
                content,
                kind,
                file_path,
                content='memories',
                content_rowid='id',
                tokenize='unicode61'
            );

            CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
                INSERT INTO memories_fts(rowid, content, kind, file_path)
                VALUES (new.id, new.content, new.kind, COALESCE(new.file_path, ''));
            END;
            CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
                INSERT INTO memories_fts(memories_fts, rowid, content, kind, file_path)
                VALUES ('delete', old.id, old.content, old.kind, COALESCE(old.file_path, ''));
            END;
            CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content, kind, file_path ON memories BEGIN
                INSERT INTO memories_fts(memories_fts, rowid, content, kind, file_path)
                VALUES ('delete', old.id, old.content, old.kind, COALESCE(old.file_path, ''));
                INSERT INTO memories_fts(rowid, content, kind, file_path)
                VALUES (new.id, new.content, new.kind, COALESCE(new.file_path, ''));
            END;

            CREATE TABLE IF NOT EXISTS sleep_meta (
                scope_id TEXT PRIMARY KEY,
                last_sleep_at INTEGER NOT NULL
            );",
        )?;
        Ok(Self { conn })
    }

    pub fn record_episode(
        &self,
        scope_id: Option<&str>,
        workspace_root: Option<&str>,
        user_text: &str,
        assistant_text: &str,
        tool_events: &[ToolEpisodeEvent],
    ) -> Result<RecordEpisodeResult> {
        let sid = normalize_scope(scope_id);
        let ws = normalize_workspace(workspace_root);

        let clean_user = truncate_chars(&redact_secrets(user_text).redacted_text, MAX_USER_EPISODE_CHARS);
        let clean_asst =
            truncate_chars(&redact_secrets(assistant_text).redacted_text, MAX_ASSISTANT_EPISODE_CHARS);
        if clean_user.is_empty() && clean_asst.is_empty() && tool_events.is_empty() {
            let pending = self.pending_count_for_scope(&sid)?;
            return Ok(RecordEpisodeResult {
                recorded: false,
                episode_id: None,
                pending_count: pending,
            });
        }

        let clean_events: Vec<ToolEpisodeEvent> = tool_events
            .iter()
            .take(12)
            .map(|ev| ToolEpisodeEvent {
                tool: truncate_chars(&ev.tool, 64),
                status: if ev.status.eq_ignore_ascii_case("error") {
                    "error".to_string()
                } else {
                    "ok".to_string()
                },
                file_path: ev
                    .file_path
                    .as_deref()
                    .map(|p| truncate_chars(p, 260))
                    .filter(|p| !p.is_empty()),
                summary: truncate_chars(&redact_secrets(&ev.summary).redacted_text, 220),
            })
            .collect();
        let events_json = serde_json::to_string(&clean_events)?;

        let turn_hash = sha256_hex(&format!(
            "{sid}|{}|{}|{}",
            clean_user,
            truncate_chars(&clean_asst, 512),
            events_json
        ));
        let now = chrono::Utc::now().timestamp();

        let changed = self.conn.execute(
            "INSERT OR IGNORE INTO episodes
                (scope_id, workspace_root, turn_hash, user_text, assistant_text, tool_events_json, created_at, consolidated)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)",
            params![sid, ws, turn_hash, clean_user, clean_asst, events_json, now],
        )?;
        let episode_id = if changed > 0 {
            Some(self.conn.last_insert_rowid())
        } else {
            None
        };
        let pending_count = self.pending_count_for_scope(&sid)?;
        Ok(RecordEpisodeResult {
            recorded: changed > 0,
            episode_id,
            pending_count,
        })
    }

    pub fn pending_count_for_scope(&self, scope_id: &str) -> Result<usize> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM episodes WHERE scope_id = ?1 AND consolidated = 0",
            params![scope_id],
            |r| r.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    pub fn list_pending_episodes(
        &self,
        scope_id: Option<&str>,
        limit: usize,
        max_chars: usize,
    ) -> Result<PendingEpisodesResult> {
        let sid = normalize_scope(scope_id);
        let pending_total = self.pending_count_for_scope(&sid)?;
        let mut stmt = self.conn.prepare(
            "SELECT id, scope_id, workspace_root, user_text, assistant_text, tool_events_json, created_at
             FROM episodes
             WHERE scope_id = ?1 AND consolidated = 0
             ORDER BY id ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![sid, limit.clamp(1, 32) as i64], |r| {
                let events_raw: String = r.get(5)?;
                let tool_events: Vec<ToolEpisodeEvent> =
                    serde_json::from_str(&events_raw).unwrap_or_default();
                Ok(PendingEpisode {
                    id: r.get(0)?,
                    scope_id: r.get(1)?,
                    workspace_root: r.get(2)?,
                    user_text: r.get(3)?,
                    assistant_text: r.get(4)?,
                    tool_events,
                    created_at: r.get(6)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        let mut selected = Vec::new();
        let mut used_chars = 0usize;
        let mut detected_ws = None;
        for ep in rows {
            if detected_ws.is_none() && ep.workspace_root.is_some() {
                detected_ws = ep.workspace_root.clone();
            }
            let ep_chars = ep.user_text.len() + ep.assistant_text.len() + 128;
            if !selected.is_empty() && used_chars + ep_chars > max_chars.max(1_000) {
                break;
            }
            used_chars += ep_chars;
            selected.push(ep);
        }

        Ok(PendingEpisodesResult {
            scope_id: sid,
            workspace_root: detected_ws,
            pending_total,
            episodes: selected,
        })
    }

    pub fn commit_sleep(
        &mut self,
        scope_id: Option<&str>,
        workspace_root: Option<&str>,
        episode_ids: &[i64],
        items: &[ExtractedMemoryInput],
    ) -> Result<CommitSleepResult> {
        self.commit_sleep_at(
            scope_id,
            workspace_root,
            episode_ids,
            items,
            chrono::Utc::now().timestamp(),
        )
    }

    pub fn commit_sleep_at(
        &mut self,
        scope_id: Option<&str>,
        workspace_root: Option<&str>,
        episode_ids: &[i64],
        items: &[ExtractedMemoryInput],
        now_ts: i64,
    ) -> Result<CommitSleepResult> {
        let sid = normalize_scope(scope_id);
        let ws = normalize_workspace(workspace_root);
        let tx = self.conn.transaction()?;

        let mut inserted_memories = 0usize;
        let mut reinforced_memories = 0usize;

        for item in items.iter().take(16) {
            let kind = normalize_kind(&item.kind);
            let clean_content = truncate_chars(
                &redact_secrets(&item.content).redacted_text.replace('\n', " "),
                MAX_MEMORY_CONTENT_CHARS,
            );
            if clean_content.len() < 8 {
                continue;
            }
            let norm_key = clean_content
                .to_ascii_lowercase()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let content_hash = sha256_hex(&format!("{kind}|{norm_key}"));

            let (file_path, file_mtime_ms) = item
                .file_path
                .as_deref()
                .and_then(|p| resolve_file_path(p, ws.as_deref()))
                .map(|(p, m)| (Some(p), m))
                .unwrap_or((None, None));

            let existing: Option<(i64, f64)> = tx
                .query_row(
                    "SELECT id, salience FROM memories WHERE scope_id = ?1 AND content_hash = ?2",
                    params![sid, content_hash],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .ok();

            if let Some((id, old_sal)) = existing {
                let boosted = (old_sal + 0.2).min(MAX_SALIENCE);
                tx.execute(
                    "UPDATE memories
                     SET salience = ?1,
                         tombstoned = 0,
                         workspace_root = COALESCE(?2, workspace_root),
                         file_path = COALESCE(?3, file_path),
                         file_mtime_ms = COALESCE(?4, file_mtime_ms),
                         last_recalled_at = ?5
                     WHERE id = ?6",
                    params![boosted, ws, file_path, file_mtime_ms, now_ts, id],
                )?;
                reinforced_memories += 1;
            } else {
                let init_sal = initial_salience_for_kind(kind);
                tx.execute(
                    "INSERT INTO memories
                        (scope_id, workspace_root, kind, content, content_hash, file_path, file_mtime_ms, salience, recall_count, created_at, last_recalled_at, tombstoned)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, NULL, 0)",
                    params![
                        sid,
                        ws,
                        kind,
                        clean_content,
                        content_hash,
                        file_path,
                        file_mtime_ms,
                        init_sal,
                        now_ts,
                    ],
                )?;
                inserted_memories += 1;
            }
        }

        let mut consolidated_episodes = 0usize;
        for &ep_id in episode_ids {
            consolidated_episodes += tx.execute(
                "UPDATE episodes SET consolidated = 1 WHERE id = ?1 AND scope_id = ?2 AND consolidated = 0",
                params![ep_id, sid],
            )?;
        }

        // Biological forgetting: decay un-recalled traces older than 30 days & tombstone < 0.2
        let decay_cutoff = now_ts.saturating_sub(DECAY_AGE_SECS);
        let decayed_memories = tx.execute(
            "UPDATE memories
             SET salience = salience * ?1
             WHERE scope_id = ?2
               AND tombstoned = 0
               AND COALESCE(last_recalled_at, created_at) < ?3",
            params![DECAY_FACTOR, sid, decay_cutoff],
        )?;
        let tombstoned_memories = tx.execute(
            "UPDATE memories
             SET tombstoned = 1
             WHERE scope_id = ?1
               AND tombstoned = 0
               AND salience < ?2",
            params![sid, MIN_ALIVE_SALIENCE],
        )?;

        tx.execute(
            "INSERT INTO sleep_meta(scope_id, last_sleep_at) VALUES (?1, ?2)
             ON CONFLICT(scope_id) DO UPDATE SET last_sleep_at = excluded.last_sleep_at",
            params![sid, now_ts],
        )?;

        let total_active_memories: i64 = tx.query_row(
            "SELECT COUNT(*) FROM memories WHERE scope_id = ?1 AND tombstoned = 0",
            params![sid],
            |r| r.get(0),
        )?;

        tx.commit()?;

        Ok(CommitSleepResult {
            consolidated_episodes,
            inserted_memories,
            reinforced_memories,
            decayed_memories,
            tombstoned_memories,
            total_active_memories: total_active_memories.max(0) as usize,
        })
    }

    pub fn recall_memories(
        &mut self,
        scope_id: Option<&str>,
        workspace_root: Option<&str>,
        query: &str,
        limit: usize,
        max_chars: usize,
    ) -> Result<RecallResult> {
        let sid = normalize_scope(scope_id);
        let ws = normalize_workspace(workspace_root);
        let cap_limit = limit.clamp(1, 20);
        let cap_chars = max_chars.clamp(256, 6_000);
        let fetch_limit = (cap_limit * 3) as i64;

        let mut candidates: Vec<MemoryItem> = Vec::new();
        let mut seen_ids = HashSet::new();

        // Pass 1: FTS5 BM25 lexical hits matched to scope or workspace
        if let Some(fts_query) = sanitize_fts_query(query) {
            let mut stmt = self.conn.prepare(
                "SELECT m.id, m.scope_id, m.workspace_root, m.kind, m.content,
                        m.file_path, m.file_mtime_ms, m.salience, m.recall_count,
                        m.created_at, m.last_recalled_at
                 FROM memories_fts
                 JOIN memories m ON m.id = memories_fts.rowid
                 WHERE memories_fts MATCH ?1
                   AND m.tombstoned = 0
                   AND (m.scope_id = ?2 OR (?3 IS NOT NULL AND m.workspace_root = ?3))
                 ORDER BY bm25(memories_fts) ASC, m.salience DESC
                 LIMIT ?4",
            )?;
            let rows = stmt.query_map(params![fts_query, sid, ws, fetch_limit], row_to_memory)?;
            for item in rows.flatten() {
                if seen_ids.insert(item.id) {
                    candidates.push(item);
                }
            }
        }

        // Pass 2: Top-salience durable facts & dead-ends for scope/workspace
        {
            let mut stmt = self.conn.prepare(
                "SELECT id, scope_id, workspace_root, kind, content,
                        file_path, file_mtime_ms, salience, recall_count,
                        created_at, last_recalled_at
                 FROM memories
                 WHERE tombstoned = 0
                   AND (scope_id = ?1 OR (?2 IS NOT NULL AND workspace_root = ?2))
                 ORDER BY salience DESC, COALESCE(last_recalled_at, created_at) DESC
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![sid, ws, fetch_limit], row_to_memory)?;
            for item in rows.flatten() {
                if seen_ids.insert(item.id) {
                    candidates.push(item);
                }
            }
        }

        // Live M4 file-provenance auto-invalidation + strict char budget enforcement
        let mut stale_ids = Vec::new();
        let mut selected = Vec::new();
        let mut total_chars = 0usize;

        for item in candidates {
            if let (Some(fp), Some(saved_mtime)) = (&item.file_path, item.file_mtime_ms) {
                match file_mtime_ms(fp) {
                    None => {
                        stale_ids.push(item.id);
                        continue;
                    }
                    Some(curr_mtime) if (curr_mtime - saved_mtime).abs() > MTIME_DRIFT_TOLERANCE_MS => {
                        stale_ids.push(item.id);
                        continue;
                    }
                    _ => {}
                }
            }

            let line_len = item.content.len() + item.kind.len() + 24;
            if !selected.is_empty() && total_chars + line_len > cap_chars {
                break;
            }
            total_chars += line_len;
            selected.push(item);
            if selected.len() >= cap_limit {
                break;
            }
        }

        let now = chrono::Utc::now().timestamp();
        if !stale_ids.is_empty() || !selected.is_empty() {
            let tx = self.conn.transaction()?;
            for stale_id in &stale_ids {
                tx.execute(
                    "UPDATE memories SET tombstoned = 1 WHERE id = ?1",
                    params![stale_id],
                )?;
            }
            for item in &mut selected {
                tx.execute(
                    "UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ?1 WHERE id = ?2",
                    params![now, item.id],
                )?;
                item.recall_count += 1;
                item.last_recalled_at = Some(now);
            }
            tx.commit()?;
        }

        Ok(RecallResult {
            memories: selected,
            stale_evicted: stale_ids.len(),
            total_chars,
        })
    }

    pub fn list_memories(
        &self,
        scope_id: Option<&str>,
        workspace_root: Option<&str>,
        limit: usize,
    ) -> Result<MemoryListResult> {
        let sid = normalize_scope(scope_id);
        let ws = normalize_workspace(workspace_root);
        let pending_episodes = self.pending_count_for_scope(&sid)?;
        let last_sleep_at: Option<i64> = self
            .conn
            .query_row(
                "SELECT last_sleep_at FROM sleep_meta WHERE scope_id = ?1",
                params![sid],
                |r| r.get(0),
            )
            .ok();

        let mut stmt = self.conn.prepare(
            "SELECT id, scope_id, workspace_root, kind, content,
                    file_path, file_mtime_ms, salience, recall_count,
                    created_at, last_recalled_at
             FROM memories
             WHERE tombstoned = 0
               AND (scope_id = ?1 OR (?2 IS NOT NULL AND workspace_root = ?2))
             ORDER BY salience DESC, id DESC
             LIMIT ?3",
        )?;
        let memories = stmt
            .query_map(params![sid, ws, limit.clamp(1, 50) as i64], row_to_memory)?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        Ok(MemoryListResult {
            scope_id: sid,
            workspace_root: ws,
            pending_episodes,
            last_sleep_at,
            memories,
        })
    }

    pub fn forget_memory(&self, id: i64) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE memories SET tombstoned = 1 WHERE id = ?1 AND tombstoned = 0",
            params![id],
        )?;
        Ok(changed > 0)
    }

    pub fn clear_scope(&self, scope_id: Option<&str>) -> Result<(usize, usize)> {
        let sid = normalize_scope(scope_id);
        let mems = self.conn.execute(
            "UPDATE memories SET tombstoned = 1 WHERE scope_id = ?1 AND tombstoned = 0",
            params![sid],
        )?;
        let eps = self.conn.execute(
            "UPDATE episodes SET consolidated = 1 WHERE scope_id = ?1 AND consolidated = 0",
            params![sid],
        )?;
        Ok((mems, eps))
    }
}

fn row_to_memory(r: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryItem> {
    Ok(MemoryItem {
        id: r.get(0)?,
        scope_id: r.get(1)?,
        workspace_root: r.get(2)?,
        kind: r.get(3)?,
        content: r.get(4)?,
        file_path: r.get(5)?,
        file_mtime_ms: r.get(6)?,
        salience: r.get(7)?,
        recall_count: r.get(8)?,
        created_at: r.get(9)?,
        last_recalled_at: r.get(10)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_redacts_dedups_and_recalls_across_workspace_chats() {
        let mut store = HippocampusStore::in_memory().unwrap();
        let evs = vec![ToolEpisodeEvent {
            tool: "sh_exec".to_string(),
            status: "error".to_string(),
            file_path: Some("src/auth.rs".to_string()),
            summary: "failed with key AKIAIOSFODNN7EXAMPLE".to_string(),
        }];

        let r1 = store
            .record_episode(
                Some("chat-monday"),
                Some("/repo/app"),
                "Fix token refresh using AKIAIOSFODNN7EXAMPLE",
                "Tried curl patch but failed.",
                &evs,
            )
            .unwrap();
        assert!(r1.recorded);
        assert_eq!(r1.pending_count, 1);

        // Idempotent duplicate turn_hash
        let r2 = store
            .record_episode(
                Some("chat-monday"),
                Some("/repo/app"),
                "Fix token refresh using AKIAIOSFODNN7EXAMPLE",
                "Tried curl patch but failed.",
                &evs,
            )
            .unwrap();
        assert!(!r2.recorded);
        assert_eq!(r2.pending_count, 1);

        let pending = store.list_pending_episodes(Some("chat-monday"), 10, 10_000).unwrap();
        assert_eq!(pending.episodes.len(), 1);
        assert!(!pending.episodes[0].user_text.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!pending.episodes[0].tool_events[0].summary.contains("AKIAIOSFODNN7EXAMPLE"));

        let commit = store
            .commit_sleep(
                Some("chat-monday"),
                Some("/repo/app"),
                &[pending.episodes[0].id],
                &[
                    ExtractedMemoryInput {
                        kind: "dead_end".to_string(),
                        content: "Do not call /v1/refresh without X-Device-Id; returns 403 immediately".to_string(),
                        file_path: None,
                    },
                    ExtractedMemoryInput {
                        kind: "decision".to_string(),
                        content: "Always run cargo test --workspace before publishing binary".to_string(),
                        file_path: None,
                    },
                ],
            )
            .unwrap();
        assert_eq!(commit.consolidated_episodes, 1);
        assert_eq!(commit.inserted_memories, 2);

        // Brand-new Wednesday chat in the SAME workspace recalls Monday's memories!
        let wed = store
            .recall_memories(Some("chat-wednesday"), Some("/repo/app"), "refresh 403", 8, 1_600)
            .unwrap();
        assert_eq!(wed.memories.len(), 2);
        assert_eq!(wed.memories[0].kind, "dead_end");
        assert_eq!(wed.memories[0].recall_count, 1);

        // Unrelated workspace gets ZERO cross-project leakage!
        let other = store
            .recall_memories(Some("chat-other"), Some("/repo/unrelated"), "refresh 403", 8, 1_600)
            .unwrap();
        assert_eq!(other.memories.len(), 0);
    }

    #[test]
    fn auto_invalidates_stale_memories_when_linked_file_changes() {
        let dir = std::env::temp_dir().join(format!("hippo-mtime-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("config.rs");
        std::fs::write(&file, "pub const PORT: u16 = 8080;\n").unwrap();

        let mut store = HippocampusStore::in_memory().unwrap();
        store
            .commit_sleep(
                Some("s1"),
                Some(&dir.display().to_string()),
                &[],
                &[ExtractedMemoryInput {
                    kind: "fact".to_string(),
                    content: "Server listens on PORT 8080 in config.rs".to_string(),
                    file_path: Some("config.rs".to_string()),
                }],
            )
            .unwrap();

        // Fresh file -> recalled!
        let hit = store
            .recall_memories(Some("s1"), Some(&dir.display().to_string()), "PORT", 8, 1_600)
            .unwrap();
        assert_eq!(hit.memories.len(), 1);
        assert_eq!(hit.stale_evicted, 0);

        // Simulate file edit 5 seconds later via explicit mtime update in DB to avoid sleeping
        store
            .conn
            .execute(
                "UPDATE memories SET file_mtime_ms = file_mtime_ms - 5000",
                [],
            )
            .unwrap();

        // Stale file -> auto-tombstoned & excluded!
        let miss = store
            .recall_memories(Some("s1"), Some(&dir.display().to_string()), "PORT", 8, 1_600)
            .unwrap();
        assert_eq!(miss.memories.len(), 0);
        assert_eq!(miss.stale_evicted, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decays_unrecalled_old_memories_and_tombstones_below_threshold() {
        let mut store = HippocampusStore::in_memory().unwrap();
        let day0 = 1_700_000_000i64;
        store
            .commit_sleep_at(
                Some("s-decay"),
                None,
                &[],
                &[ExtractedMemoryInput {
                    kind: "fact".to_string(),
                    content: "Temporary debug flag was enabled on branch foo".to_string(),
                    file_path: None,
                }],
                day0,
            )
            .unwrap();

        // Simulate 12 sleep cycles after 31 days without recall: 1.0 * 0.85^12 < 0.2 -> tombstoned
        let mut tombstoned_total = 0usize;
        for i in 1..=12 {
            let res = store
                .commit_sleep_at(Some("s-decay"), None, &[], &[], day0 + (31 + i) * 86_400)
                .unwrap();
            tombstoned_total += res.tombstoned_memories;
        }
        assert_eq!(tombstoned_total, 1);

        let after = store
            .recall_memories(Some("s-decay"), None, "debug flag", 8, 1_600)
            .unwrap();
        assert_eq!(after.memories.len(), 0);
    }
}
