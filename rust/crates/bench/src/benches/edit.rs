use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use silicon_core::edit::{
    EditDialect, apply_exact_unique, apply_fuzzy_cascade, apply_unified_patch_dsl,
};
use silicon_core::llm::{CompletionRequest, LlmClient};
use silicon_core::types::{Message, NoThinkStrategy, ToolSpec};
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditDialectMetrics {
    pub dialect: EditDialect,
    pub tasks_total: usize,
    pub first_try_applied: usize,
    pub semantic_pass: usize,
    pub apply_rate_pct: f64,
    pub semantic_pass_pct: f64,
    pub avg_latency_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditBenchReport {
    pub model_id: String,
    pub dialects: Vec<EditDialectMetrics>,
}

struct EditCase {
    name: &'static str,
    source: &'static str,
    instruction: &'static str,
    must_contain: &'static [&'static str],
    must_not_contain: &'static [&'static str],
}

const CASES: &[EditCase] = &[
    EditCase {
        name: "rust_nested_guard",
        source: "\
pub fn process_frame(buf: &[u8], limit: usize) -> Result<usize, &'static str> {
    if buf.is_empty() {
        return Err(\"empty\");
    }
    for (idx, chunk) in buf.chunks(16).enumerate() {
        if chunk.len() < 4 {
            return Err(\"short chunk\");
        }
        if idx > limit {
            return Err(\"limit\");
        }
    }
    Ok(buf.len())
}
",
        instruction: "Change `if idx > limit` to `if idx >= limit` and change the error string from `\"limit\"` to `\"frame_limit_exceeded\"`.",
        must_contain: &["if idx >= limit", "\"frame_limit_exceeded\""],
        must_not_contain: &["if idx > limit", "Err(\"limit\")"],
    },
    EditCase {
        name: "ts_invalid_tool_bugfix",
        source: "\
export function createHandlers(ctl: Controller) {
  return {
    handleInvalidToolRequest: (error: Error, request?: ToolReq) => {
      const msg = error.message.slice(0, 200);
      ctl.createStatus({ status: 'error', text: msg });
      return invalidToolRequestResult(error.message);
    },
  };
}
",
        instruction: "Fix handleInvalidToolRequest so that if `!request` it returns `undefined` instead of calling `invalidToolRequestResult(error.message)`.",
        must_contain: &["if (!request)", "return undefined"],
        must_not_contain: &[],
    },
    EditCase {
        name: "python_retry_backoff",
        source: "\
def fetch_with_retry(client, url, retries=3):
    for attempt in range(retries):
        resp = client.get(url)
        if resp.status == 200:
            return resp.body
        time.sleep(1)
    raise RuntimeError('failed')
",
        instruction: "Replace fixed `time.sleep(1)` with exponential backoff `time.sleep(2 ** attempt)` and include the url in the RuntimeError message.",
        must_contain: &["2 ** attempt", "url"],
        must_not_contain: &["time.sleep(1)"],
    },
    EditCase {
        name: "rust_repeated_match_arms",
        source: "\
fn status_code(kind: &str) -> u16 {
    match kind {
        \"ok\" => 200,
        \"created\" => 201,
        \"timeout\" => 500,
        \"overflow\" => 500,
        _ => 400,
    }
}
",
        instruction: "Change only the `\"timeout\"` arm from 500 to 504 and the `\"overflow\"` arm from 500 to 413.",
        must_contain: &["\"timeout\" => 504", "\"overflow\" => 413"],
        must_not_contain: &["\"timeout\" => 500", "\"overflow\" => 500"],
    },
    EditCase {
        name: "json_config_cleanup",
        source: "\
{
  \"autoCompact\": true,
  \"thresholdPercent\": 75,
  \"keepRecentTokens\": 6000,
  \"parallelSlots\": 4
}
",
        instruction: "Update thresholdPercent to 80 and parallelSlots to 1.",
        must_contain: &["\"thresholdPercent\": 80", "\"parallelSlots\": 1"],
        must_not_contain: &["\"parallelSlots\": 4"],
    },
];

