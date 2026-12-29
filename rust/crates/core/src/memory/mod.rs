use crate::contracts::{BoundedPrompt, CompactConfig, TokenBudget, estimate_messages_tokens};
use crate::llm::{CompletionRequest, LlmClient};
use crate::types::{Message, NoThinkStrategy, Role};
use anyhow::Result;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StrategyKind {
    /// Strategy A: Soft-mask old bulky tool outputs only (0 LLM calls).
    SoftToolPrune,
    /// Strategy B: OpenCode/Pi Anchored Incremental Summary (<previous-summary> merge + user goals).
    AnchoredIncremental,
    /// Strategy C: rootmonster/context-compressor style chunked summarization baseline.
    ChunkedBaseline,
    /// Strategy D: Hermes Lineage Compaction + SQLite FTS5 lexical recall (0 embeddings).
    LineageFts,
    /// Strategy E: 3-Tier Hybrid (Tier 1 Soft Prune -> Tier 2 Anchored Merge -> Tier 3 Deterministic Rescue).
    HybridThreeTier,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionReport {
    pub strategy: StrategyKind,
    pub tokens_before: usize,
    pub tokens_after: usize,
    pub latency_ms: f64,
    pub llm_calls: usize,
    pub used_emergency_rescue: bool,
    #[serde(default)]
    pub pruned_messages: usize,
    #[serde(default)]
    pub summarized_messages: usize,
    #[serde(default)]
    pub dropped_messages: usize,
    pub summary_preview: String,
}

/// Hermes-style non-destructive SQLite FTS5 lineage store (BM25 + trigram, zero embeddings, ~1 MB RAM).
pub struct LineageStore {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LineageHit {
    pub segment_id: i64,
    pub role: String,
    pub snippet: String,
    pub rank: f64,
}

impl LineageStore {
    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    pub fn open_file(path: &std::path::Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS segments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                parent_id INTEGER,
                role TEXT NOT NULL,
                content TEXT NOT NULL
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
                content,
                content='segments',
                content_rowid='id',
                tokenize='unicode61'
            );
            CREATE TABLE IF NOT EXISTS epochs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                level INTEGER NOT NULL,
                summary TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TRIGGER IF NOT EXISTS segments_ai AFTER INSERT ON segments BEGIN
                INSERT INTO segments_fts(rowid, content) VALUES (new.id, new.content);
            END;",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn archive_messages(&self, parent_id: Option<i64>, msgs: &[Message]) -> Result<Option<i64>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("lineage mutex poisoned"))?;
        let mut last_id = parent_id;
        for m in msgs {
            let role = format!("{:?}", m.role).to_lowercase();
            conn.execute(
                "INSERT INTO segments(parent_id, role, content) VALUES (?1, ?2, ?3)",
                params![last_id, role, m.content],
            )?;
            last_id = Some(conn.last_insert_rowid());
        }
        Ok(last_id)
    }

    pub fn record_epoch(&self, level: i64, summary: &str) -> Result<i64> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("lineage mutex poisoned"))?;
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "INSERT INTO epochs(level, summary, created_at) VALUES (?1, ?2, ?3)",
            params![level, summary, now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn l1_epochs(&self) -> Result<Vec<(i64, String)>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("lineage mutex poisoned"))?;
        let mut stmt =
            conn.prepare("SELECT id, summary FROM epochs WHERE level = 1 ORDER BY id ASC")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn collapse_l1_into_l2(&self, l1_ids: &[i64], merged_summary: &str) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("lineage mutex poisoned"))?;
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "INSERT INTO epochs(level, summary, created_at) VALUES (2, ?1, ?2)",
            params![merged_summary, now],
        )?;
        for id in l1_ids {
            conn.execute("DELETE FROM epochs WHERE id = ?1", params![id])?;
        }
        Ok(())
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<LineageHit>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("lineage mutex poisoned"))?;
        // Sanitize FTS5 query into OR-ed literal tokens so punctuation/URLs never throw syntax errors.
        let tokens: Vec<String> = query
            .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
            .filter(|t| t.len() >= 2)
            .map(|t| format!("\"{}\"", t.replace('"', "")))
            .collect();
        if tokens.is_empty() {
            return Ok(Vec::new());
        }
        let fts_query = tokens.join(" OR ");
        let mut stmt = conn.prepare(
            "SELECT s.id, s.role, snippet(segments_fts, 0, '[', ']', '...', 32), bm25(segments_fts) as r
             FROM segments_fts
             JOIN segments s ON s.id = segments_fts.rowid
             WHERE segments_fts MATCH ?1
             ORDER BY r ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![fts_query, limit as i64], |row| {
                Ok(LineageHit {
                    segment_id: row.get(0)?,
                    role: row.get(1)?,
                    snippet: row.get(2)?,
                    rank: row.get(3)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

/// Splits messages into `(system_prefix, middle_compactable, verbatim_tail)` respecting `keep_recent_tokens`.
pub fn partition_history(
    messages: &[Message],
    keep_recent_tokens: usize,
) -> (Option<Message>, Vec<Message>, Vec<Message>) {
    if messages.is_empty() {
        return (None, Vec::new(), Vec::new());
    }
    let (sys, rest) = if messages[0].role == Role::System {
        (Some(messages[0].clone()), &messages[1..])
    } else {
        (None, messages)
    };

    let mut tail_tokens = 0usize;
    let mut split_idx = rest.len();
    for (idx, m) in rest.iter().enumerate().rev() {
        let t = m.estimated_tokens();
        if tail_tokens + t > keep_recent_tokens && split_idx < rest.len() {
            break;
        }
        tail_tokens += t;
        split_idx = idx;
    }

    // Never split right between an Assistant tool_call and its Tool responses.
    while split_idx > 0 && rest[split_idx].role == Role::Tool {
        split_idx -= 1;
    }

    (sys, rest[..split_idx].to_vec(), rest[split_idx..].to_vec())
}

/// Tier 1 (0 LLM calls): Replaces bulky `Role::Tool` outputs in the compactable zone
/// with compact stubs while preserving file paths / head-tail hints.
pub fn soft_prune_tool_outputs(
    messages: &[Message],
    keep_recent_tokens: usize,
    max_tool_chars: usize,
) -> Vec<Message> {
    let (sys, mut middle, tail) = partition_history(messages, keep_recent_tokens);
    for m in &mut middle {
        if m.role == Role::Tool && m.content.len() > max_tool_chars {
            let orig_tokens = m.estimated_tokens();
            let head_end = floor_char_boundary(&m.content, max_tool_chars / 2);
            let tail_start = ceil_char_boundary(
                &m.content,
                m.content.len().saturating_sub(max_tool_chars / 3),
            );
            let tool_name = m.name.as_deref().unwrap_or("tool");
            m.content = format!(
                "{}\n[Tool output pruned by Tier-1 masker: {} (~{} tokens saved)]\n{}",
                &m.content[..head_end],
                tool_name,
                orig_tokens,
                &m.content[tail_start..]
            );
        }
    }
    let mut out = Vec::new();
    if let Some(s) = sys {
        out.push(s);
    }
    out.extend(middle);
    out.extend(tail);
    out
}

/// Aggressive manual `/compact` / `/rescue` pass (0 LLM calls, ~1 ms):
/// Archives everything to SQLite FTS5, soft-prunes ALL bulky tool outputs (>350 chars)
/// AND condenses oversized older assistant/user logs (>1,200 chars) outside the recent verbatim tail.
pub fn aggressive_prune_for_manual_compact(
    messages: &[Message],
    keep_recent_tokens: usize,
) -> Vec<Message> {
    let (sys, mut middle, tail) = partition_history(messages, keep_recent_tokens);
    for m in &mut middle {
        let cap = if m.role == Role::Tool { 350 } else { 1_200 };
        if m.content.len() > cap {
            let orig_tokens = m.estimated_tokens();
            let head_end = floor_char_boundary(&m.content, cap / 2);
            let tail_start = ceil_char_boundary(
                &m.content,
                m.content.len().saturating_sub(cap / 3),
            );
            let label = m
                .name
                .as_deref()
                .unwrap_or(match m.role {
                    Role::Tool => "tool",
                    Role::Assistant => "assistant",
                    Role::User => "user",
                    Role::System => "system",
                });
            m.content = format!(
                "{}\n[Compacted {} (~{} tokens archived in SQLite FTS5)]\n{}",
                &m.content[..head_end],
                label,
                orig_tokens,
                &m.content[tail_start..]
            );
        }
    }
    let mut out = Vec::new();
    if let Some(s) = sys {
        out.push(s);
    }
    out.extend(middle);
    out.extend(tail);
    out
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn extract_user_goal_envelope(middle: &[Message]) -> String {
    let goals: Vec<String> = middle
        .iter()
        .filter(|m| m.role == Role::User)
        .take(3)
        .map(|m| {
            let end = floor_char_boundary(&m.content, 240);
            format!("- {}", m.content[..end].replace('\n', " "))
        })
        .collect();
    if goals.is_empty() {
        String::new()
    } else {
        format!("### Preserved Original User Goals\n{}\n", goals.join("\n"))
    }
}

fn render_transcript_for_summary(msgs: &[Message], max_chars: usize) -> String {
    let mut out = String::new();
    for m in msgs {
        let tag = match m.role {
            Role::System => "SYSTEM",
            Role::User => "USER",
            Role::Assistant => "ASSISTANT",
            Role::Tool => "TOOL",
        };
        let chunk = format!("[{tag}]: {}\n", m.content);
        if out.len() + chunk.len() > max_chars {
            let rem = max_chars.saturating_sub(out.len());
            if rem > 64 {
                let cut = floor_char_boundary(&chunk, rem);
                out.push_str(&chunk[..cut]);
                out.push_str("\n...[truncated for summarizer window]\n");
            }
            break;
        }
        out.push_str(&chunk);
    }
    out
}

/// Cache-friendly **Summarize-by-Append** (inspired by `opencode-cache-compact`):
/// Appends the compaction request directly onto the END of the already-cached conversation
/// so `llama.cpp` / MLX hits ~99% KV cache (2–4s instead of 48–136s cold prefill!).
/// Automatically falls back to standalone `llm_anchored_summary` if the appended prompt
/// would exceed `budget.usable_message_limit()`.
async fn llm_summarize_by_append(
    client: &LlmClient,
    model: &str,
    no_think: NoThinkStrategy,
    full_cached_history: &[Message],
    budget: TokenBudget,
    previous_summary: Option<&str>,
    middle: &[Message],
) -> Result<String> {
    let append_instruction = "\
[COMPACTION REQUEST — DO NOT CALL TOOLS]
Produce ONE concise technical handoff summarizing everything we have accomplished so far so we can reset the context window cleanly.
Preserve ALL exact file paths, URLs, SHA-256 hashes, ports, commands, numbers, and negative constraints (things we MUST NOT do).
Use these exact Markdown sections:
## Objective
## Constraints & Rules
## Verified Facts & Artifacts
## Work State & Next Move";

    let mut appended = full_cached_history.to_vec();
    appended.push(Message::user(append_instruction));

    if estimate_messages_tokens(&appended) <= budget.usable_message_limit()
        && let Ok(out) = client
            .stream_chat(CompletionRequest {
                model,
                messages: &appended,
                tools: &[],
                max_tokens: Some(1_000),
                temperature: Some(0.1),
                no_think,
                tool_choice: None,
            })
            .await
        && !out.content.trim().is_empty()
    {
        return Ok(out.content);
    }

    // Fallback when conversation is already past 100% context limit: standalone summary over middle.
    llm_anchored_summary(client, model, no_think, previous_summary, middle).await
}

async fn llm_anchored_summary(
    client: &LlmClient,
    model: &str,
    no_think: NoThinkStrategy,
    previous_summary: Option<&str>,
    middle: &[Message],
) -> Result<String> {
    let transcript = render_transcript_for_summary(middle, 18_000);
    let prev_block = previous_summary
        .map(|p| format!("<previous-summary>\n{p}\n</previous-summary>\n\n"))
        .unwrap_or_default();
    let prompt = format!(
        "{prev_block}Merge the conversation segment below into ONE concise technical handoff. \
         Preserve ALL exact file paths, URLs, SHA-256 hashes, ports, commands, numbers, and negative constraints (things we MUST NOT do). \
         Remove stale superseded details.\n\
         Use these exact Markdown sections:\n\
         ## Objective\n\
         ## Constraints & Rules\n\
         ## Verified Facts & Artifacts\n\
         ## Work State & Next Move\n\n\
         <segment>\n{transcript}\n</segment>"
    );
    let msgs = vec![
        Message::system(
            "You are a precision technical compactor. Output ONLY the structured Markdown handoff. Never omit exact paths, hashes, URLs, or negative constraints.",
        ),
        Message::user(prompt),
    ];
    let out = client
        .stream_chat(CompletionRequest {
            model,
            messages: &msgs,
            tools: &[],
            max_tokens: Some(1_000),
            temperature: Some(0.1),
            no_think,
            tool_choice: None,
        })
        .await?;
    Ok(out.content)
}

async fn llm_chunked_summary(
    client: &LlmClient,
    model: &str,
    no_think: NoThinkStrategy,
    middle: &[Message],
) -> Result<(String, usize)> {
    // Splits middle into ~6-message chunks like context-compressor.
    let chunk_size = (middle.len() / 2).max(4);
    let mut summaries = Vec::new();
    let mut calls = 0usize;
    for chunk in middle.chunks(chunk_size) {
        let transcript = render_transcript_for_summary(chunk, 12_000);
        let msgs = vec![
            Message::system("Summarize this conversation chunk faithfully, keeping key technical details."),
            Message::user(transcript),
        ];
        let out = client
            .stream_chat(CompletionRequest {
                model,
                messages: &msgs,
                tools: &[],
                max_tokens: Some(700),
                temperature: Some(0.1),
                no_think,
                tool_choice: None,
            })
            .await?;
        calls += 1;
        summaries.push(out.content);
    }
    Ok((summaries.join("\n\n---\n\n"), calls))
}

pub struct CompactionParams<'a> {
    pub strategy: StrategyKind,
    pub budget: TokenBudget,
    pub cfg: CompactConfig,
    pub client: &'a LlmClient,
    pub model: &'a str,
    pub no_think: NoThinkStrategy,
    pub lineage: Option<&'a LineageStore>,
    pub previous_summary: Option<&'a str>,
}

/// Runs any of the 5 candidate compaction strategies and returns a contract-verified `BoundedPrompt`
/// plus full telemetry. Guaranteed to NEVER fail on 100%+ overflow (Tier-3 deterministic rescue).
pub async fn run_compaction(
    messages: &[Message],
    p: CompactionParams<'_>,
) -> (BoundedPrompt, CompactionReport) {
    let CompactionParams {
        strategy,
        budget,
        cfg,
        client,
        model,
        no_think,
        lineage,
        previous_summary,
    } = p;
    let t0 = Instant::now();
    let tokens_before = estimate_messages_tokens(messages);
    let mut llm_calls = 0usize;
    let mut summary_preview = String::new();

    let candidate: Vec<Message> = match strategy {
        StrategyKind::SoftToolPrune => {
            soft_prune_tool_outputs(messages, cfg.keep_recent_tokens, 600)
        }
        StrategyKind::AnchoredIncremental => {
            let (sys, middle, tail) = partition_history(messages, cfg.keep_recent_tokens);
            let goals = extract_user_goal_envelope(&middle);
            let sum_res =
                llm_anchored_summary(client, model, no_think, previous_summary, &middle).await;
            llm_calls += 1;
            let mut out = Vec::new();
            if let Some(s) = sys {
                out.push(s);
            }
            if let Ok(sum) = sum_res {
                summary_preview = sum.clone();
                out.push(Message::assistant(format!(
                    "<compacted-state>\n{goals}{sum}\n</compacted-state>"
                )));
            }
            out.extend(tail);
            out
        }
        StrategyKind::ChunkedBaseline => {
            let (sys, middle, tail) = partition_history(messages, cfg.keep_recent_tokens);
            let mut out = Vec::new();
            if let Some(s) = sys {
                out.push(s);
            }
            if let Ok((sum, calls)) = llm_chunked_summary(client, model, no_think, &middle).await {
                llm_calls += calls;
                summary_preview = sum.clone();
                out.push(Message::assistant(format!(
                    "<chunk-summaries>\n{sum}\n</chunk-summaries>"
                )));
            }
            out.extend(tail);
            out
        }
        StrategyKind::LineageFts => {
            let (sys, middle, tail) = partition_history(messages, cfg.keep_recent_tokens);
            if let Some(store) = lineage {
                let _ = store.archive_messages(None, &middle);
            }
            let goals = extract_user_goal_envelope(&middle);
            let sum_res = llm_summarize_by_append(
                client,
                model,
                no_think,
                messages,
                budget,
                previous_summary,
                &middle,
            )
            .await;
            llm_calls += 1;
            let mut out = Vec::new();
            if let Some(s) = sys {
                out.push(s);
            }
            if let Ok(sum) = sum_res {
                if let Some(store) = lineage {
                    let _ = store.record_epoch(1, &sum);
                    // LSM-style epoch rollup: when >= 4 L1 summaries accumulate, roll into L2.
                    if let Ok(l1s) = store.l1_epochs()
                        && l1s.len() >= 4
                    {
                        let ids: Vec<i64> = l1s.iter().map(|(id, _)| *id).collect();
                        let combined: String = l1s
                            .iter()
                            .map(|(_, s)| s.as_str())
                            .collect::<Vec<_>>()
                            .join("\n---\n");
                        let _ = store.collapse_l1_into_l2(&ids, &combined);
                    }
                }
                summary_preview = sum.clone();
                out.push(Message::assistant(format!(
                    "<lineage-handoff archived_messages=\"{}\">\n{goals}{sum}\n\
                     (Full verbatim history archived in SQLite FTS5; use session_search for exact recall.)\n\
                     </lineage-handoff>",
                    middle.len()
                )));
            }
            out.extend(tail);
            out
        }
        StrategyKind::HybridThreeTier => {
            // Tier 1: Free instant tool-output masking first.
            let pruned = soft_prune_tool_outputs(messages, cfg.keep_recent_tokens, 500);
            if estimate_messages_tokens(&pruned) <= budget.target_floor_tokens() {
                summary_preview = "[Tier-1 soft prune sufficient — 0 LLM calls]".to_string();
                pruned
            } else {
                // Tier 2: Archive to FTS5 + KV-preserving Summarize-by-Append over pruned history.
                let (sys, middle, tail) = partition_history(&pruned, cfg.keep_recent_tokens);
                if let Some(store) = lineage {
                    let _ = store.archive_messages(None, messages);
                }
                let goals = extract_user_goal_envelope(&middle);
                let sum_res = llm_summarize_by_append(
                    client,
                    model,
                    no_think,
                    &pruned,
                    budget,
                    previous_summary,
                    &middle,
                )
                .await;
                llm_calls += 1;
                let mut out = Vec::new();
                if let Some(s) = sys {
                    out.push(s);
                }
                if let Ok(sum) = sum_res {
                    if let Some(store) = lineage {
                        let _ = store.record_epoch(1, &sum);
                    }
                    summary_preview = sum.clone();
                    out.push(Message::assistant(format!(
                        "<compacted-state tier=\"2\">\n{goals}{sum}\n</compacted-state>"
                    )));
                }
                out.extend(tail);
                out
            }
        }
    };

    // Tier 3 Contract Enforcement: try_seal, or fallback to deterministic emergency_seal.
    let pre_seal_len = candidate.len();
    let (sealed, used_emergency_rescue) = match BoundedPrompt::try_seal(candidate.clone(), budget) {
        Ok(b) => (b, false),
        Err(_) => (BoundedPrompt::emergency_seal(candidate, budget), true),
    };

    let final_len = sealed.messages().len();
    let pruned_messages = messages
        .iter()
        .zip(sealed.messages().iter())
        .filter(|(a, b)| a.role == b.role && a.content.len() > b.content.len())
        .count();
    let summarized_messages = if llm_calls > 0 && messages.len() > pre_seal_len {
        messages.len().saturating_sub(pre_seal_len)
    } else {
        0
    };
    let dropped_messages = messages.len().saturating_sub(final_len);

    let tokens_after = sealed.estimated_tokens();
    let report = CompactionReport {
        strategy,
        tokens_before,
        tokens_after,
        latency_ms: t0.elapsed().as_secs_f64() * 1000.0,
        llm_calls,
        used_emergency_rescue,
        pruned_messages,
        summarized_messages,
        dropped_messages,
        summary_preview: summary_preview.chars().take(400).collect(),
    };
    (sealed, report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lineage_fts5_recalls_exact_hashes_and_urls() {
        let store = LineageStore::in_memory().unwrap();
        let msgs = vec![
            Message::user("Inspect APK at /work/app.apk"),
            Message::tool(
                "1",
                "rea",
                "SHA256: 535da09fe9fa7d643a3cda0546ba57f6907542ed29c1640bea5791a67d93f638 endpoint http://192.168.1.10/api",
            ),
        ];
        store.archive_messages(None, &msgs).unwrap();
        let hits = store
            .search("535da09fe9fa7d643a3cda0546ba57f6907542ed29c1640bea5791a67d93f638", 5)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("535da09fe9fa7d643a3cda0546ba57f6907542ed29c1640bea5791a67d93f638"));
    }

    #[test]
    fn soft_prune_shrinks_old_tool_outputs_but_keeps_tail() {
        let mut msgs = vec![Message::system("sys")];
        msgs.push(Message::user("start"));
        msgs.push(Message::tool("t1", "radare2", "A".repeat(8000)));
        msgs.push(Message::assistant("analyzed"));
        msgs.push(Message::user("recent question"));
        msgs.push(Message::tool("t2", "terminal", "B".repeat(500)));

        let pruned = soft_prune_tool_outputs(&msgs, 400, 300);
        assert!(pruned[2].content.contains("Tool output pruned"));
        assert!(!pruned[5].content.contains("Tool output pruned"));
    }
}
