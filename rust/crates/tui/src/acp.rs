use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use silicon_core::agent::{AgentEvent, AgentRuntime};
use silicon_core::tools::ApprovalMode;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, mpsc};

#[derive(Debug, Deserialize)]
struct JsonRpcReq {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResp {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

/// Runs Agent Client Protocol (ACP) JSON-RPC 2.0 over stdio so Zed, JetBrains,
/// OpenHands, or Omnigent can drive `silicon-harness` as an interchangeable backend.
pub async fn run_acp_stdio(runtime: Arc<Mutex<AgentRuntime>>) -> Result<()> {
    {
        let mut guard = runtime.lock().await;
        guard.interactive_approvals = false;
        guard.mode = ApprovalMode::Default;
    }

    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut lines = BufReader::new(stdin).lines();

    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<JsonRpcReq>(&line) else {
            continue;
        };
        let Some(id) = req.id else {
            continue;
        };

        let resp = match req.method.as_str() {
            "initialize" => JsonRpcResp {
                jsonrpc: "2.0",
                id,
                result: Some(json!({
                    "protocolVersion": "0.10",
                    "agentInfo": { "name": "silicon-harness", "version": "0.1.0" },
                    "capabilities": {
                        "streaming": true,
                        "compaction": true,
                        "sessionTree": true
                    }
                })),
                error: None,
            },
            "session/new" => {
                let sid = runtime.lock().await.session.session_id.clone();
                JsonRpcResp {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({ "sessionId": sid })),
                    error: None,
                }
            }
            "session/prompt" => {
                let prompt = req
                    .params
                    .get("prompt")
                    .and_then(|p| {
                        p.as_str().map(ToString::to_string).or_else(|| {
                            p.as_array().map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.get("text").and_then(Value::as_str))
                                    .collect::<Vec<_>>()
                                    .join("\n")
                            })
                        })
                    })
                    .unwrap_or_default();

                let (tx, mut rx) = mpsc::unbounded_channel::<AgentEvent>();
                let rt = Arc::clone(&runtime);
                let run_handle = tokio::spawn(async move {
                    let mut guard = rt.lock().await;
                    guard.run_turn(&prompt, tx).await
                });

                let mut final_text = String::new();
                while let Some(ev) = rx.recv().await {
                    match ev {
                        AgentEvent::AssistantDelta(delta) => {
                            let notif = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": { "type": "agent_message_chunk", "text": delta }
                            });
                            let _ = stdout
                                .write_all(format!("{notif}\n").as_bytes())
                                .await;
                            let _ = stdout.flush().await;
                        }
                        AgentEvent::AssistantChunk(full) => {
                            final_text = full;
                        }
                        AgentEvent::Compacted(rep) => {
                            let notif = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "type": "compacted",
                                    "tokensBefore": rep.tokens_before,
                                    "tokensAfter": rep.tokens_after,
                                    "latencyMs": rep.latency_ms
                                }
                            });
                            let _ = stdout
                                .write_all(format!("{notif}\n").as_bytes())
                                .await;
                            let _ = stdout.flush().await;
                        }
                        _ => {}
                    }
                }

                match run_handle.await? {
                    Ok(()) => JsonRpcResp {
                        jsonrpc: "2.0",
                        id,
                        result: Some(json!({ "stopReason": "end_turn", "text": final_text })),
                        error: None,
                    },
                    Err(e) => JsonRpcResp {
                        jsonrpc: "2.0",
                        id,
                        result: None,
                        error: Some(json!({ "code": -32000, "message": e.to_string() })),
                    },
                }
            }
            other => JsonRpcResp {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(json!({ "code": -32601, "message": format!("Method not found: {other}") })),
            },
        };

        stdout
            .write_all(format!("{}\n", serde_json::to_string(&resp)?).as_bytes())
            .await?;
        stdout.flush().await?;
    }

    Ok(())
}
