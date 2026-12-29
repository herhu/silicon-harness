mod benches;

use anyhow::{Context, Result};
use chrono::Utc;
use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use silicon_core::llm::LlmClient;
use silicon_core::silicon::{SiliconSnapshot, capture_silicon_snapshot, enforce_resident_model};
use silicon_core::types::NoThinkStrategy;
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "silicon-bench", about = "Empirical M5 32GB Local Harness Benchmark Suite")]
struct Cli {
    /// LM Studio OpenAI-compatible base URL
    #[arg(long, default_value = "http://127.0.0.1:1234/v1")]
    base_url: String,

    /// Optional LM Studio Bearer API token (also reads LM_API_TOKEN env var)
    #[arg(long, env = "LM_API_TOKEN")]
    api_key: Option<String>,

    /// Explicit model ID (defaults to currently resident model in `lms ps`)
    #[arg(long)]
    model: Option<String>,

    /// Allow loading a non-resident model (overrides Zero-Swap Governor)
    #[arg(long, default_value_t = false)]
    allow_swap: bool,

    /// Path to LM Studio mcp.json
    #[arg(long, default_value = "/Users/hernan/.lmstudio/mcp.json")]
    mcp_json: PathBuf,

    /// Output directory for scorecard.md, raw.json, and model-profiles.json
    #[arg(long, default_value = "results")]
    out_dir: PathBuf,

    /// Comma-separated prompt token sizes for kv-bench
    #[arg(long, default_value = "4000,12000")]
    kv_sizes: String,

    #[command(subcommand)]
    cmd: BenchCmd,
}

