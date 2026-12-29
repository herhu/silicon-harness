use anyhow::Result;
use serde::{Deserialize, Serialize};
use silicon_core::kv::{KvPrefixAuditor, normalize_for_kv};
use silicon_core::llm::{CompletionRequest, LlmClient};
use silicon_core::silicon::read_swap_stats;
use silicon_core::types::{Message, NoThinkStrategy};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KvConditionResult {
    pub condition: String,
    pub target_tokens: usize,
    pub turn1_ttft_ms: f64,
    pub turn2_ttft_ms: f64,
    pub turn1_prompt_tokens: Option<usize>,
    pub turn2_prompt_tokens: Option<usize>,
    pub ttft_speedup_pct: f64,
    pub auditor_reused_ratio: f64,
    pub swap_delta_mb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KvBenchReport {
    pub model_id: String,
    pub trials: Vec<KvConditionResult>,
}

fn build_synthetic_code_context(approx_tokens: usize, seed_tag: &str) -> String {
    // Deterministic realistic code + symbol table so llama.cpp/MLX tokenization is authentic.
    let target_chars = approx_tokens * 36 / 10;
    let mut s = format!("# Repository Snapshot ({seed_tag})\n");
    let mut i = 0usize;
    while s.len() < target_chars {
        s.push_str(&format!(
            "pub fn module_{i:04}_handler(req_id: u64, payload: &[u8]) -> Result<usize, Error> {{\n\
             \x20   let checksum = fnv1a_hash(payload, {i});\n\
             \x20   if checksum % 17 == 0 {{ return Err(Error::InvalidFrame(req_id)); }}\n\
             \x20   Ok(payload.len().saturating_add({i}))\n\
             }}\n\n"
        ));
        i += 1;
    }
    s
}

pub async fn run_kv_bench(
    client: &LlmClient,
    model_id: &str,
    no_think: NoThinkStrategy,
    sizes: &[usize],
) -> Result<KvBenchReport> {
    println!("\n=== [Bench 1/5: KV-Cache & Silicon Physics] sizes={sizes:?} ===");
    let mut trials = Vec::new();

    for &size in sizes {
        let base_doc = build_synthetic_code_context(size, &format!("size_{size}"));

        // Condition A: Bit-perfect static prefix (Hermes/Claude) + <think> stripped
        {
            let swap_before = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
            let mut auditor = KvPrefixAuditor::default();
            let sys = format!("You are a concise Rust code analyst. Date: 2026-12-26.\n{base_doc}");
            let t1_msgs = vec![
                Message::system(sys.clone()),
                Message::user("What modulo check causes Error::InvalidFrame? Answer in 5 words."),
            ];
            let _ = auditor.record_turn(&t1_msgs);
            let r1 = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &t1_msgs,
                    tools: &[],
                    max_tokens: Some(48),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: None,
                })
                .await?;

            let mut t2_msgs = t1_msgs.clone();
            t2_msgs.push(Message::assistant(r1.content.clone()));
            t2_msgs.push(Message::user("Which hash function is called? Answer in 3 words."));
            let t2_msgs = normalize_for_kv(&t2_msgs);
            let audit2 = auditor.record_turn(&t2_msgs);
            let r2 = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &t2_msgs,
                    tools: &[],
                    max_tokens: Some(48),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: None,
                })
                .await?;
            let swap_after = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
            let speedup = (1.0 - (r2.telemetry.ttft_ms / r1.telemetry.ttft_ms.max(1.0))) * 100.0;
            println!(
                "  [{size} tok] A: BitPerfectStatic  -> T1 TTFT={:.0}ms, T2 TTFT={:.0}ms ({:+.1}%), prefix_hit={:.0}%",
                r1.telemetry.ttft_ms,
                r2.telemetry.ttft_ms,
                speedup,
                audit2.prefix_hit_ratio * 100.0
            );
            trials.push(KvConditionResult {
                condition: "A_BitPerfectStatic".to_string(),
                target_tokens: size,
                turn1_ttft_ms: r1.telemetry.ttft_ms,
                turn2_ttft_ms: r2.telemetry.ttft_ms,
                turn1_prompt_tokens: r1.telemetry.prompt_tokens,
                turn2_prompt_tokens: r2.telemetry.prompt_tokens,
                ttft_speedup_pct: speedup,
                auditor_reused_ratio: audit2.prefix_hit_ratio,
                swap_delta_mb: swap_after - swap_before,
            });
        }

        // Condition B: Dynamic timestamp in system prompt (breaks KV prefix at token 0!)
        {
            let swap_before = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
            let mut auditor = KvPrefixAuditor::default();
            let doc_b = build_synthetic_code_context(size, &format!("dyn_{size}"));
            let t1_msgs = vec![
                Message::system(format!(
                    "You are a concise Rust code analyst. Timestamp: 2026-12-26T00:01:01Z.\n{doc_b}"
                )),
                Message::user("What modulo check causes Error::InvalidFrame? Answer in 5 words."),
            ];
            let _ = auditor.record_turn(&t1_msgs);
            let r1 = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &t1_msgs,
                    tools: &[],
                    max_tokens: Some(48),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: None,
                })
                .await?;

            // Mutate timestamp in system prompt on Turn 2!
            let t2_msgs = vec![
                Message::system(format!(
                    "You are a concise Rust code analyst. Timestamp: 2026-12-26T00:01:09Z.\n{doc_b}"
                )),
                t1_msgs[1].clone(),
                Message::assistant(r1.content.clone()),
                Message::user("Which hash function is called? Answer in 3 words."),
            ];
            let audit2 = auditor.record_turn(&t2_msgs);
            let r2 = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &t2_msgs,
                    tools: &[],
                    max_tokens: Some(48),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: None,
                })
                .await?;
            let swap_after = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
            let speedup = (1.0 - (r2.telemetry.ttft_ms / r1.telemetry.ttft_ms.max(1.0))) * 100.0;
            println!(
                "  [{size} tok] B: DynamicTimestamp  -> T1 TTFT={:.0}ms, T2 TTFT={:.0}ms ({:+.1}%), prefix_hit={:.0}%",
                r1.telemetry.ttft_ms,
                r2.telemetry.ttft_ms,
                speedup,
                audit2.prefix_hit_ratio * 100.0
            );
            trials.push(KvConditionResult {
                condition: "B_DynamicTimestamp".to_string(),
                target_tokens: size,
                turn1_ttft_ms: r1.telemetry.ttft_ms,
                turn2_ttft_ms: r2.telemetry.ttft_ms,
                turn1_prompt_tokens: r1.telemetry.prompt_tokens,
                turn2_prompt_tokens: r2.telemetry.prompt_tokens,
                ttft_speedup_pct: speedup,
                auditor_reused_ratio: audit2.prefix_hit_ratio,
                swap_delta_mb: swap_after - swap_before,
            });
        }

        // Condition C: Unstripped <think> trace re-injected into assistant history
        {
            let swap_before = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
            let mut auditor = KvPrefixAuditor::default();
            let doc_c = build_synthetic_code_context(size, &format!("think_{size}"));
            let sys = format!("You are a concise Rust code analyst. Date: 2026-12-26.\n{doc_c}");
            let t1_msgs = vec![
                Message::system(sys),
                Message::user("What modulo check causes Error::InvalidFrame? Answer in 5 words."),
            ];
            let _ = auditor.record_turn(&t1_msgs);
            let r1 = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &t1_msgs,
                    tools: &[],
                    max_tokens: Some(48),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: None,
                })
                .await?;

            let bloated_think = format!(
                "<think>{}</think>\n{}",
                "Let me trace module_0000_handler carefully step by step. ".repeat(60),
                r1.content
            );
            let mut t2_msgs = t1_msgs.clone();
            t2_msgs.push(Message::assistant(bloated_think));
            t2_msgs.push(Message::user("Which hash function is called? Answer in 3 words."));
            let audit2 = auditor.record_turn(&t2_msgs);
            let r2 = client
                .stream_chat(CompletionRequest {
                    model: model_id,
                    messages: &t2_msgs,
                    tools: &[],
                    max_tokens: Some(48),
                    temperature: Some(0.0),
                    no_think,
                    tool_choice: None,
                })
                .await?;
            let swap_after = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
            let speedup = (1.0 - (r2.telemetry.ttft_ms / r1.telemetry.ttft_ms.max(1.0))) * 100.0;
            println!(
                "  [{size} tok] C: UnstrippedThink   -> T1 TTFT={:.0}ms, T2 TTFT={:.0}ms ({:+.1}%), extra_prompt_tok={}",
                r1.telemetry.ttft_ms,
                r2.telemetry.ttft_ms,
                speedup,
                r2.telemetry
                    .prompt_tokens
                    .unwrap_or(0)
                    .saturating_sub(r1.telemetry.prompt_tokens.unwrap_or(0))
            );
            trials.push(KvConditionResult {
                condition: "C_UnstrippedThink".to_string(),
                target_tokens: size,
                turn1_ttft_ms: r1.telemetry.ttft_ms,
                turn2_ttft_ms: r2.telemetry.ttft_ms,
                turn1_prompt_tokens: r1.telemetry.prompt_tokens,
                turn2_prompt_tokens: r2.telemetry.prompt_tokens,
                ttft_speedup_pct: speedup,
                auditor_reused_ratio: audit2.prefix_hit_ratio,
                swap_delta_mb: swap_after - swap_before,
            });
        }
    }

    Ok(KvBenchReport {
        model_id: model_id.to_string(),
        trials,
    })
}
