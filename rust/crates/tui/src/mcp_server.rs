use crate::bridge::{HarnessRpcRequest, execute_sync_rpc};
use anyhow::Result;
use chrono::Utc;
use serde_json::{Value, json};
use silicon_core::harness_state::{HARNESS_VERSION, default_data_dir};
use silicon_core::hippocampus::ExtractedMemoryInput;
use std::path::Path;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const MAX_TOOL_OUTPUT_CHARS: usize = 16_000;
const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

/// Caps tool output at 16 KB (head 55% + tail ~45%) to protect local KV cache.
pub(crate) fn cap_tool_output(text: &str, max_chars: usize) -> String {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return text.to_string();
    }
    let head_len = (max_chars as f64 * 0.55) as usize;
    let tail_len = max_chars.saturating_sub(head_len + 160).max(256);
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text
        .chars()
        .skip(char_count.saturating_sub(tail_len))
        .collect();
    let omitted = char_count.saturating_sub(head_len + tail_len);
    format!(
        "{head}\n\n...[KV cap omitted {omitted} chars; narrow query or use sh_read offset/limit]...\n\n{tail}"
    )
}

pub(crate) fn update_live_hud_fields(
    data_dir: &Path,
    state: Option<&str>,
    active_tool: Option<Option<&str>>,
    status_line: Option<&str>,
    memories_consolidated: Option<u64>,
    memories_pending: Option<u64>,
    plan_status: Option<&str>,
) {
    // Isolated file so Bionic MCP calls NEVER contend with LM Studio's live-hud.json
    let hud_path = data_dir.join("live-hud-bionic.json");
    let mut obj = std::fs::read_to_string(&hud_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Map<String, Value>>(&s).ok())
        .unwrap_or_default();

    let now_ms = Utc::now().timestamp_millis();
    obj.insert("version".into(), json!(1));
    obj.insert("updatedAtMs".into(), json!(now_ms));
    obj.insert("engine".into(), json!("rust"));
    if let Some(st) = state {
        obj.insert("state".into(), json!(st));
    } else if !obj.contains_key("state") {
        obj.insert("state".into(), json!("idle"));
    }
    if let Some(line) = status_line {
        obj.insert("statusLine".into(), json!(line));
    } else if !obj.contains_key("statusLine") {
        obj.insert("statusLine".into(), json!("Bionic · Ready"));
    }
    if let Some(tool_opt) = active_tool {
        match tool_opt {
            Some(t) => {
                obj.insert("activeTool".into(), json!(t));
            }
            None => {
                obj.remove("activeTool");
            }
        }
    }
    if let Some(m) = memories_consolidated {
        obj.insert("memoriesConsolidated".into(), json!(m));
    }
    if let Some(p) = memories_pending {
        obj.insert("memoriesPending".into(), json!(p));
    }
    if let Some(ps) = plan_status {
        obj.insert("planStatus".into(), json!(ps));
    }

    if std::fs::create_dir_all(data_dir).is_ok()
        && let Ok(serialized) = serde_json::to_string(&obj)
    {
        let tmp = data_dir.join(format!(
            "live-hud-bionic.json.tmp-{}-{}",
            std::process::id(),
            now_ms
        ));
        if std::fs::write(&tmp, serialized).is_ok() {
            let _ = std::fs::rename(&tmp, &hud_path);
        }
    }
}

fn update_live_hud(
    data_dir: &Path,
    state: &str,
    active_tool: Option<&str>,
    status_line: &str,
    memories_consolidated: Option<u64>,
    memories_pending: Option<u64>,
    plan_status: Option<&str>,
) {
    update_live_hud_fields(
        data_dir,
        Some(state),
        Some(active_tool),
        Some(status_line),
        memories_consolidated,
        memories_pending,
        plan_status,
    );
}

fn is_companion_tool(name: &str) -> bool {
    matches!(
        name,
        "sh_memory_recall"
            | "sh_memory_record"
            | "sh_memory_list"
            | "sh_memory_sleep"
            | "sh_plan_save"
    )
}

fn sanitize_slug(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= max_len {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "plan".to_string()
    } else {
        trimmed
    }
}

