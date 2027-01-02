use crate::edit::apply_fuzzy_cascade;
use crate::harness_state::{default_data_dir, is_sensitive_path};
use crate::jobs::exec_with_auto_background;
use crate::memory::LineageStore;
use crate::redact::redact_secrets;
use crate::safety::check_hardline_floor;
use crate::skills::SkillRegistry;
use crate::types::ToolSpec;
use anyhow::{Result, bail};
use ignore::{WalkBuilder, WalkState};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalMode {
    /// Read-only: bash, write_file, and edit_file are structurally blocked.
    Plan,
    /// Interactive confirmation for side-effecting tools (bash, write, edit, mcp_call).
    Default,
    /// Auto-approves normal actions, EXCEPT the immutable 12-pattern Hardline Safety Floor.
    Yolo,
}

impl ApprovalMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            ApprovalMode::Plan => "plan",
            ApprovalMode::Default => "default",
            ApprovalMode::Yolo => "yolo",
        }
    }

    pub fn is_mutating_tool(name: &str) -> bool {
        matches!(name, "bash" | "write_file" | "edit_file" | "mcp_call")
    }
}

pub fn core_tool_specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "read_file".into(),
            description: "Read lines from a local file with 1-based line numbers.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "offset": { "type": "integer", "description": "0-based start line (default 0)" },
                    "limit": { "type": "integer", "description": "Max lines to read (default 200)" }
                },
                "required": ["path"]
            }),
        },
        ToolSpec {
            name: "write_file".into(),
            description: "Create or overwrite a local file with full content.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }),
        },
        ToolSpec {
            name: "edit_file".into(),
            description: "Replace a code snippet using FuzzyCascade (exact-first with 9-stage indentation/whitespace fallback).".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "old_string": { "type": "string" },
                    "new_string": { "type": "string" }
                },
                "required": ["path", "old_string", "new_string"]
            }),
        },
        ToolSpec {
            name: "grep_search".into(),
            description: "In-process ripgrep regex search respecting .gitignore (returns up to 50 matches).".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string" },
                    "path": { "type": "string", "description": "Directory or file to search (default '.')" }
                },
                "required": ["pattern"]
            }),
        },
        ToolSpec {
            name: "glob_files".into(),
            description: "List project files respecting .gitignore with optional substring filter.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "filter": { "type": "string", "description": "Optional filename/path substring" },
                    "path": { "type": "string", "description": "Root directory (default '.')" }
                }
            }),
        },
        ToolSpec {
            name: "bash".into(),
            description: "Run a shell command in the workspace (guarded by immutable hardline safety floor).".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string" }
                },
                "required": ["command"]
            }),
        },
        ToolSpec {
            name: "session_search".into(),
            description: "Search full archived conversation history via SQLite FTS5 BM25 (0 embeddings).".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "description": "Max hits (default 5)" }
                },
                "required": ["query"]
            }),
        },
        ToolSpec {
            name: "skill_read".into(),
            description: "Load the full SKILL.md instructions for an installed skill from <available_skills>.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string" }
                },
                "required": ["name"]
            }),
        },
        ToolSpec {
            name: "sh_web_search".into(),
            description: "Search the web (Brave/Tavily/SearXNG or zero-key DuckDuckGo) with BM25+RRF reranking, URL canonicalization, and host diversity. Safe in /plan mode.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query (secrets are blocked before egress)" },
                    "max_results": { "type": "integer", "description": "Max results (1-10, default 5)" },
                    "domains": { "type": "array", "items": { "type": "string" }, "description": "Optional domain allowlist" },
                    "provider": { "type": "string", "enum": ["auto", "duckduckgo", "brave", "tavily", "searxng"] }
                },
                "required": ["query"]
            }),
        },
        ToolSpec {
            name: "sh_web_fetch".into(),
            description: "Fetch a public URL with SSRF+DNS pinning, Readability HTML->Markdown conversion, 30-min cache, and optional heading-aware BM25 `focus` extraction. Safe in /plan mode.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "Public http:// or https:// URL" },
                    "focus": { "type": "string", "description": "Optional topic to extract matching sections from cached Markdown in <1ms" },
                    "max_chars": { "type": "integer", "description": "Max returned chars (500-16000, default 8000)" }
                },
                "required": ["url"]
            }),
        },
    ]
}

