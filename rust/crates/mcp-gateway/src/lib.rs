pub mod pool;

use crate::pool::PersistentMcpPool;
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use silicon_core::agent::ExternalToolBridge;
use silicon_core::kv::canonical_json_value;
use silicon_core::llm::coerce_arguments;
use silicon_core::safety::wrap_untrusted_tool_result;
use silicon_core::types::ToolSpec;
use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct McpServerConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct McpJsonFile {
    #[serde(rename = "mcpServers", default)]
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NamespacedTool {
    pub server: String,
    pub original_name: String,
    /// Collision-free canonical name: `{server}__{original_name}`.
    pub namespaced_name: String,
    pub description: String,
    pub parameters: Value,
}

impl NamespacedTool {
    pub fn to_tool_spec(&self) -> ToolSpec {
        ToolSpec {
            name: self.namespaced_name.clone(),
            description: format!("[{}] {}", self.server, self.description),
            parameters: canonical_json_value(&self.parameters),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverySummary {
    pub servers_configured: usize,
    pub servers_live: Vec<String>,
    pub servers_failed: Vec<(String, String)>,
    pub total_tools: usize,
    pub duplicate_original_names: Vec<String>,
}

pub fn load_mcp_json(path: &Path) -> Result<McpJsonFile> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read MCP config at {}", path.display()))?;
    let parsed: McpJsonFile = serde_json::from_str(&raw)?;
    Ok(parsed)
}

/// Discovers live tools from a single stdio MCP server via JSON-RPC 2.0 with strict timeout.
pub async fn discover_stdio_server(
    server_name: &str,
    cfg: &McpServerConfig,
    timeout: Duration,
) -> Result<Vec<NamespacedTool>> {
    let fut = async {
        let mut cmd = Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for (k, v) in &cfg.env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn MCP server '{server_name}'"))?;
        let mut stdin = child.stdin.take().context("missing stdin")?;
        let stdout = child.stdout.take().context("missing stdout")?;
        let mut reader = BufReader::new(stdout).lines();

        // 1. initialize
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "silicon-harness", "version": "0.1.0" }
            }
        });
        stdin
            .write_all(format!("{init_req}\n").as_bytes())
            .await?;
        stdin.flush().await?;

        // Read until id == 1
        while let Some(line) = reader.next_line().await? {
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && v.get("id").and_then(Value::as_i64) == Some(1)
            {
                break;
            }
        }

        // 2. notifications/initialized
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        stdin.write_all(format!("{notif}\n").as_bytes()).await?;

        // 3. tools/list
        let list_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });
        stdin
            .write_all(format!("{list_req}\n").as_bytes())
            .await?;
        stdin.flush().await?;

        let mut tools = Vec::new();
        while let Some(line) = reader.next_line().await? {
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && v.get("id").and_then(Value::as_i64) == Some(2)
            {
                if let Some(arr) = v
                    .get("result")
                    .and_then(|r| r.get("tools"))
                    .and_then(Value::as_array)
                {
                    for t in arr {
                        let orig = t
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        if orig.is_empty() {
                            continue;
                        }
                        let desc = t
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let schema = t
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                        tools.push(NamespacedTool {
                            server: server_name.to_string(),
                            namespaced_name: format!("{server_name}__{orig}"),
                            original_name: orig,
                            description: desc,
                            parameters: canonical_json_value(&schema),
                        });
                    }
                }
                break;
            }
        }

        let _ = child.kill().await;
        Ok::<Vec<NamespacedTool>, anyhow::Error>(tools)
    };

    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| anyhow::anyhow!("timed out after {}s", timeout.as_secs()))?
}