fn sanitize_scope(raw: Option<&str>) -> String {
    let s = raw.unwrap_or("").trim();
    if s.is_empty() || s == "default" {
        return "default".to_string();
    }
    let clean: String = s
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

fn save_plan_to_disk(data_dir: &Path, args: &Value) -> Result<(Value, String)> {
    let title = opt_str(args, "title")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("missing required parameter: title"))?;
    let content = opt_str(args, "content")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("missing required parameter: content"))?;

    let raw_status = opt_str(args, "status").unwrap_or_else(|| "draft".to_string());
    let status = match raw_status.trim().to_ascii_lowercase().as_str() {
        "approved" => "approved",
        "saved" => "saved",
        _ => "draft",
    }
    .to_string();

    let scope = sanitize_scope(opt_str(args, "scope_id").as_deref());
    let plans_dir = if scope == "default" {
        data_dir.join("plans")
    } else {
        data_dir.join("scopes").join(&scope).join("plans")
    };
    std::fs::create_dir_all(&plans_dir)?;

    let now = Utc::now();
    let slug = sanitize_slug(&title, 48);
    let stem = format!("plan-{}-{slug}", now.timestamp());
    let file_name = format!("{stem}.md");
    let file_path = plans_dir.join(&file_name);

    let full_markdown = if content.starts_with("# ") {
        format!("{content}\n")
    } else {
        format!("# {title}\n\n{content}\n")
    };

    let tmp_md = plans_dir.join(format!(".tmp-{}-{stem}.md", std::process::id()));
    std::fs::write(&tmp_md, &full_markdown)?;
    std::fs::rename(&tmp_md, &file_path)?;

    let meta = json!({
        "id": stem,
        "goal": title,
        "status": status,
        "createdAt": now.to_rfc3339(),
        "filePath": file_path.display().to_string(),
    });
    let meta_path = plans_dir.join("active-plan.json");
    let tmp_meta = plans_dir.join(format!(".tmp-{}-active-plan.json", std::process::id()));
    std::fs::write(&tmp_meta, serde_json::to_string_pretty(&meta)?)?;
    std::fs::rename(&tmp_meta, &meta_path)?;

    let mut mirrored_path: Option<String> = None;
    if let Some(ws_raw) = opt_str(args, "workspace_root") {
        let ws = Path::new(ws_raw.trim());
        if ws.is_dir() {
            let mirror_dir = ws.join(".silicon").join("plans");
            if std::fs::create_dir_all(&mirror_dir).is_ok() {
                let target = mirror_dir.join(&file_name);
                let tmp_mirror = mirror_dir.join(format!(".tmp-{}-{stem}.md", std::process::id()));
                if std::fs::write(&tmp_mirror, &full_markdown).is_ok()
                    && std::fs::rename(&tmp_mirror, &target).is_ok()
                {
                    mirrored_path = Some(target.display().to_string());
                }
            }
        }
    }

    let result = json!({
        "saved": true,
        "id": stem,
        "title": title,
        "status": status,
        "scopeId": scope,
        "filePath": file_path.display().to_string(),
        "mirroredPath": mirrored_path,
    });
    Ok((result, status))
}