pub fn resolve_workspace_path(cwd: &Path, raw: &str) -> PathBuf {
    if raw == "~" {
        return std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| cwd.to_path_buf());
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        let home = std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| cwd.to_path_buf());
        return home.join(rest);
    }
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    }
}

/// Streaming BufReader line reader — never loads multi-GB files into RAM.
pub fn stream_read_file_lines(path: &Path, offset: usize, limit: usize) -> Result<String> {
    let file = std::fs::File::open(path)?;
    let reader = BufReader::new(file);
    let mut lines = Vec::new();
    let max_lines = limit.clamp(1, 800);
    for (idx, line_res) in reader.lines().enumerate() {
        if idx < offset {
            continue;
        }
        if lines.len() >= max_lines {
            break;
        }
        let line = line_res.unwrap_or_else(|_| "<non-utf8 line>".to_string());
        lines.push(format!("{:4}: {line}", idx + 1));
    }
    let joined = lines.join("\n");
    let redacted = redact_secrets(&joined).redacted_text;
    Ok(truncate_output(redacted, 16_000))
}

/// Lists directory entries cleanly with type and size.
pub fn list_dir_entries(path: &Path, show_hidden: bool) -> Result<Vec<Value>> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(path)?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let meta = entry.metadata().ok();
        let kind = meta
            .as_ref()
            .map(|m| if m.is_dir() { "dir" } else if m.is_symlink() { "symlink" } else { "file" })
            .unwrap_or("other");
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        entries.push(json!({ "name": name, "type": kind, "size": size }));
    }
    entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(entries)
}

/// Multi-core `.gitignore`-aware regex search using `ignore::WalkBuilder::build_parallel()`.
pub fn grep_search_parallel(root: &Path, pattern: &str, max_results: usize) -> Result<String> {
    let re = Regex::new(pattern)?;
    let cap = max_results.clamp(1, 200);
    let hits: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    WalkBuilder::new(root).build_parallel().run(|| {
        let re = re.clone();
        let hits = Arc::clone(&hits);
        Box::new(move |entry_res| {
            let Ok(entry) = entry_res else {
                return WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                return WalkState::Continue;
            }
            if hits.lock().map(|h| h.len() >= cap).unwrap_or(true) {
                return WalkState::Quit;
            }
            let fpath = entry.path();
            if is_sensitive_path(&fpath.to_string_lossy()) {
                return WalkState::Continue;
            }
            if let Ok(canon) = std::fs::canonicalize(fpath)
                && is_sensitive_path(&canon.to_string_lossy())
            {
                return WalkState::Continue;
            }
            let Ok(file) = std::fs::File::open(fpath) else {
                return WalkState::Continue;
            };
            let reader = BufReader::new(file);
            let mut local_hits = Vec::new();
            for (idx, line_res) in reader.lines().enumerate() {
                let Ok(line) = line_res else {
                    break; // Skip binary files early
                };
                if re.is_match(&line) {
                    local_hits.push(format!("{}:{}: {}", fpath.display(), idx + 1, line.trim_end()));
                    if local_hits.len() >= 25 {
                        break;
                    }
                }
            }
            if !local_hits.is_empty()
                && let Ok(mut guard) = hits.lock()
            {
                for h in local_hits {
                    if guard.len() >= cap {
                        return WalkState::Quit;
                    }
                    guard.push(h);
                }
            }
            WalkState::Continue
        })
    });

    let collected = hits.lock().map(|g| g.clone()).unwrap_or_default();
    if collected.is_empty() {
        Ok("No matches found.".to_string())
    } else {
        let redacted = redact_secrets(&collected.join("\n")).redacted_text;
        Ok(truncate_output(redacted, 12_000))
    }
}