/// Discovers all servers in `~/.lmstudio/mcp.json` concurrently with per-server timeout.
pub async fn discover_all_from_mcp_json(
    path: &Path,
    per_server_timeout: Duration,
) -> Result<(Vec<NamespacedTool>, DiscoverySummary)> {
    let cfg = load_mcp_json(path)?;
    let servers_configured = cfg.mcp_servers.len();

    let mut handles = Vec::new();
    for (name, scfg) in cfg.mcp_servers {
        handles.push(tokio::spawn(async move {
            let res = discover_stdio_server(&name, &scfg, per_server_timeout).await;
            (name, res)
        }));
    }

    let mut all_tools = Vec::new();
    let mut servers_live = Vec::new();
    let mut servers_failed = Vec::new();

    for h in handles {
        if let Ok((name, res)) = h.await {
            match res {
                Ok(tools) => {
                    servers_live.push(name);
                    all_tools.extend(tools);
                }
                Err(e) => {
                    servers_failed.push((name, e.to_string()));
                }
            }
        }
    }

    // Detect duplicate raw names across servers (e.g., list_devices / tv_power in LM Studio logs).
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for t in &all_tools {
        *counts.entry(t.original_name.clone()).or_insert(0) += 1;
    }
    let duplicate_original_names: Vec<String> = counts
        .into_iter()
        .filter(|(_, c)| *c > 1)
        .map(|(k, _)| k)
        .collect();

    // Sort deterministically for bit-perfect KV-cache stability!
    all_tools.sort_by(|a, b| a.namespaced_name.cmp(&b.namespaced_name));
    servers_live.sort();

    let summary = DiscoverySummary {
        servers_configured,
        servers_live,
        servers_failed,
        total_tools: all_tools.len(),
        duplicate_original_names,
    };
    Ok((all_tools, summary))
}

/// SQLite FTS5 BM25 deferred tool catalog (Hermes + Codex pattern).
pub struct ToolCatalogIndex {
    conn: Connection,
    tools: BTreeMap<String, NamespacedTool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSearchHit {
    pub namespaced_name: String,
    pub server: String,
    pub description: String,
    pub score: f64,
}

impl ToolCatalogIndex {
    pub fn build(tools: Vec<NamespacedTool>) -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE tools_meta (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespaced_name TEXT UNIQUE NOT NULL,
                server TEXT NOT NULL,
                original_name TEXT NOT NULL,
                description TEXT NOT NULL,
                schema_text TEXT NOT NULL
            );
            CREATE VIRTUAL TABLE tools_fts USING fts5(
                namespaced_name,
                server,
                original_name,
                description,
                schema_text,
                content='tools_meta',
                content_rowid='id',
                tokenize='unicode61'
            );
            CREATE TRIGGER tools_ai AFTER INSERT ON tools_meta BEGIN
                INSERT INTO tools_fts(rowid, namespaced_name, server, original_name, description, schema_text)
                VALUES (new.id, new.namespaced_name, new.server, new.original_name, new.description, new.schema_text);
            END;",
        )?;

        let mut map = BTreeMap::new();
        for t in tools {
            let schema_text = serde_json::to_string(&t.parameters).unwrap_or_default();
            conn.execute(
                "INSERT OR REPLACE INTO tools_meta(namespaced_name, server, original_name, description, schema_text)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    t.namespaced_name,
                    t.server,
                    t.original_name,
                    t.description,
                    schema_text
                ],
            )?;
            map.insert(t.namespaced_name.clone(), t);
        }

        Ok(Self { conn, tools: map })
    }

    pub fn len(&self) -> usize {
        self.tools.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    pub fn all_specs(&self) -> Vec<ToolSpec> {
        self.tools.values().map(NamespacedTool::to_tool_spec).collect()
    }

    pub fn get(&self, namespaced_name: &str) -> Option<&NamespacedTool> {
        self.tools.get(namespaced_name)
    }

    pub fn servers(&self) -> Vec<String> {
        let mut s: Vec<String> = self
            .tools
            .values()
            .map(|t| t.server.clone())
            .collect();
        s.sort();
        s.dedup();
        s
    }

    pub fn specs_for_server(&self, server: &str) -> Vec<ToolSpec> {
        self.tools
            .values()
            .filter(|t| t.server == server)
            .map(NamespacedTool::to_tool_spec)
            .collect()
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<ToolSearchHit>> {
        let tokens: Vec<String> = query
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|t| t.len() >= 2)
            .map(|t| format!("\"{}\"*", t.replace('"', "")))
            .collect();
        if tokens.is_empty() {
            return Ok(Vec::new());
        }
        let fts_query = tokens.join(" OR ");
        let mut stmt = self.conn.prepare(
            "SELECT m.namespaced_name, m.server, m.description,
                    bm25(tools_fts, 4.0, 2.0, 4.0, 2.0, 0.5) as score
             FROM tools_fts
             JOIN tools_meta m ON m.id = tools_fts.rowid
             WHERE tools_fts MATCH ?1
             ORDER BY score ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![fts_query, limit as i64], |r| {
                Ok(ToolSearchHit {
                    namespaced_name: r.get(0)?,
                    server: r.get(1)?,
                    description: r.get(2)?,
                    score: r.get(3)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Strategy B: Hermes/Codex 3-tool BM25 bridge (collapses 150+ tools into ~350 tokens).
    pub fn bm25_bridge_specs(&self) -> Vec<ToolSpec> {
        let servers = self.servers().join(", ");
        vec![
            ToolSpec {
                name: "mcp_search".to_string(),
                description: format!(
                    "Search available MCP tools by keyword across servers ({servers}). Returns top matching tool names and short descriptions."
                ),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Keywords describing the action (e.g. 'burp proxy history', 'radare2 strings', 'tv power')" },
                        "limit": { "type": "integer", "description": "Max results (default 6)" }
                    },
                    "required": ["query"]
                }),
            },
            ToolSpec {
                name: "mcp_describe".to_string(),
                description: "Get the full JSON parameter schema for a specific namespaced MCP tool returned by mcp_search.".to_string(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "tool_name": { "type": "string", "description": "Exact namespaced tool name (e.g. 'radare2__list_strings')" }
                    },
                    "required": ["tool_name"]
                }),
            },
            ToolSpec {
                name: "mcp_call".to_string(),
                description: "Invoke a namespaced MCP tool with JSON arguments after checking its schema.".to_string(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "tool_name": { "type": "string", "description": "Exact namespaced tool name" },
                        "arguments": { "type": "object", "description": "Tool arguments object" }
                    },
                    "required": ["tool_name", "arguments"]
                }),
            },
        ]
    }
}