pub(crate) fn list_mcp_tools(memory_only: bool) -> Value {
    let mut tools = vec![
        json!({
            "name": "sh_memory_recall",
            "description": "Recall durable cross-session facts, decisions, and failed dead-ends shared with LM Studio (~0.8ms SQLite FTS5). Call at session start.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search keywords or topic" },
                    "scope_id": { "type": "string", "description": "Optional scope ID" },
                    "workspace_root": { "type": "string", "description": "Optional project directory path" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 30 },
                    "max_chars": { "type": "integer", "minimum": 200, "maximum": 12000 }
                },
                "required": ["query"]
            }
        }),
        json!({
            "name": "sh_memory_record",
            "description": "Save a durable architecture decision, repo constraint, or failed dead-end into the shared SQLite FTS5 memory store (persists across Bionic & LM Studio).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "content": { "type": "string", "description": "Concise durable fact/decision/dead-end" },
                    "kind": { "type": "string", "enum": ["fact", "decision", "dead_end"], "description": "Memory category (default: fact)" },
                    "scope_id": { "type": "string", "description": "Optional scope ID" },
                    "workspace_root": { "type": "string", "description": "Optional project directory path" },
                    "file_path": { "type": "string", "description": "Optional related file path for automatic mtime invalidation" }
                },
                "required": ["content"]
            }
        }),
        json!({
            "name": "sh_memory_list",
            "description": "List consolidated long-term memories in the shared Silicon Harness store.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope_id": { "type": "string" },
                    "workspace_root": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }
        }),
        json!({
            "name": "sh_memory_sleep",
            "description": "Consolidate pending Bionic episodes into durable shared memories (action='pending' to read unconsolidated turns, then action='commit' to persist distilled fact/decision/dead_end items).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["pending", "commit"] },
                    "scope_id": { "type": "string", "description": "Optional scope ID (default: bionic)" },
                    "workspace_root": { "type": "string" },
                    "episode_ids": { "type": "array", "items": { "type": "integer" } },
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "kind": { "type": "string", "enum": ["fact", "decision", "dead_end"] },
                                "content": { "type": "string" },
                                "file_path": { "type": "string" }
                            },
                            "required": ["kind", "content"]
                        }
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 32 }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": "sh_plan_save",
            "description": "Save a Markdown implementation plan into ~/.silicon-harness/plans/ (and mirror to <workspace_root>/.silicon/plans/) so it appears immediately in Colo's Plans tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Short plan title" },
                    "content": { "type": "string", "description": "Full Markdown plan body" },
                    "status": { "type": "string", "enum": ["draft", "approved", "saved"] },
                    "scope_id": { "type": "string" },
                    "workspace_root": { "type": "string" }
                },
                "required": ["title", "content"]
            }
        }),
    ];

    if !memory_only {
        tools.extend([
            json!({
                "name": "sh_exec",
                "description": "Run a shell command in its own process group (12-pattern safety floor, auto-backgrounds past 20s, 16KB KV-safe output cap).",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Shell command to run" },
                        "cwd": { "type": "string", "description": "Working directory" },
                        "wait_ms": { "type": "integer", "minimum": 1000, "maximum": 45000 },
                        "login_shell": { "type": "boolean" }
                    },
                    "required": ["command"]
                }
            }),
            json!({
                "name": "sh_job",
                "description": "Inspect, tail logs, list, or kill background shell jobs started by sh_exec.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["status", "tail", "list", "kill"] },
                        "job_id": { "type": "string" },
                        "tail_chars": { "type": "integer", "minimum": 500, "maximum": 16000 }
                    },
                    "required": ["action"]
                }
            }),
            json!({
                "name": "sh_read",
                "description": "Stream-read a bounded line range from a file (safe on huge files) or list a directory.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "cwd": { "type": "string" },
                        "offset": { "type": "integer", "minimum": 0 },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 800 },
                        "list_dir": { "type": "boolean" },
                        "show_hidden": { "type": "boolean" }
                    },
                    "required": ["path"]
                }
            }),
            json!({
                "name": "sh_grep",
                "description": "Parallel .gitignore-aware regex content search (capped at 16KB to protect KV cache).",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string" },
                        "path": { "type": "string" },
                        "cwd": { "type": "string" },
                        "max_results": { "type": "integer", "minimum": 1, "maximum": 200 }
                    },
                    "required": ["pattern"]
                }
            }),
            json!({
                "name": "sh_edit",
                "description": "9-stage FuzzyCascade snippet edit OR full atomic file write.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "cwd": { "type": "string" },
                        "old_string": { "type": "string" },
                        "new_string": { "type": "string" },
                        "write_content": { "type": "string" }
                    },
                    "required": ["path"]
                }
            }),
            json!({
                "name": "sh_web_search",
                "description": "Search the web (Brave/Tavily/SearXNG or zero-key DuckDuckGo) with BM25+RRF reranking, URL canonicalization, and host diversity.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "max_results": { "type": "integer", "minimum": 1, "maximum": 10 },
                        "domains": { "type": "array", "items": { "type": "string" } },
                        "provider": { "type": "string", "enum": ["auto", "duckduckgo", "brave", "tavily", "searxng"] }
                    },
                    "required": ["query"]
                }
            }),
            json!({
                "name": "sh_web_fetch",
                "description": "Fetch a public URL with SSRF+DNS pinning, Readability HTML->Markdown conversion, 30-min cache, and optional heading-aware BM25 focus extraction.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string" },
                        "focus": { "type": "string" },
                        "max_chars": { "type": "integer", "minimum": 500, "maximum": 16000 }
                    },
                    "required": ["url"]
                }
            }),
        ]);
    }

    json!({ "tools": tools })
}

fn opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
}