/// Safe filesystem operations (`mkdir`, `move`, `copy`, `delete`) with hardline root protection.
pub fn execute_fs_op(
    action: &str,
    src: &Path,
    dst: Option<&Path>,
    overwrite: bool,
    recursive: bool,
) -> Result<Value> {
    let home = std::env::var("HOME").ok().map(PathBuf::from);
    let is_protected_root = |p: &Path| {
        p == Path::new("/") || home.as_ref().is_some_and(|h| p == h.as_path())
    };

    match action {
        "mkdir" => {
            std::fs::create_dir_all(src)?;
            Ok(json!({ "ok": true, "created": src.display().to_string() }))
        }
        "delete" => {
            if is_protected_root(src) {
                bail!("Refusing to delete protected root path: {}", src.display());
            }
            if !src.exists() {
                bail!("Path not found: {}", src.display());
            }
            if src.is_dir() {
                if recursive {
                    std::fs::remove_dir_all(src)?;
                } else {
                    std::fs::remove_dir(src)?;
                }
            } else {
                std::fs::remove_file(src)?;
            }
            Ok(json!({ "ok": true, "deleted": src.display().to_string() }))
        }
        "move" => {
            let target = dst.ok_or_else(|| anyhow::anyhow!("destination required for move"))?;
            if is_protected_root(src) {
                bail!("Refusing to move protected root path: {}", src.display());
            }
            if target.exists() && !overwrite {
                bail!("Destination already exists: {}", target.display());
            }
            if let Some(p) = target.parent() {
                std::fs::create_dir_all(p)?;
            }
            std::fs::rename(src, target)?;
            Ok(json!({ "ok": true, "moved": target.display().to_string() }))
        }
        "copy" => {
            let target = dst.ok_or_else(|| anyhow::anyhow!("destination required for copy"))?;
            if target.exists() && !overwrite {
                bail!("Destination already exists: {}", target.display());
            }
            if let Some(p) = target.parent() {
                std::fs::create_dir_all(p)?;
            }
            if src.is_dir() {
                bail!("Recursive directory copy not supported via fs_op; use sh_exec cp -R");
            }
            std::fs::copy(src, target)?;
            Ok(json!({ "ok": true, "copied": target.display().to_string() }))
        }
        other => bail!("Unknown fs_op action '{other}'"),
    }
}

fn truncate_output(s: String, max_chars: usize) -> String {
    if s.len() <= max_chars {
        return s;
    }
    let mut cut = max_chars;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    format!(
        "{}\n...[output truncated at {max_chars} chars to protect local KV cache]",
        &s[..cut]
    )
}