/// Executes a single live MCP `tools/call` over stdio JSON-RPC 2.0 with strict timeout.
pub async fn call_stdio_tool(
    server_name: &str,
    cfg: &McpServerConfig,
    original_tool_name: &str,
    arguments: Value,
    timeout: Duration,
) -> Result<String> {
    let fut = async {
        let mut cmd = Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for (k, v) in &cfg.env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn MCP server '{server_name}'"))?;
        let mut stdin = child.stdin.take().context("missing stdin")?;
        let stdout = child.stdout.take().context("missing stdout")?;
        let mut reader = BufReader::new(stdout).lines();

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "silicon-harness", "version": "0.1.0" }
            }
        });
        stdin.write_all(format!("{init_req}\n").as_bytes()).await?;
        stdin.flush().await?;

        while let Some(line) = reader.next_line().await? {
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && v.get("id").and_then(Value::as_i64) == Some(1)
            {
                break;
            }
        }

        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        stdin.write_all(format!("{notif}\n").as_bytes()).await?;

        let call_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": original_tool_name,
                "arguments": arguments
            }
        });
        stdin.write_all(format!("{call_req}\n").as_bytes()).await?;
        stdin.flush().await?;

        let mut output_text = String::new();
        while let Some(line) = reader.next_line().await? {
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && v.get("id").and_then(Value::as_i64) == Some(2)
            {
                if let Some(err) = v.get("error") {
                    let _ = child.kill().await;
                    bail!("MCP error from {server_name}__{original_tool_name}: {err}");
                }
                if let Some(result) = v.get("result") {
                    if let Some(items) = result.get("content").and_then(Value::as_array) {
                        for item in items {
                            if let Some(txt) = item.get("text").and_then(Value::as_str) {
                                if !output_text.is_empty() {
                                    output_text.push('\n');
                                }
                                output_text.push_str(txt);
                            }
                        }
                    }
                    if output_text.is_empty() {
                        output_text = serde_json::to_string_pretty(result).unwrap_or_default();
                    }
                }
                break;
            }
        }
        let _ = child.kill().await;
        Ok::<String, anyhow::Error>(output_text)
    };

    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| anyhow::anyhow!("MCP tool call timed out after {}s", timeout.as_secs()))?
}

/// Live Phase-1 `Bm25Bridge3` Gateway backed by `~/.lmstudio/mcp.json` + SQLite FTS5
/// + Persistent Stateful MCP Process Pool (keeps `radare2`/`rea` open across calls).
pub struct LiveMcpGateway {
    servers: BTreeMap<String, McpServerConfig>,
    index: Mutex<ToolCatalogIndex>,
    pool: PersistentMcpPool,
    pub summary: DiscoverySummary,
}