fn opt_usize(args: &Value, key: &str) -> Option<usize> {
    args.get(key)
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
}

fn opt_bool(args: &Value, key: &str) -> bool {
    args.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

struct HudDelta {
    memories_consolidated: Option<u64>,
    memories_pending: Option<u64>,
    plan_status: Option<String>,
}

fn dispatch_tool_sync(data_dir: &Path, name: &str, args: &Value) -> Result<(Value, HudDelta)> {
    if name == "sh_plan_save" {
        let (val, status) = save_plan_to_disk(data_dir, args)?;
        return Ok((
            val,
            HudDelta {
                memories_consolidated: None,
                memories_pending: None,
                plan_status: Some(status),
            },
        ));
    }

    let req = match name {
        "sh_memory_recall" => HarnessRpcRequest::MemoryRecall {
            scope_id: opt_str(args, "scope_id"),
            workspace_root: opt_str(args, "workspace_root"),
            query: opt_str(args, "query").unwrap_or_default(),
            limit: opt_usize(args, "limit"),
            max_chars: opt_usize(args, "max_chars"),
        },
        "sh_memory_record" => {
            let content = opt_str(args, "content")
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("missing required parameter: content"))?;
            let kind = opt_str(args, "kind").unwrap_or_else(|| "fact".to_string());
            let norm_kind = match kind.as_str() {
                "fact" | "decision" | "dead_end" => kind,
                _ => "fact".to_string(),
            };
            HarnessRpcRequest::MemoryCommitSleep {
                scope_id: opt_str(args, "scope_id"),
                workspace_root: opt_str(args, "workspace_root"),
                episode_ids: Vec::new(),
                items: vec![ExtractedMemoryInput {
                    kind: norm_kind,
                    content,
                    file_path: opt_str(args, "file_path"),
                }],
            }
        }
        "sh_memory_list" => HarnessRpcRequest::MemoryList {
            scope_id: opt_str(args, "scope_id"),
            workspace_root: opt_str(args, "workspace_root"),
            limit: opt_usize(args, "limit"),
        },
        "sh_memory_sleep" => {
            let action = opt_str(args, "action")
                .unwrap_or_else(|| "pending".to_string())
                .to_ascii_lowercase();
            let scope = opt_str(args, "scope_id").or_else(|| Some("bionic".to_string()));
            if action == "commit" {
                let episode_ids: Vec<i64> = args
                    .get("episode_ids")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|x| x.as_i64()).collect())
                    .unwrap_or_default();
                let items: Vec<ExtractedMemoryInput> = args
                    .get("items")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                HarnessRpcRequest::MemoryCommitSleep {
                    scope_id: scope,
                    workspace_root: opt_str(args, "workspace_root"),
                    episode_ids,
                    items,
                }
            } else {
                HarnessRpcRequest::MemoryPending {
                    scope_id: scope,
                    limit: opt_usize(args, "limit"),
                    max_chars: Some(10_000),
                }
            }
        }
        "sh_exec" => {
            let command = opt_str(args, "command")
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("missing required parameter: command"))?;
            HarnessRpcRequest::ToolExec {
                command,
                cwd: opt_str(args, "cwd"),
                wait_ms: args.get("wait_ms").and_then(|v| v.as_u64()),
                env: None,
                login_shell: opt_bool(args, "login_shell"),
            }
        }
        "sh_job" => {
            let action = opt_str(args, "action").unwrap_or_else(|| "list".to_string());
            HarnessRpcRequest::ToolJob {
                action,
                job_id: opt_str(args, "job_id"),
                tail_chars: opt_usize(args, "tail_chars"),
            }
        }
        "sh_read" => {
            let path = opt_str(args, "path")
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("missing required parameter: path"))?;
            HarnessRpcRequest::ToolRead {
                path,
                cwd: opt_str(args, "cwd"),
                offset: opt_usize(args, "offset"),
                limit: opt_usize(args, "limit"),
                list_dir: opt_bool(args, "list_dir"),
                show_hidden: opt_bool(args, "show_hidden"),
            }
        }
        "sh_grep" => {
            let pattern = opt_str(args, "pattern")
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("missing required parameter: pattern"))?;
            HarnessRpcRequest::ToolGrep {
                pattern,
                path: opt_str(args, "path"),
                cwd: opt_str(args, "cwd"),
                max_results: opt_usize(args, "max_results"),
            }
        }
        "sh_edit" => {
            let path = opt_str(args, "path")
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("missing required parameter: path"))?;
            HarnessRpcRequest::ToolEdit {
                path,
                cwd: opt_str(args, "cwd"),
                old_string: opt_str(args, "old_string"),
                new_string: opt_str(args, "new_string"),
                write_content: opt_str(args, "write_content"),
            }
        }
        other => anyhow::bail!("Unknown tool: {other}"),
    };

    let val = execute_sync_rpc(data_dir, req)?;
    let mem_total = val.get("totalActiveMemories").and_then(|v| v.as_u64());
    let mem_pending = val
        .get("pendingTotal")
        .or_else(|| val.get("pendingEpisodes"))
        .and_then(|v| v.as_u64())
        .or_else(|| {
            if name == "sh_memory_sleep" && val.get("consolidatedEpisodes").is_some() {
                Some(0)
            } else {
                None
            }
        });
    Ok((
        val,
        HudDelta {
            memories_consolidated: mem_total,
            memories_pending: mem_pending,
            plan_status: None,
        },
    ))
}