pub async fn execute_core_tool(
    name: &str,
    args: &Value,
    cwd: &Path,
    mode: ApprovalMode,
    lineage: &LineageStore,
    skills: &SkillRegistry,
) -> Result<String> {
    if mode == ApprovalMode::Plan && ApprovalMode::is_mutating_tool(name) {
        bail!("Tool '{name}' is blocked in PLAN (read-only) mode. Switch with `/mode default` or `/mode yolo`.");
    }

    match name {
        "read_file" => {
            let raw_path = args["path"].as_str().unwrap_or("");
            let path = resolve_workspace_path(cwd, raw_path);
            let offset = args["offset"].as_u64().unwrap_or(0) as usize;
            let limit = args["limit"].as_u64().unwrap_or(200).min(800) as usize;
            stream_read_file_lines(&path, offset, limit)
        }
        "write_file" => {
            let raw_path = args["path"].as_str().unwrap_or("");
            let content = args["content"].as_str().unwrap_or("");
            let path = resolve_workspace_path(cwd, raw_path);
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            tokio::fs::write(&path, content).await?;
            Ok(format!("Wrote {} bytes to {}", content.len(), path.display()))
        }
        "edit_file" => {
            let raw_path = args["path"].as_str().unwrap_or("");
            let old = args["old_string"].as_str().unwrap_or("");
            let new = args["new_string"].as_str().unwrap_or("");
            let path = resolve_workspace_path(cwd, raw_path);
            let current = tokio::fs::read_to_string(&path).await?;
            let res = apply_fuzzy_cascade(&current, old, new)?;
            tokio::fs::write(&path, &res.updated_content).await?;
            Ok(format!(
                "Edited {} (matched via {})",
                path.display(),
                res.matched_stage
            ))
        }
        "grep_search" => {
            let pattern = args["pattern"].as_str().unwrap_or("");
            let root = resolve_workspace_path(cwd, args["path"].as_str().unwrap_or("."));
            grep_search_parallel(&root, pattern, 50)
        }
        "glob_files" => {
            let filter = args["filter"].as_str().unwrap_or("").to_lowercase();
            let root = resolve_workspace_path(cwd, args["path"].as_str().unwrap_or("."));
            let mut files = Vec::new();
            for entry in WalkBuilder::new(&root).build().flatten() {
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let s = entry.path().display().to_string();
                if filter.is_empty() || s.to_lowercase().contains(&filter) {
                    files.push(s);
                }
                if files.len() >= 150 {
                    break;
                }
            }
            Ok(files.join("\n"))
        }
        "bash" => {
            let cmd_str = args["command"].as_str().unwrap_or("");
            if let Err(reason) = check_hardline_floor(cmd_str) {
                bail!("{reason}");
            }
            let outcome =
                exec_with_auto_background(&default_data_dir(), cmd_str, cwd, Some(25_000), None)?;
            Ok(serde_json::to_string_pretty(&outcome)?)
        }
        "session_search" => {
            let q = args["query"].as_str().unwrap_or("");
            let limit = args["limit"].as_u64().unwrap_or(5).min(20) as usize;
            let hits = lineage.search(q, limit)?;
            Ok(serde_json::to_string_pretty(&hits)?)
        }
        "skill_read" => {
            let sname = args["name"].as_str().unwrap_or("");
            match skills.read_body(sname) {
                Some(body) => Ok(truncate_output(body, 16_000)),
                None => bail!("Skill '{sname}' not found in registry."),
            }
        }
        "sh_web_search" => {
            let domains = args.get("domains").and_then(Value::as_array).map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
            });
            let req = crate::web::WebSearchRequest {
                query: args["query"].as_str().unwrap_or("").to_string(),
                max_results: args.get("max_results").and_then(Value::as_u64).map(|n| n as usize),
                domains,
                provider: args.get("provider").and_then(Value::as_str).map(ToString::to_string),
                api_key: None,
                searxng_url: None,
            };
            let resp = crate::web::web_search(&default_data_dir(), req).await;
            if resp.ok {
                Ok(resp.formatted)
            } else {
                bail!("{}", resp.error.unwrap_or_else(|| "Web search failed.".into()))
            }
        }
        "sh_web_fetch" => {
            let req = crate::web::WebFetchRequest {
                url: args["url"].as_str().unwrap_or("").to_string(),
                focus: args.get("focus").and_then(Value::as_str).map(ToString::to_string),
                max_chars: args.get("max_chars").and_then(Value::as_u64).map(|n| n as usize),
            };
            let resp = crate::web::web_fetch(&default_data_dir(), req).await;
            if resp.ok {
                Ok(resp.content)
            } else {
                bail!("{}", resp.error.unwrap_or_else(|| "Web fetch failed.".into()))
            }
        }
        other => bail!("Unknown core tool '{other}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grep_search_parallel_skips_sensitive_secret_files() {
        let tmp = std::env::temp_dir().join(format!("silicon-grep-sec-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("main.rs"), "const PUBLIC_TOKEN: &str = \"NEEDLE_OK\";\n").unwrap();
        std::fs::write(tmp.join(".env"), "API_SECRET=NEEDLE_SECRET_LEAK\n").unwrap();
        std::fs::write(tmp.join("credentials.json"), "{\"secret\":\"NEEDLE_SECRET_LEAK\"}\n").unwrap();

        let hits = grep_search_parallel(&tmp, "NEEDLE_", 50).unwrap();
        assert!(hits.contains("NEEDLE_OK"));
        assert!(!hits.contains("NEEDLE_SECRET_LEAK"));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