impl LiveMcpGateway {
    pub async fn from_mcp_json(path: &Path, timeout: Duration) -> Result<Self> {
        let cfg = load_mcp_json(path)?;
        let (tools, summary) = discover_all_from_mcp_json(path, timeout).await?;
        let index = ToolCatalogIndex::build(tools)?;
        Ok(Self {
            servers: cfg.mcp_servers,
            index: Mutex::new(index),
            pool: PersistentMcpPool::new(),
            summary,
        })
    }

    pub async fn shutdown(&self) {
        self.pool.shutdown_all().await;
    }
}

impl ExternalToolBridge for LiveMcpGateway {
    fn tool_specs(&self) -> Vec<ToolSpec> {
        self.index
            .lock()
            .map(|idx| idx.bm25_bridge_specs())
            .unwrap_or_default()
    }

    fn handles(&self, name: &str) -> bool {
        matches!(name, "mcp_search" | "mcp_describe" | "mcp_call")
    }

    fn call<'a>(
        &'a self,
        name: &'a str,
        args: Value,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            match name {
                "mcp_search" => {
                    let q = args["query"].as_str().unwrap_or("");
                    let limit = args["limit"].as_u64().unwrap_or(6).min(15) as usize;
                    let hits = self
                        .index
                        .lock()
                        .map_err(|_| anyhow::anyhow!("index mutex poisoned"))?
                        .search(q, limit)?;
                    Ok(serde_json::to_string_pretty(&hits)?)
                }
                "mcp_describe" => {
                    let tn = args["tool_name"].as_str().unwrap_or("");
                    let guard = self
                        .index
                        .lock()
                        .map_err(|_| anyhow::anyhow!("index mutex poisoned"))?;
                    match guard.get(tn) {
                        Some(t) => Ok(serde_json::to_string_pretty(t)?),
                        None => bail!("Tool '{tn}' not found. Run mcp_search first."),
                    }
                }
                "mcp_call" => {
                    let tn = args["tool_name"].as_str().unwrap_or("");
                    let raw_tool_args = args
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| json!({}));

                    let (server, orig, schema) = {
                        let guard = self
                            .index
                            .lock()
                            .map_err(|_| anyhow::anyhow!("index mutex poisoned"))?;
                        let t = guard
                            .get(tn)
                            .with_context(|| format!("Unknown namespaced tool '{tn}'"))?;
                        (t.server.clone(), t.original_name.clone(), t.parameters.clone())
                    };
                    let scfg = self
                        .servers
                        .get(&server)
                        .with_context(|| format!("Missing server config for '{server}'"))?;
                    let coerced = coerce_arguments(&raw_tool_args, &schema);
                    let raw_out = self
                        .pool
                        .call(&server, scfg, &orig, coerced, Duration::from_secs(45))
                        .await?;
                    let capped: String = raw_out.chars().take(12_000).collect();
                    Ok(wrap_untrusted_tool_result(tn, &capped))
                }
                other => bail!("Unsupported gateway tool '{other}'"),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bm25_index_finds_namespaced_tools_without_collisions() {
        let tools = vec![
            NamespacedTool {
                server: "samsung-tv".into(),
                original_name: "tv_power".into(),
                namespaced_name: "samsung-tv__tv_power".into(),
                description: "Turn Samsung TV power on or off".into(),
                parameters: json!({"type": "object", "properties": {"state": {"type": "string"}}}),
            },
            NamespacedTool {
                server: "tv-mcp".into(),
                original_name: "tv_power".into(),
                namespaced_name: "tv-mcp__tv_power".into(),
                description: "Toggle Tizen TV power state".into(),
                parameters: json!({"type": "object", "properties": {"device": {"type": "string"}}}),
            },
            NamespacedTool {
                server: "radare2".into(),
                original_name: "list_strings".into(),
                namespaced_name: "radare2__list_strings".into(),
                description: "List extracted binary strings in radare2".into(),
                parameters: json!({"type": "object", "properties": {"filter": {"type": "string"}}}),
            },
        ];
        let idx = ToolCatalogIndex::build(tools).unwrap();
        assert_eq!(idx.len(), 3);
        let hits = idx.search("radare2 strings", 3).unwrap();
        assert_eq!(hits[0].namespaced_name, "radare2__list_strings");
    }
}