pub(crate) async fn handle_mcp_message(
    data_dir: &Path,
    msg: &Value,
    memory_only: bool,
) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications carry no `id` and never receive a response.
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let req_id = id.unwrap();

    let response = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "silicon-harness",
                    "version": HARNESS_VERSION
                }
            }
        }),
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": list_mcp_tools(memory_only)
        }),
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if memory_only && !is_companion_tool(&tool_name) {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": format!(
                                "Tool '{tool_name}' is disabled in --memory-only mode (use Bionic's built-in workspace tools)."
                            )
                        }],
                        "isError": true
                    }
                }));
            }
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            update_live_hud(
                data_dir,
                "tool",
                Some(&tool_name),
                &format!("Bionic · {tool_name}"),
                None,
                None,
                None,
            );

            if tool_name == "sh_web_search" {
                let domains = args.get("domains").and_then(Value::as_array).map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                });
                let resp = silicon_core::web::web_search(
                    data_dir,
                    silicon_core::web::WebSearchRequest {
                        query: opt_str(&args, "query").unwrap_or_default(),
                        max_results: opt_usize(&args, "max_results"),
                        domains,
                        provider: opt_str(&args, "provider"),
                        api_key: None,
                        searxng_url: None,
                    },
                )
                .await;
                update_live_hud(data_dir, "idle", None, "Bionic · Ready", None, None, None);
                let text = if resp.ok {
                    cap_tool_output(&resp.formatted, MAX_TOOL_OUTPUT_CHARS)
                } else {
                    format!("Error: {}", resp.error.unwrap_or_else(|| "Web search failed.".into()))
                };
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{ "type": "text", "text": text }],
                        "isError": !resp.ok
                    }
                }));
            }

            if tool_name == "sh_web_fetch" {
                let resp = silicon_core::web::web_fetch(
                    data_dir,
                    silicon_core::web::WebFetchRequest {
                        url: opt_str(&args, "url").unwrap_or_default(),
                        focus: opt_str(&args, "focus"),
                        max_chars: opt_usize(&args, "max_chars"),
                    },
                )
                .await;
                update_live_hud(data_dir, "idle", None, "Bionic · Ready", None, None, None);
                let text = if resp.ok {
                    cap_tool_output(&resp.content, MAX_TOOL_OUTPUT_CHARS)
                } else {
                    format!("Error: {}", resp.error.unwrap_or_else(|| "Web fetch failed.".into()))
                };
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{ "type": "text", "text": text }],
                        "isError": !resp.ok
                    }
                }));
            }

            let dir_owned = data_dir.to_path_buf();
            let name_owned = tool_name.clone();
            let res = tokio::task::spawn_blocking(move || {
                dispatch_tool_sync(&dir_owned, &name_owned, &args)
            })
            .await;

            match res {
                Ok(Ok((val, delta))) => {
                    update_live_hud(
                        data_dir,
                        "idle",
                        None,
                        "Bionic · Ready",
                        delta.memories_consolidated,
                        delta.memories_pending,
                        delta.plan_status.as_deref(),
                    );
                    let raw_text = serde_json::to_string_pretty(&val).unwrap_or_default();
                    let capped = cap_tool_output(&raw_text, MAX_TOOL_OUTPUT_CHARS);
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{ "type": "text", "text": capped }],
                            "isError": false
                        }
                    })
                }
                Ok(Err(err)) => {
                    update_live_hud(data_dir, "idle", None, "Bionic · Ready", None, None, None);
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("Error: {err}") }],
                            "isError": true
                        }
                    })
                }
                Err(join_err) => {
                    update_live_hud(data_dir, "idle", None, "Bionic · Ready", None, None, None);
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("Task panic: {join_err}") }],
                            "isError": true
                        }
                    })
                }
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {other}")
            }
        }),
    };

    Some(response)
}

