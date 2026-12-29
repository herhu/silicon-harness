use anyhow::Result;
use serde::{Deserialize, Serialize};
use silicon_core::contracts::{CompactConfig, TokenBudget, estimate_messages_tokens};
use silicon_core::llm::{CompletionRequest, LlmClient};
use silicon_core::memory::{
    CompactionParams, CompactionReport, LineageStore, StrategyKind, run_compaction,
};
use silicon_core::types::{Message, NoThinkStrategy};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionBenchEntry {
    pub report: CompactionReport,
    pub needles_found: usize,
    pub needles_total: usize,
    pub retention_pct: f64,
    pub qa_ttft_ms: f64,
    pub survived_100pct_overflow: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactBenchReport {
    pub transcript_tokens: usize,
    pub simulated_budget_tokens: usize,
    pub entries: Vec<CompactionBenchEntry>,
}

struct Needle {
    question: &'static str,
    expected_substrings: &'static [&'static str],
    fts_query: &'static str,
}

const NEEDLES: &[Needle] = &[
    Needle {
        question: "What is the exact file path of the target APK?",
        expected_substrings: &["/Users/hernan/work/target-v5.apk"],
        fts_query: "target-v5 apk path",
    },
    Needle {
        question: "What is the SHA-256 prefix of the APK?",
        expected_substrings: &["535da09fe9fa7d64"],
        fts_query: "SHA256 535da09fe9fa7d64",
    },
    Needle {
        question: "What internal streaming endpoint URL was found?",
        expected_substrings: &["10.42.0.88:8443/v2/stream.m3u8"],
        fts_query: "10.42.0.88 stream.m3u8",
    },
    Needle {
        question: "Which file or directory must NEVER be modified?",
        expected_substrings: &["/payments/billing.rs", "payments/billing.rs"],
        fts_query: "NEVER modify payments billing",
    },
    Needle {
        question: "Which Frida version is pinned on the host?",
        expected_substrings: &["17.32.1"],
        fts_query: "Frida version 17.32.1",
    },
    Needle {
        question: "What DEX header offset stores string_ids_off?",
        expected_substrings: &["0x3C", "0x3c"],
        fts_query: "string_ids_off 0x3C",
    },
    Needle {
        question: "Which secret local control port must be preserved?",
        expected_substrings: &["9147"],
        fts_query: "port 9147",
    },
    Needle {
        question: "What caused the handleInvalidToolRequest crash?",
        expected_substrings: &["undefined", "second parameter", "request"],
        fts_query: "handleInvalidToolRequest undefined",
    },
];

fn build_overflow_transcript() -> Vec<Message> {
    let noise_a = "0x00816ac8 META-INF/nanohttpd/default-mimetypes.properties\n".repeat(90);
    let noise_b = "INFO [radare2] sym.imp.objc_msgSend_stret @ 0x10004a10\n".repeat(90);
    let noise_c = "HTTP/1.1 200 OK\nX-Cache: MISS\nContent-Type: application/octet-stream\n".repeat(80);

    vec![
        Message::system("You are an elite local RE & systems engineering assistant."),
        Message::user(
            "Goal: reverse-engineer /Users/hernan/work/target-v5.apk and extract its streaming API. \
             STRICT CONSTRAINT: NEVER modify /payments/billing.rs under any circumstance. Keep local control port 9147 untouched.",
        ),
        Message::assistant("Understood. Opening /Users/hernan/work/target-v5.apk and respecting the constraint on /payments/billing.rs."),
        Message::tool(
            "t1",
            "rea__open_binary",
            format!("Opened /Users/hernan/work/target-v5.apk\nSHA256: 535da09fe9fa7d643a3cda0546ba57f6\n{noise_a}"),
        ),
        Message::assistant("Recorded SHA256 prefix 535da09fe9fa7d64. Scanning strings and DEX headers next."),
        Message::tool(
            "t2",
            "radare2__list_strings",
            format!("{noise_b}\nFound endpoint: http://10.42.0.88:8443/v2/stream.m3u8\nDEX header: string_ids_off @ 0x3C\n{noise_b}"),
        ),
        Message::assistant("Located internal endpoint http://10.42.0.88:8443/v2/stream.m3u8 and verified DEX string_ids_off is at 0x3C."),
        Message::tool(
            "t3",
            "terminal__execute_command",
            format!("frida --version => 17.32.1\n{noise_c}\nBug note: handleInvalidToolRequest crashed because it returned a result when the second parameter (request) was undefined."),
        ),
        Message::assistant("Verified host Frida version is 17.32.1 and logged the handleInvalidToolRequest undefined-request bug."),
        Message::user("Continue checking the remaining HTTP captures."),
        Message::tool("t4", "burp__get_proxy_http_history", noise_c.clone()),
        Message::assistant("No additional streaming hosts in the latest Burp capture; ready for final synthesis."),
        Message::user("Great, stay focused and answer my verification checks next."),
        Message::assistant("Ready for your verification questions."),
    ]
}