#[derive(Subcommand)]
enum BenchCmd {
    Conformance,
    Kv,
    Tool,
    Compact,
    Edit,
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FullScorecard {
    generated_at: String,
    silicon: SiliconSnapshot,
    model_id: String,
    conformance: Option<benches::conformance::ConformanceReport>,
    kv: Option<benches::kv::KvBenchReport>,
    tool: Option<benches::tool::ToolBenchReport>,
    compact: Option<benches::compact::CompactBenchReport>,
    edit: Option<benches::edit::EditBenchReport>,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(std::env::var("RUST_LOG").unwrap_or_else(|_| "warn".to_string()))
        .init();

    let cli = Cli::parse();
    let silicon = capture_silicon_snapshot();
    println!(
        "Silicon Telemetry: {} | {:.1} GB Unified RAM | Loaded models: {}",
        silicon.chip,
        silicon.total_ram_gb,
        silicon.loaded_models.len()
    );
    for adv in &silicon.advisories {
        println!("  [ADVISORY] {adv}");
    }

    let client = LlmClient::with_api_key(&cli.base_url, cli.api_key.clone())?;
    let models = client
        .list_models()
        .await
        .context("LM Studio server is not reachable — run `lms server start` first")?;

    let model_id = if let Some(m) = cli.model.clone() {
        m
    } else if let Some(resident) = silicon.loaded_models.first() {
        resident.identifier.clone()
    } else if let Some(first) = models.first() {
        first.id.clone()
    } else {
        anyhow::bail!("No loaded model found in LM Studio");
    };

    if !cli.allow_swap {
        enforce_resident_model(&model_id, &silicon)?;
    }
    let context_length = silicon
        .loaded_models
        .iter()
        .find(|m| m.identifier == model_id || m.model == model_id)
        .and_then(|m| m.context_length)
        .unwrap_or(32_768);

    let kv_sizes: Vec<usize> = cli
        .kv_sizes
        .split(',')
        .filter_map(|s| s.trim().parse::<usize>().ok())
        .collect();

    std::fs::create_dir_all(&cli.out_dir)?;

    let mut scorecard = FullScorecard {
        generated_at: Utc::now().to_rfc3339(),
        silicon,
        model_id: model_id.clone(),
        conformance: None,
        kv: None,
        tool: None,
        compact: None,
        edit: None,
    };

    // Always determine safe no-think strategy first (either via conformance bench or cached profile).
    let mut no_think = NoThinkStrategy::None;
    let profile_path = cli.out_dir.join("model-profiles.json");

    if matches!(cli.cmd, BenchCmd::Conformance | BenchCmd::All) {
        let rep = benches::conformance::run_conformance(&client, &model_id, context_length).await?;
        no_think = rep.chosen_no_think;
        std::fs::write(&profile_path, serde_json::to_string_pretty(&rep.profile)?)?;
        scorecard.conformance = Some(rep);
    } else if let Ok(raw) = std::fs::read_to_string(&profile_path)
        && let Ok(prof) = serde_json::from_str::<silicon_core::types::ModelProfile>(&raw)
    {
        no_think = prof.safe_no_think;
    }

    if matches!(cli.cmd, BenchCmd::Kv | BenchCmd::All) {
        scorecard.kv = Some(benches::kv::run_kv_bench(&client, &model_id, no_think, &kv_sizes).await?);
    }
    if matches!(cli.cmd, BenchCmd::Tool | BenchCmd::All) {
        scorecard.tool = Some(
            benches::tool::run_tool_bench(&client, &model_id, no_think, &cli.mcp_json).await?,
        );
    }
    if matches!(cli.cmd, BenchCmd::Compact | BenchCmd::All) {
        scorecard.compact =
            Some(benches::compact::run_compact_bench(&client, &model_id, no_think).await?);
    }
    if matches!(cli.cmd, BenchCmd::Edit | BenchCmd::All) {
        scorecard.edit = Some(benches::edit::run_edit_bench(&client, &model_id, no_think).await?);
    }

    let raw_path = cli.out_dir.join("raw.json");
    std::fs::write(&raw_path, serde_json::to_string_pretty(&scorecard)?)?;

    let md = render_markdown_scorecard(&scorecard);
    let md_path = cli.out_dir.join("scorecard.md");
    std::fs::write(&md_path, md)?;

    println!("\nSaved results to:");
    println!("  - {}", md_path.display());
    println!("  - {}", raw_path.display());
    if profile_path.exists() {
        println!("  - {}", profile_path.display());
    }
    Ok(())
}

fn render_markdown_scorecard(sc: &FullScorecard) -> String {
    let mut md = String::new();
    md.push_str("# Silicon Harness Phase 0 Empirical Scorecard\n\n");
    md.push_str(&format!(
        "- **Generated:** `{}`\n- **Hardware:** `{}` ({:.1} GB Unified Memory)\n- **Resident Model:** `{}`\n",
        sc.generated_at, sc.silicon.chip, sc.silicon.total_ram_gb, sc.model_id
    ));
    if let Some(sw) = &sc.silicon.swap {
        md.push_str(&format!(
            "- **macOS Swap at Start:** {:.1} MB used / {:.1} MB total\n",
            sw.used_mb, sw.total_mb
        ));
    }
    if !sc.silicon.advisories.is_empty() {
        md.push_str("\n### Hardware Advisories\n");
        for a in &sc.silicon.advisories {
            md.push_str(&format!("- {a}\n"));
        }
    }

    if let Some(c) = &sc.conformance {
        md.push_str("\n## 1. Conformance & Quirk Matrix\n\n");
        md.push_str(&format!(
            "- **Winning Safe `no_think` Strategy:** `{:?}`\n- **Native Tool Calling:** `{}` | **Schema Drift Observed:** `{}` | **Truncation Guard Verified:** `{}`\n\n",
            c.chosen_no_think,
            c.native_tool_call_ok,
            c.schema_drift_observed,
            c.truncation_guard_verified
        ));
        md.push_str("| Strategy | Status | TTFT (ms) | Total (ms) | Reasoning Chars | Clean OK |\n| :--- | :--- | ---: | ---: | ---: | :--- |\n");
        for p in &c.no_think_probes {
            md.push_str(&format!(
                "| `{:?}` | {} | {:.0} | {:.0} | {} | {} |\n",
                p.strategy,
                if p.ok { "PASS" } else { "FAIL" },
                p.ttft_ms,
                p.total_ms,
                p.reasoning_chars,
                p.clean_ok_reply
            ));
        }
    }

    if let Some(kv) = &sc.kv {
        md.push_str("\n## 2. KV-Cache & Silicon Physics (`kv-bench`)\n\n");
        md.push_str("| Condition | Target Tok | T1 TTFT (ms) | T2 TTFT (ms) | T2 Speedup | Prefix Reuse | Swap Δ (MB) |\n| :--- | ---: | ---: | ---: | ---: | ---: | ---: |\n");
        for t in &kv.trials {
            md.push_str(&format!(
                "| `{}` | {} | {:.0} | {:.0} | {:+.1}% | {:.0}% | {:+.1} |\n",
                t.condition,
                t.target_tokens,
                t.turn1_ttft_ms,
                t.turn2_ttft_ms,
                t.ttft_speedup_pct,
                t.auditor_reused_ratio * 100.0,
                t.swap_delta_mb
            ));
        }
    }

    if let Some(tb) = &sc.tool {
        md.push_str("\n## 3. 10-MCP Tool Exposure Scaling (`tool-bench`)\n\n");
        md.push_str(&format!(
            "- **Live Servers:** {}/{} (`{}`)\n- **Discovered Tools:** {} (duplicates safely namespaced: `{:?}`)\n- **Schema Overhead:** RawAll `~{}` tok vs BM25 Bridge `~{}` tok\n\n",
            tb.discovery.servers_live.len(),
            tb.discovery.servers_configured,
            tb.discovery.servers_live.join(", "),
            tb.discovery.total_tools,
            tb.discovery.duplicate_original_names,
            tb.raw_catalog_tokens,
            tb.bridge_catalog_tokens
        ));
        md.push_str("| Strategy | Schema Tokens | Accuracy | Avg Turns | Avg Latency (ms) | Malformed JSON |\n| :--- | ---: | ---: | ---: | ---: | ---: |\n");
        for s in &tb.strategies {
            md.push_str(&format!(
                "| `{}` | {} | {:.1}% ({}/{}) | {:.2} | {:.0} | {} |\n",
                s.strategy,
                s.schema_tokens,
                s.accuracy_pct,
                s.tasks_correct,
                s.tasks_total,
                s.avg_turns,
                s.avg_latency_ms,
                s.malformed_json_count
            ));
        }
    }

    if let Some(cb) = &sc.compact {
        md.push_str("\n## 4. Compaction & 100% Overflow Recovery (`compact-bench`)\n\n");
        md.push_str(&format!(
            "- **Transcript:** `~{}` tokens vs **Budget:** `{}` tokens (>200% overflow stress test)\n\n",
            cb.transcript_tokens, cb.simulated_budget_tokens
        ));
        md.push_str("| Strategy | Tokens Before → After | Latency (ms) | LLM Calls | Needle Retention | QA TTFT (ms) | 100% Survival | Tier-3 Rescue |\n| :--- | :--- | ---: | ---: | ---: | ---: | :--- | :--- |\n");
        for e in &cb.entries {
            md.push_str(&format!(
                "| `{:?}` | {} → {} | {:.0} | {} | **{:.0}%** ({}/{}) | {:.0} | {} | {} |\n",
                e.report.strategy,
                e.report.tokens_before,
                e.report.tokens_after,
                e.report.latency_ms,
                e.report.llm_calls,
                e.retention_pct,
                e.needles_found,
                e.needles_total,
                e.qa_ttft_ms,
                if e.survived_100pct_overflow { "PASS" } else { "FAIL" },
                e.report.used_emergency_rescue
            ));
        }
    }

    if let Some(eb) = &sc.edit {
        md.push_str("\n## 5. File Edit Dialect Accuracy (`edit-bench`)\n\n");
        md.push_str("| Dialect | 1st-Try Apply Rate | Semantic Pass Rate | Avg Latency (ms) |\n| :--- | ---: | ---: | ---: |\n");
        for d in &eb.dialects {
            md.push_str(&format!(
                "| `{:?}` | {:.0}% ({}/{}) | **{:.0}%** ({}/{}) | {:.0} |\n",
                d.dialect,
                d.apply_rate_pct,
                d.first_try_applied,
                d.tasks_total,
                d.semantic_pass_pct,
                d.semantic_pass,
                d.tasks_total,
                d.avg_latency_ms
            ));
        }
    }

    md
}