pub async fn run_edit_bench(
    client: &LlmClient,
    model_id: &str,
    no_think: NoThinkStrategy,
) -> Result<EditBenchReport> {
    println!("\n=== [Bench 4/5: File Edit Dialect Accuracy] cases={} ===", CASES.len());

    let replace_tool = ToolSpec {
        name: "edit_file".to_string(),
        description: "Replace an existing snippet in the file with new_string.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "old_string": { "type": "string" },
                "new_string": { "type": "string" }
            },
            "required": ["old_string", "new_string"]
        }),
    };
    let patch_tool = ToolSpec {
        name: "apply_patch".to_string(),
        description: "Apply a unified diff patch with *** Begin Patch / @@ / - / + / *** End Patch.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "patch": { "type": "string" }
            },
            "required": ["patch"]
        }),
    };

    let mut dialects_out = Vec::new();

    // Run replace-based call once per case and test BOTH ExactUnique and FuzzyCascade on the exact model output!
    let mut exact_applied = 0usize;
    let mut exact_pass = 0usize;
    let mut fuzzy_applied = 0usize;
    let mut fuzzy_pass = 0usize;
    let mut replace_ms = 0.0f64;

    for case in CASES {
        let msgs = vec![
            Message::system("Use the edit_file tool to make the requested change precisely."),
            Message::user(format!(
                "File ({}):\n```\n{}\n```\nTask: {}",
                case.name, case.source, case.instruction
            )),
        ];
        let t0 = Instant::now();
        if let Ok(out) = client
            .stream_chat(CompletionRequest {
                model: model_id,
                messages: &msgs,
                tools: std::slice::from_ref(&replace_tool),
                max_tokens: Some(400),
                temperature: Some(0.0),
                no_think,
                tool_choice: Some("auto"),
            })
            .await
        {
            replace_ms += t0.elapsed().as_secs_f64() * 1000.0;
            if let Some(tc) = out.tool_calls.first()
                && let Ok(v) = serde_json::from_str::<Value>(&tc.arguments)
            {
                let old = v["old_string"].as_str().unwrap_or("");
                let new = v["new_string"].as_str().unwrap_or("");

                if let Ok(r) = apply_exact_unique(case.source, old, new) {
                    exact_applied += 1;
                    if check_case(&r.updated_content, case) {
                        exact_pass += 1;
                    }
                }
                if let Ok(r) = apply_fuzzy_cascade(case.source, old, new) {
                    fuzzy_applied += 1;
                    if check_case(&r.updated_content, case) {
                        fuzzy_pass += 1;
                    }
                }
            }
        }
    }

    let n = CASES.len() as f64;
    let avg_replace_ms = replace_ms / n;
    println!(
        "  A: ExactUnique     -> apply={}/{} ({:.0}%), pass={}/{} ({:.0}%), avg_lat={:.0}ms",
        exact_applied,
        CASES.len(),
        (exact_applied as f64 / n) * 100.0,
        exact_pass,
        CASES.len(),
        (exact_pass as f64 / n) * 100.0,
        avg_replace_ms
    );
    println!(
        "  B: FuzzyCascade    -> apply={}/{} ({:.0}%), pass={}/{} ({:.0}%), avg_lat={:.0}ms",
        fuzzy_applied,
        CASES.len(),
        (fuzzy_applied as f64 / n) * 100.0,
        fuzzy_pass,
        CASES.len(),
        (fuzzy_pass as f64 / n) * 100.0,
        avg_replace_ms
    );

    dialects_out.push(EditDialectMetrics {
        dialect: EditDialect::ExactUnique,
        tasks_total: CASES.len(),
        first_try_applied: exact_applied,
        semantic_pass: exact_pass,
        apply_rate_pct: (exact_applied as f64 / n) * 100.0,
        semantic_pass_pct: (exact_pass as f64 / n) * 100.0,
        avg_latency_ms: avg_replace_ms,
    });
    dialects_out.push(EditDialectMetrics {
        dialect: EditDialect::FuzzyCascade,
        tasks_total: CASES.len(),
        first_try_applied: fuzzy_applied,
        semantic_pass: fuzzy_pass,
        apply_rate_pct: (fuzzy_applied as f64 / n) * 100.0,
        semantic_pass_pct: (fuzzy_pass as f64 / n) * 100.0,
        avg_latency_ms: avg_replace_ms,
    });

    // Dialect C: UnifiedPatchDsl
    let mut patch_applied = 0usize;
    let mut patch_pass = 0usize;
    let mut patch_ms = 0.0f64;

    for case in CASES {
        let msgs = vec![
            Message::system(
                "Use the apply_patch tool with unified diff lines starting with ' ' (context), '-' (removed), '+' (added).",
            ),
            Message::user(format!(
                "File ({}):\n```\n{}\n```\nTask: {}",
                case.name, case.source, case.instruction
            )),
        ];
        let t0 = Instant::now();
        if let Ok(out) = client
            .stream_chat(CompletionRequest {
                model: model_id,
                messages: &msgs,
                tools: std::slice::from_ref(&patch_tool),
                max_tokens: Some(400),
                temperature: Some(0.0),
                no_think,
                tool_choice: Some("auto"),
            })
            .await
        {
            patch_ms += t0.elapsed().as_secs_f64() * 1000.0;
            if let Some(tc) = out.tool_calls.first()
                && let Ok(v) = serde_json::from_str::<Value>(&tc.arguments)
            {
                let patch = v["patch"].as_str().unwrap_or("");
                if let Ok(r) = apply_unified_patch_dsl(case.source, patch) {
                    patch_applied += 1;
                    if check_case(&r.updated_content, case) {
                        patch_pass += 1;
                    }
                }
            }
        }
    }

    let avg_patch_ms = patch_ms / n;
    println!(
        "  C: UnifiedPatchDsl -> apply={}/{} ({:.0}%), pass={}/{} ({:.0}%), avg_lat={:.0}ms",
        patch_applied,
        CASES.len(),
        (patch_applied as f64 / n) * 100.0,
        patch_pass,
        CASES.len(),
        (patch_pass as f64 / n) * 100.0,
        avg_patch_ms
    );

    dialects_out.push(EditDialectMetrics {
        dialect: EditDialect::UnifiedPatchDsl,
        tasks_total: CASES.len(),
        first_try_applied: patch_applied,
        semantic_pass: patch_pass,
        apply_rate_pct: (patch_applied as f64 / n) * 100.0,
        semantic_pass_pct: (patch_pass as f64 / n) * 100.0,
        avg_latency_ms: avg_patch_ms,
    });

    Ok(EditBenchReport {
        model_id: model_id.to_string(),
        dialects: dialects_out,
    })
}

fn check_case(updated: &str, case: &EditCase) -> bool {
    let has_all = case.must_contain.iter().all(|s| updated.contains(s));
    let has_none = case.must_not_contain.iter().all(|s| !updated.contains(s));
    has_all && has_none
}