/// Runs a zero-overhead MCP stdio JSON-RPC 2.0 server (`silicon-harness --mcp [--memory-only]`).
/// Never prints logs to `stdout` — `stdout` carries exclusively JSON-RPC lines.
pub async fn run_mcp_stdio_server(memory_only: bool) -> Result<()> {
    let data_dir = default_data_dir();
    let mut reader = BufReader::new(tokio::io::stdin());
    let mut stdout = tokio::io::stdout();
    let mut line = String::new();

    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Tolerate optional Content-Length framed MCP clients cleanly
        let json_payload = if let Some(len_str) = trimmed
            .strip_prefix("Content-Length:")
            .or_else(|| trimmed.strip_prefix("content-length:"))
        {
            let content_len: usize = len_str.trim().parse().unwrap_or(0);
            loop {
                line.clear();
                let h = reader.read_line(&mut line).await?;
                if h == 0 || line.trim().is_empty() {
                    break;
                }
            }
            if content_len == 0 {
                continue;
            }
            let mut buf = vec![0u8; content_len];
            tokio::io::AsyncReadExt::read_exact(&mut reader, &mut buf).await?;
            String::from_utf8_lossy(&buf).into_owned()
        } else {
            trimmed.to_string()
        };

        let msg: Value = match serde_json::from_str(&json_payload) {
            Ok(v) => v,
            Err(err) => {
                let parse_err = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {err}") }
                });
                let out = serde_json::to_string(&parse_err)?;
                stdout.write_all(out.as_bytes()).await?;
                stdout.write_all(b"\n").await?;
                stdout.flush().await?;
                continue;
            }
        };

        if let Some(resp) = handle_mcp_message(&data_dir, &msg, memory_only).await {
            let out = serde_json::to_string(&resp)?;
            stdout.write_all(out.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_oversized_tool_output_with_head_and_tail() {
        let big = format!("HEAD_MARKER_{}_TAIL_MARKER", "x".repeat(25_000));
        let capped = cap_tool_output(&big, 16_000);
        assert!(capped.len() < 16_200);
        assert!(capped.starts_with("HEAD_MARKER_"));
        assert!(capped.ends_with("_TAIL_MARKER"));
        assert!(capped.contains("KV cap omitted"));
    }

    #[tokio::test]
    async fn mcp_initialize_list_and_memory_roundtrip() {
        let tmp = std::env::temp_dir().join(format!(
            "silicon-mcp-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        let init = handle_mcp_message(
            &tmp,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
            false,
        )
        .await
        .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "silicon-harness");

        let list = handle_mcp_message(
            &tmp,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
            false,
        )
        .await
        .unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 12);

        let rec = handle_mcp_message(
            &tmp,
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "sh_memory_record",
                    "arguments": {
                        "content": "Always run pnpm test before pushing.",
                        "kind": "decision",
                        "scope_id": "mcp-test"
                    }
                }
            }),
            false,
        )
        .await
        .unwrap();
        assert_eq!(rec["result"]["isError"], false);

        let recall = handle_mcp_message(
            &tmp,
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "sh_memory_recall",
                    "arguments": {
                        "query": "pnpm test",
                        "scope_id": "mcp-test"
                    }
                }
            }),
            false,
        )
        .await
        .unwrap();
        assert_eq!(recall["result"]["isError"], false);
        let text = recall["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("pnpm test"));

        // Verify isolated live-hud-bionic.json was updated cleanly (never overwrites LM Studio live-hud.json)
        assert!(tmp.join("live-hud-bionic.json").exists());
        assert!(!tmp.join("live-hud.json").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn memory_only_exposes_five_companion_tools_and_blocks_workspace_tools() {
        let tmp = std::env::temp_dir().join(format!(
            "silicon-mcp-memonly-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        let list = handle_mcp_message(
            &tmp,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
            true,
        )
        .await
        .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 5);
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            vec![
                "sh_memory_recall",
                "sh_memory_record",
                "sh_memory_list",
                "sh_memory_sleep",
                "sh_plan_save"
            ]
        );

        let blocked = handle_mcp_message(
            &tmp,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "sh_exec", "arguments": { "command": "echo hi" } }
            }),
            true,
        )
        .await
        .unwrap();
        assert_eq!(blocked["result"]["isError"], true);
        assert!(
            blocked["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("--memory-only")
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn plan_save_writes_md_meta_and_mirror_safely() {
        let tmp = std::env::temp_dir().join(format!(
            "silicon-mcp-plan-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let ws = tmp.join("my-project");
        std::fs::create_dir_all(&ws).unwrap();

        let resp = handle_mcp_message(
            &tmp,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "sh_plan_save",
                    "arguments": {
                        "title": "../../Escape Test Plan",
                        "content": "## Steps\n1. Build cleanly",
                        "status": "draft",
                        "workspace_root": ws.display().to_string()
                    }
                }
            }),
            true,
        )
        .await
        .unwrap();
        assert_eq!(resp["result"]["isError"], false);
        let parsed: Value =
            serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        let file_path = parsed["filePath"].as_str().unwrap();
        let mirrored = parsed["mirroredPath"].as_str().unwrap();
        assert!(file_path.starts_with(&tmp.join("plans").display().to_string()));
        assert!(!file_path.contains(".."));
        assert!(Path::new(file_path).exists());
        assert!(Path::new(mirrored).exists());
        assert!(tmp.join("plans/active-plan.json").exists());
        let hud: Value =
            serde_json::from_str(&std::fs::read_to_string(tmp.join("live-hud-bionic.json")).unwrap())
                .unwrap();
        assert_eq!(hud["planStatus"], "draft");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn memory_sleep_pending_and_commit_roundtrip() {
        let tmp = std::env::temp_dir().join(format!(
            "silicon-mcp-sleep-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let store = silicon_core::hippocampus::HippocampusStore::open_default(&tmp).unwrap();
        let rec = store
            .record_episode(
                Some("bionic"),
                None,
                "Check why release build failed",
                "Extracted Canvas helpers to avoid Swift type-checker timeout",
                &[],
            )
            .unwrap();
        let ep_id = rec.episode_id.unwrap();

        let pending = handle_mcp_message(
            &tmp,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "sh_memory_sleep",
                    "arguments": { "action": "pending" }
                }
            }),
            true,
        )
        .await
        .unwrap();
        assert_eq!(pending["result"]["isError"], false);
        let p_json: Value =
            serde_json::from_str(pending["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(p_json["pendingTotal"], 1);

        let commit = handle_mcp_message(
            &tmp,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "sh_memory_sleep",
                    "arguments": {
                        "action": "commit",
                        "episode_ids": [ep_id],
                        "items": [{
                            "kind": "decision",
                            "content": "Extract complex SwiftUI Canvas closures into typed helpers for macOS 15 CI."
                        }]
                    }
                }
            }),
            true,
        )
        .await
        .unwrap();
        assert_eq!(commit["result"]["isError"], false);
        let c_json: Value =
            serde_json::from_str(commit["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(c_json["consolidatedEpisodes"], 1);
        assert_eq!(c_json["insertedMemories"], 1);

        let hud: Value =
            serde_json::from_str(&std::fs::read_to_string(tmp.join("live-hud-bionic.json")).unwrap())
                .unwrap();
        assert_eq!(hud["memoriesConsolidated"], 1);
        assert_eq!(hud["memoriesPending"], 0);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn mcp_memory_only_excludes_web_tools_and_full_mcp_includes_them() {
        let mem_only_resp = list_mcp_tools(true);
        let mem_only_tools = mem_only_resp["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect::<Vec<_>>();
        assert!(!mem_only_tools.contains(&"sh_web_search"));
        assert!(!mem_only_tools.contains(&"sh_web_fetch"));
        assert_eq!(mem_only_tools.len(), 5);

        let full_resp = list_mcp_tools(false);
        let full_tools = full_resp["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect::<Vec<_>>();
        assert!(full_tools.contains(&"sh_web_search"));
        assert!(full_tools.contains(&"sh_web_fetch"));
    }
}