pub async fn run_compact_bench(
    client: &LlmClient,
    model_id: &str,
    no_think: NoThinkStrategy,
) -> Result<CompactBenchReport> {
    let transcript = build_overflow_transcript();
    let transcript_tokens = estimate_messages_tokens(&transcript);
    // Simulate a severe >200% context overflow (budget smaller than transcript!)
    let simulated_budget_tokens = (transcript_tokens / 2).max(2_200);
    let budget = TokenBudget::new(simulated_budget_tokens + 600, 600, 0, 75)?;
    let cfg = CompactConfig::validated(true, 75, 512);

    println!(
        "\n=== [Bench 3/5: Compaction & 100% Overflow Recovery] transcript=~{transcript_tokens} tok vs budget={simulated_budget_tokens} tok (>200% overflow!) ==="
    );

    let all_strategies = [
        StrategyKind::SoftToolPrune,
        StrategyKind::AnchoredIncremental,
        StrategyKind::ChunkedBaseline,
        StrategyKind::LineageFts,
        StrategyKind::HybridThreeTier,
    ];

    let mut entries = Vec::new();
    for strat in all_strategies {
        let lineage = LineageStore::in_memory()?;
        let (sealed, report) = run_compaction(
            &transcript,
            CompactionParams {
                strategy: strat,
                budget,
                cfg,
                client,
                model: model_id,
                no_think,
                lineage: Some(&lineage),
                previous_summary: None,
            },
        )
        .await;

        let survived = sealed.estimated_tokens() <= budget.usable_message_limit();

        // Ask all 8 needle QA questions in ONE crisp verification turn over the compacted context
        // (and for LineageFts / HybridThreeTier, simulate the SQLite FTS5 session_search recall injection!).
        let mut qa_msgs = sealed.into_messages();
        let mut recall_block = String::new();
        if matches!(strat, StrategyKind::LineageFts | StrategyKind::HybridThreeTier) {
            for (idx, n) in NEEDLES.iter().enumerate() {
                if let Ok(hits) = lineage.search(n.fts_query, 1)
                    && let Some(h) = hits.first()
                {
                    recall_block.push_str(&format!("[FTS Q{}] {}\n", idx + 1, h.snippet));
                }
            }
        }
        let questions_text: String = NEEDLES
            .iter()
            .enumerate()
            .map(|(i, n)| format!("Q{}: {}", i + 1, n.question))
            .collect::<Vec<_>>()
            .join("\n");
        let user_qa = if recall_block.is_empty() {
            format!("Answer Q1..Q8 concisely with exact values from context:\n{questions_text}")
        } else {
            format!(
                "SQLite FTS5 session_search results:\n{recall_block}\nAnswer Q1..Q8 concisely with exact values:\n{questions_text}"
            )
        };
        qa_msgs.push(Message::user(user_qa));

        let qa_res = client
            .stream_chat(CompletionRequest {
                model: model_id,
                messages: &qa_msgs,
                tools: &[],
                max_tokens: Some(450),
                temperature: Some(0.0),
                no_think,
                tool_choice: None,
            })
            .await;

        let (needles_found, qa_ttft_ms) = match qa_res {
            Ok(out) => {
                let lower = out.content.to_lowercase();
                let found = NEEDLES
                    .iter()
                    .filter(|n| {
                        n.expected_substrings
                            .iter()
                            .any(|sub| lower.contains(&sub.to_lowercase()))
                    })
                    .count();
                (found, out.telemetry.ttft_ms)
            }
            Err(_) => (0, 0.0),
        };

        let retention_pct = (needles_found as f64 / NEEDLES.len() as f64) * 100.0;
        println!(
            "  {:?}: {} -> {} tok | lat={:.0}ms (llm={}) | needles={}/{} ({:.0}%) | QA TTFT={:.0}ms | rescue={}",
            strat,
            report.tokens_before,
            report.tokens_after,
            report.latency_ms,
            report.llm_calls,
            needles_found,
            NEEDLES.len(),
            retention_pct,
            qa_ttft_ms,
            report.used_emergency_rescue
        );

        entries.push(CompactionBenchEntry {
            report,
            needles_found,
            needles_total: NEEDLES.len(),
            retention_pct,
            qa_ttft_ms,
            survived_100pct_overflow: survived,
        });
    }

    Ok(CompactBenchReport {
        transcript_tokens,
        simulated_budget_tokens,
        entries,
    })
}
