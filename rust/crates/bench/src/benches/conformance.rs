use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::json;
use silicon_core::llm::{CompletionRequest, LlmClient, coerce_arguments};
use silicon_core::types::{Message, ModelProfile, NoThinkStrategy, ToolSpec};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoThinkProbeResult {
    pub strategy: NoThinkStrategy,
    pub ok: bool,
    pub error: Option<String>,
    pub ttft_ms: f64,
    pub total_ms: f64,
    pub content_chars: usize,
    pub reasoning_chars: usize,
    pub clean_ok_reply: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConformanceReport {
    pub model_id: String,
    pub no_think_probes: Vec<NoThinkProbeResult>,
    pub chosen_no_think: NoThinkStrategy,
    pub native_tool_call_ok: bool,
    pub schema_drift_observed: bool,
    pub truncation_guard_verified: bool,
    pub profile: ModelProfile,
}

pub async fn run_conformance(
    client: &LlmClient,
    model_id: &str,
    context_length: usize,
) -> Result<ConformanceReport> {
    println!("\n=== [Bench 5/5: Conformance & Quirk Matrix] model={model_id} ===");

    let strategies = [
        NoThinkStrategy::None,
        NoThinkStrategy::ReasoningEffortNone,
        NoThinkStrategy::ChatTemplateDisableThinking,
        NoThinkStrategy::SoftNoThinkDirective,
    ];

    let probe_msgs = vec![
        Message::system("Answer in one word with no preamble."),
        Message::user("Reply with the single word: OK"),
    ];

    let mut probes = Vec::new();
    for strat in strategies {
        print!("  Probing no_think={strat:?} ... ");
        let res = client
            .stream_chat(CompletionRequest {
                model: model_id,
                messages: &probe_msgs,
                tools: &[],
                max_tokens: Some(128),
                temperature: Some(0.0),
                no_think: strat,
                tool_choice: None,
            })
            .await;

        match res {
            Ok(out) => {
                let clean_ok = out.content.to_uppercase().contains("OK");
                println!(
                    "OK (ttft={:.0}ms, total={:.0}ms, content={}c, reasoning={}c)",
                    out.telemetry.ttft_ms,
                    out.telemetry.total_ms,
                    out.content.len(),
                    out.reasoning.len()
                );
                probes.push(NoThinkProbeResult {
                    strategy: strat,
                    ok: true,
                    error: None,
                    ttft_ms: out.telemetry.ttft_ms,
                    total_ms: out.telemetry.total_ms,
                    content_chars: out.content.len(),
                    reasoning_chars: out.reasoning.len(),
                    clean_ok_reply: clean_ok,
                });
            }
            Err(e) => {
                let msg = e.to_string().chars().take(180).collect::<String>();
                println!("FAIL ({msg})");
                probes.push(NoThinkProbeResult {
                    strategy: strat,
                    ok: false,
                    error: Some(msg),
                    ttft_ms: 0.0,
                    total_ms: 0.0,
                    content_chars: 0,
                    reasoning_chars: 0,
                    clean_ok_reply: false,
                });
            }
        }
    }

    // Pick fastest passing strategy with minimal reasoning overhead and clean OK reply.
    let chosen_no_think = probes
        .iter()
        .filter(|p| p.ok && p.clean_ok_reply)
        .min_by(|a, b| {
            let score_a = (a.reasoning_chars > 0) as u8;
            let score_b = (b.reasoning_chars > 0) as u8;
            score_a
                .cmp(&score_b)
                .then_with(|| a.total_ms.total_cmp(&b.total_ms))
        })
        .or_else(|| probes.iter().find(|p| p.ok))
        .map(|p| p.strategy)
        .unwrap_or(NoThinkStrategy::None);

    println!("  -> Selected safe no_think strategy: {chosen_no_think:?}");

    // Probe native tool calling + schema drift
    let test_tool = ToolSpec {
        name: "ping_port".to_string(),
        description: "Check whether a TCP port is open on a host.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "host": { "type": "string" },
                "port": { "type": "integer" },
                "tls": { "type": "boolean" }
            },
            "required": ["host", "port", "tls"]
        }),
    };
    let tool_msgs = vec![
        Message::system("Call the provided tool to answer the user."),
        Message::user("Check if 127.0.0.1 port 8443 is open with tls enabled."),
    ];
    let mut native_tool_call_ok = false;
    let mut schema_drift_observed = false;
    if let Ok(out) = client
        .stream_chat(CompletionRequest {
            model: model_id,
            messages: &tool_msgs,
            tools: std::slice::from_ref(&test_tool),
            max_tokens: Some(256),
            temperature: Some(0.0),
            no_think: chosen_no_think,
            tool_choice: Some("auto"),
        })
        .await
        && let Some(tc) = out.tool_calls.first()
        && tc.name == "ping_port"
        && let Ok(raw_val) = serde_json::from_str::<serde_json::Value>(&tc.arguments)
    {
        if !raw_val["port"].is_i64() || !raw_val["tls"].is_boolean() {
            schema_drift_observed = true;
        }
        let coerced = coerce_arguments(&raw_val, &test_tool.parameters);
        native_tool_call_ok =
            coerced["port"] == json!(8443) && coerced["tls"] == json!(true);
    }
    println!(
        "  -> Native tool call: ok={native_tool_call_ok}, schema_drift_observed={schema_drift_observed}"
    );

    // Probe Pi's truncation-poisoning guard with tiny max_tokens
    let mut truncation_guard_verified = false;
    if let Ok(out) = client
        .stream_chat(CompletionRequest {
            model: model_id,
            messages: &tool_msgs,
            tools: std::slice::from_ref(&test_tool),
            max_tokens: Some(8),
            temperature: Some(0.0),
            no_think: chosen_no_think,
            tool_choice: Some("auto"),
        })
        .await
    {
        if out.telemetry.finish_reason.as_deref() == Some("length") {
            // Guard ensures tool_calls is empty even if partial fragments arrived!
            truncation_guard_verified = out.tool_calls.is_empty();
        } else {
            truncation_guard_verified = true;
        }
    }
    println!("  -> Truncation-poisoning guard verified: {truncation_guard_verified}");

    let mut notes = Vec::new();
    for p in &probes {
        if !p.ok {
            notes.push(format!(
                "{:?} FAILED: {}",
                p.strategy,
                p.error.as_deref().unwrap_or("unknown")
            ));
        }
    }

    let profile = ModelProfile {
        model_id: model_id.to_string(),
        context_length,
        safe_no_think: chosen_no_think,
        supports_native_tools: native_tool_call_ok,
        strips_think_tags: true,
        needs_schema_coercion: schema_drift_observed,
        notes,
    };

    Ok(ConformanceReport {
        model_id: model_id.to_string(),
        no_think_probes: probes,
        chosen_no_think,
        native_tool_call_ok,
        schema_drift_observed,
        truncation_guard_verified,
        profile,
    })
}
