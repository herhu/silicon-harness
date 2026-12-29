use crate::McpServerConfig;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

struct LiveMcpProcess {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    next_id: i64,
}

impl LiveMcpProcess {
    async fn spawn(server_name: &str, cfg: &McpServerConfig, timeout: Duration) -> Result<Self> {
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
            .with_context(|| format!("failed to spawn persistent MCP server '{server_name}'"))?;
        let mut stdin = child.stdin.take().context("missing stdin")?;
        let stdout = child.stdout.take().context("missing stdout")?;
        let mut lines = BufReader::new(stdout).lines();

        let init_fut = async {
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

            while let Some(line) = lines.next_line().await? {
                if let Ok(v) = serde_json::from_str::<Value>(&line)
                    && v.get("id").and_then(Value::as_i64) == Some(1)
                {
                    break;
                }
            }
            let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
            stdin.write_all(format!("{notif}\n").as_bytes()).await?;
            stdin.flush().await?;
            Ok::<(), anyhow::Error>(())
        };

        tokio::time::timeout(timeout, init_fut)
            .await
            .map_err(|_| anyhow::anyhow!("MCP init timed out for '{server_name}'"))??;

        Ok(Self {
            child,
            stdin,
            lines,
            next_id: 2,
        })
    }

    async fn call_tool(
        &mut self,
        server_name: &str,
        original_tool_name: &str,
        arguments: Value,
        timeout: Duration,
    ) -> Result<String> {
        let req_id = self.next_id;
        self.next_id += 1;

        let req = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "tools/call",
            "params": {
                "name": original_tool_name,
                "arguments": arguments
            }
        });

        let fut = async {
            self.stdin.write_all(format!("{req}\n").as_bytes()).await?;
            self.stdin.flush().await?;

            while let Some(line) = self.lines.next_line().await? {
                if let Ok(v) = serde_json::from_str::<Value>(&line)
                    && v.get("id").and_then(Value::as_i64) == Some(req_id)
                {
                    if let Some(err) = v.get("error") {
                        bail!("MCP error from {server_name}__{original_tool_name}: {err}");
                    }
                    let mut output_text = String::new();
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
                    return Ok(output_text);
                }
            }
            bail!("MCP server '{server_name}' closed stdout unexpectedly")
        };

        tokio::time::timeout(timeout, fut)
            .await
            .map_err(|_| anyhow::anyhow!("MCP tool call timed out after {}s", timeout.as_secs()))?
    }

    async fn shutdown(&mut self) {
        let _ = self.child.kill().await;
    }
}

/// Persistent stdio MCP process pool: keeps stateful servers (`radare2`, `rea`, `burp`, etc.)
/// hot across tool calls so `open_file` / analysis sessions survive between turns.
#[derive(Default)]
pub struct PersistentMcpPool {
    sessions: Mutex<BTreeMap<String, Arc<Mutex<LiveMcpProcess>>>>,
}

impl PersistentMcpPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn call(
        &self,
        server_name: &str,
        cfg: &McpServerConfig,
        original_tool_name: &str,
        arguments: Value,
        timeout: Duration,
    ) -> Result<String> {
        let proc_arc = {
            let mut map = self.sessions.lock().await;
            if let Some(existing) = map.get(server_name) {
                Arc::clone(existing)
            } else {
                let spawned =
                    LiveMcpProcess::spawn(server_name, cfg, Duration::from_secs(10)).await?;
                let arc = Arc::new(Mutex::new(spawned));
                map.insert(server_name.to_string(), Arc::clone(&arc));
                arc
            }
        };

        let first_try = {
            let mut proc_guard = proc_arc.lock().await;
            proc_guard
                .call_tool(server_name, original_tool_name, arguments.clone(), timeout)
                .await
        };

        match first_try {
            Ok(out) => Ok(out),
            Err(e) => {
                // Transparent respawn if the persistent process died (broken pipe / EOF)
                let msg = e.to_string().to_lowercase();
                if msg.contains("closed stdout") || msg.contains("broken pipe") {
                    let respawned =
                        LiveMcpProcess::spawn(server_name, cfg, Duration::from_secs(10)).await?;
                    let new_arc = Arc::new(Mutex::new(respawned));
                    {
                        let mut map = self.sessions.lock().await;
                        map.insert(server_name.to_string(), Arc::clone(&new_arc));
                    }
                    let mut guard = new_arc.lock().await;
                    guard
                        .call_tool(server_name, original_tool_name, arguments, timeout)
                        .await
                } else {
                    Err(e)
                }
            }
        }
    }

    pub async fn active_servers(&self) -> Vec<String> {
        self.sessions.lock().await.keys().cloned().collect()
    }

    pub async fn shutdown_all(&self) {
        let mut map = self.sessions.lock().await;
        for (_, proc_arc) in std::mem::take(&mut *map) {
            let mut guard = proc_arc.lock().await;
            guard.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn persistent_pool_keeps_state_across_two_calls() {
        // Inline python stateful MCP mock: `inc` increments an in-process counter!
        let py = r#"
import sys, json
counter = 0
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg.get("id")
    m = msg.get("method")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":"2024-11-05","capabilities":{}}}), flush=True)
    elif m == "tools/call":
        counter += 1
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"content":[{"type":"text","text":f"count={counter}"}]}}), flush=True)
"#;
        let cfg = McpServerConfig {
            command: "python3".into(),
            args: vec!["-u".into(), "-c".into(), py.into()],
            env: BTreeMap::new(),
        };
        let pool = PersistentMcpPool::new();
        let r1 = pool
            .call("mock_r2", &cfg, "inc", json!({}), Duration::from_secs(5))
            .await
            .unwrap();
        let r2 = pool
            .call("mock_r2", &cfg, "inc", json!({}), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(r1, "count=1");
        assert_eq!(r2, "count=2");
        pool.shutdown_all().await;
    }
}
