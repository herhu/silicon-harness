use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use silicon_core::llm::{CompletionRequest, LlmClient};
use silicon_core::types::{Message, NoThinkStrategy, ToolSpec};
use silicon_mcp_gateway::{
    DiscoverySummary, NamespacedTool, ToolCatalogIndex, discover_all_from_mcp_json,
};
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolStrategyMetrics {
    pub strategy: String,
    pub schema_tokens: usize,
    pub tasks_total: usize,
    pub tasks_correct: usize,
    pub accuracy_pct: f64,
    pub avg_turns: f64,
    pub avg_latency_ms: f64,
    pub malformed_json_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolBenchReport {
    pub discovery: DiscoverySummary,
    pub raw_catalog_tokens: usize,
    pub bridge_catalog_tokens: usize,
    pub strategies: Vec<ToolStrategyMetrics>,
}

struct ToolTask {
    prompt: String,
    expected_tool: String,
}

/// Picks up to 8 diverse tasks grounded in the ACTUAL discovered live tools from `~/.lmstudio/mcp.json`.
fn build_tasks_from_catalog(index: &ToolCatalogIndex) -> Vec<ToolTask> {
    let all = index.all_specs();
    let mut picked = Vec::new();
    let mut seen_servers = std::collections::BTreeSet::new();

    // First pass: one representative tool per server.
    for spec in &all {
        if picked.len() >= 8 {
            break;
        }
        let server = spec.name.split("__").next().unwrap_or("");
        if seen_servers.contains(server) || spec.description.len() < 12 {
            continue;
        }
        seen_servers.insert(server.to_string());
        let short_desc: String = spec.description.chars().take(120).collect();
        picked.push(ToolTask {
            prompt: format!(
                "Select and call the single best tool for this job (server '{server}'): {short_desc}"
            ),
            expected_tool: spec.name.clone(),
        });
    }

    // Second pass if fewer than 6 servers responded live: fill with distinct tools.
    for spec in &all {
        if picked.len() >= 6 {
            break;
        }
        if picked.iter().any(|t| t.expected_tool == spec.name) {
            continue;
        }
        let short_desc: String = spec.description.chars().take(120).collect();
        picked.push(ToolTask {
            prompt: format!("Select and call the single best tool to: {short_desc}"),
            expected_tool: spec.name.clone(),
        });
    }
    picked
}

fn fallback_catalog_if_empty() -> Vec<NamespacedTool> {
    vec![
        ("radare2", "list_strings", "List binary strings extracted by radare2"),
        ("radare2", "decompile_function", "Decompile function at hex address in radare2"),
        ("burp", "get_proxy_http_history", "Inspect intercepted HTTP requests in Burp Suite proxy history"),
        ("terminal", "execute_command", "Run a shell command in the local terminal"),
        ("samsung-tv", "tv_power", "Turn the Samsung TV on or off"),
        ("tv-mcp", "list_devices", "List configured smart TV devices"),
    ]
    .into_iter()
    .map(|(srv, orig, desc)| NamespacedTool {
        server: srv.to_string(),
        original_name: orig.to_string(),
        namespaced_name: format!("{srv}__{orig}"),
        description: desc.to_string(),
        parameters: json!({
            "type": "object",
            "properties": { "target": { "type": "string" } }
        }),
    })
    .collect()
}

pub async fn run_tool_bench(
    client: &LlmClient,
    model_id: &str,
    no_think: NoThinkStrategy,
    mcp_json_path: &Path,
) -> Result<ToolBenchReport> {
    println!(
        "\n=== [Bench 2/5: 10-MCP Tool Exposure Scaling] config={} ===",
        mcp_json_path.display()
    );

    let (mut discovered, discovery) =
        discover_all_from_mcp_json(mcp_json_path, Duration::from_secs(6)).await?;
    println!(
        "  Discovered {} tools across {}/{} live MCP servers (duplicates caught & namespaced: {:?})",
        discovery.total_tools,
        discovery.servers_live.len(),
        discovery.servers_configured,
        discovery.duplicate_original_names
    );
    if discovered.is_empty() {
        println!("  (No live MCP servers responded — falling back to representative synthetic catalog)");
        discovered = fallback_catalog_if_empty();
    }

    let index = ToolCatalogIndex::build(discovered)?;
    let raw_specs = index.all_specs();
    let bridge_specs = index.bm25_bridge_specs();
    let raw_catalog_tokens: usize = raw_specs.iter().map(ToolSpec::estimated_tokens).sum();
    let bridge_catalog_tokens: usize = bridge_specs.iter().map(ToolSpec::estimated_tokens).sum();

    println!(
        "  Schema overhead: RawAll={} tools (~{} tok) vs BM25 Bridge=3 tools (~{} tok) — {:.1}% savings!",
        raw_specs.len(),
        raw_catalog_tokens,
        bridge_catalog_tokens,
        (1.0 - bridge_catalog_tokens as f64 / raw_catalog_tokens.max(1) as f64) * 100.0
    );

    let tasks = build_tasks_from_catalog(&index);
    let mut strategies = Vec::new();

    // Strategy A: RawAll (all schemas injected directly; capped at 80 tools if huge to avoid HTTP 400 on small templates)
    {
        let exposed: Vec<ToolSpec> = raw_specs.iter().take(120).cloned().collect();
        let exposed_tokens: usize = exposed.iter().map(ToolSpec::estimated_tokens).sum();
        let mut correct = 0usize;
        let mut malformed = 0usize;
        let mut total_ms = 0.0f64;

        for task in &tasks {
            let msgs = vec![
                Message::system("You have access to MCP tools. Call the single most appropriate tool now."),
                Message::user(task.prompt.clone()),
            ];
            let t0 = Instant::now();
            if let Ok(out) = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &msgs,
                    tools: &exposed,
                    max_tokens: Some(256),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: Some("auto"),
                })
                .await
            {
                total_ms += t0.elapsed().as_secs_f64() * 1000.0;
                if let Some(tc) = out.tool_calls.first() {
                    if serde_json::from_str::<Value>(&tc.arguments).is_err() {
                        malformed += 1;
                    }
                    if tc.name == task.expected_tool {
                        correct += 1;
                    }
                }
            }
        }
        let acc = (correct as f64 / tasks.len().max(1) as f64) * 100.0;
        let avg_ms = total_ms / tasks.len().max(1) as f64;
        println!(
            "  A: RawAll ({} tools, ~{} tok)      -> accuracy={:.1}% ({}/{}), avg_lat={:.0}ms, malformed={}",
            exposed.len(),
            exposed_tokens,
            acc,
            correct,
            tasks.len(),
            avg_ms,
            malformed
        );
        strategies.push(ToolStrategyMetrics {
            strategy: format!("A_RawAll({})", exposed.len()),
            schema_tokens: exposed_tokens,
            tasks_total: tasks.len(),
            tasks_correct: correct,
            accuracy_pct: acc,
            avg_turns: 1.0,
            avg_latency_ms: avg_ms,
            malformed_json_count: malformed,
        });
    }

    // Strategy B: Hermes/Codex BM25 3-Tool Bridge (mcp_search -> mcp_call)
    {
        let mut correct = 0usize;
        let mut malformed = 0usize;
        let mut total_turns = 0usize;
        let mut total_ms = 0.0f64;

        for task in &tasks {
            let t0 = Instant::now();
            let mut msgs = vec![
                Message::system(
                    "You have a 3-tool MCP gateway: first call mcp_search to find the right tool, then call mcp_call with the exact tool_name.",
                ),
                Message::user(task.prompt.clone()),
            ];
            let mut solved = false;
            for _step in 0..3 {
                total_turns += 1;
                let Ok(out) = client
                    .stream_chat(CompletionRequest {
                        model: model_id,
                        messages: &msgs,
                        tools: &bridge_specs,
                        max_tokens: Some(256),
                        temperature: Some(0.0),
                        no_think,
                        tool_choice: Some("auto"),
                    })
                    .await
                else {
                    break;
                };

                let Some(tc) = out.tool_calls.first().cloned() else {
                    break;
                };
                let parsed = match serde_json::from_str::<Value>(&tc.arguments) {
                    Ok(v) => v,
                    Err(_) => {
                        malformed += 1;
                        break;
                    }
                };
                msgs.push(Message::assistant_with_tools(out.content, vec![tc.clone()]));

                match tc.name.as_str() {
                    "mcp_search" => {
                        let q = parsed["query"].as_str().unwrap_or("");
                        let hits = index.search(q, 6).unwrap_or_default();
                        let reply = serde_json::to_string(&hits).unwrap_or_default();
                        msgs.push(Message::tool(tc.id, tc.name, reply));
                    }
                    "mcp_describe" => {
                        let tn = parsed["tool_name"].as_str().unwrap_or("");
                        let desc = index
                            .get(tn)
                            .map(|t| serde_json::to_string(t).unwrap_or_default())
                            .unwrap_or_else(|| "not found".to_string());
                        msgs.push(Message::tool(tc.id, tc.name, desc));
                    }
                    "mcp_call" => {
                        let tn = parsed["tool_name"].as_str().unwrap_or("");
                        if tn == task.expected_tool {
                            solved = true;
                        }
                        break;
                    }
                    other => {
                        if other == task.expected_tool {
                            solved = true;
                        }
                        break;
                    }
                }
            }
            total_ms += t0.elapsed().as_secs_f64() * 1000.0;
            if solved {
                correct += 1;
            }
        }
        let acc = (correct as f64 / tasks.len().max(1) as f64) * 100.0;
        let avg_ms = total_ms / tasks.len().max(1) as f64;
        let avg_turns = total_turns as f64 / tasks.len().max(1) as f64;
        println!(
            "  B: Bm25Bridge3 (~{} tok)           -> accuracy={:.1}% ({}/{}), avg_turns={:.2}, avg_lat={:.0}ms, malformed={}",
            bridge_catalog_tokens, acc, correct, tasks.len(), avg_turns, avg_ms, malformed
        );
        strategies.push(ToolStrategyMetrics {
            strategy: "B_Bm25Bridge3".to_string(),
            schema_tokens: bridge_catalog_tokens,
            tasks_total: tasks.len(),
            tasks_correct: correct,
            accuracy_pct: acc,
            avg_turns,
            avg_latency_ms: avg_ms,
            malformed_json_count: malformed,
        });
    }

    // Strategy C: Hybrid Pre-Filtered Top-8 BM25 (single-turn direct call, low schema tokens!)
    {
        let mut correct = 0usize;
        let mut malformed = 0usize;
        let mut total_ms = 0.0f64;
        let mut sum_schema_tok = 0usize;

        for task in &tasks {
            let hits = index.search(&task.prompt, 8).unwrap_or_default();
            let subset: Vec<ToolSpec> = hits
                .iter()
                .filter_map(|h| index.get(&h.namespaced_name).map(NamespacedTool::to_tool_spec))
                .collect();
            let sub_tok: usize = subset.iter().map(ToolSpec::estimated_tokens).sum();
            sum_schema_tok += sub_tok;

            let msgs = vec![
                Message::system("Call the single best matching tool for the user's request."),
                Message::user(task.prompt.clone()),
            ];
            let t0 = Instant::now();
            if let Ok(out) = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &msgs,
                    tools: &subset,
                    max_tokens: Some(256),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: Some("auto"),
                })
                .await
            {
                total_ms += t0.elapsed().as_secs_f64() * 1000.0;
                if let Some(tc) = out.tool_calls.first() {
                    if serde_json::from_str::<Value>(&tc.arguments).is_err() {
                        malformed += 1;
                    }
                    if tc.name == task.expected_tool {
                        correct += 1;
                    }
                }
            }
        }
        let avg_tok = sum_schema_tok / tasks.len().max(1);
        let acc = (correct as f64 / tasks.len().max(1) as f64) * 100.0;
        let avg_ms = total_ms / tasks.len().max(1) as f64;
        println!(
            "  C: HybridTop8BM25 (~{} tok)        -> accuracy={:.1}% ({}/{}), avg_turns=1.00, avg_lat={:.0}ms, malformed={}",
            avg_tok, acc, correct, tasks.len(), avg_ms, malformed
        );
        strategies.push(ToolStrategyMetrics {
            strategy: "C_HybridTop8BM25".to_string(),
            schema_tokens: avg_tok,
            tasks_total: tasks.len(),
            tasks_correct: correct,
            accuracy_pct: acc,
            avg_turns: 1.0,
            avg_latency_ms: avg_ms,
            malformed_json_count: malformed,
        });
    }

    Ok(ToolBenchReport {
        discovery,
        raw_catalog_tokens,
        bridge_catalog_tokens,
        strategies,
    })
}
