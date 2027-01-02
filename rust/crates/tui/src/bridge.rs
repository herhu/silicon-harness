use anyhow::Result;
use chrono::Local;
use serde::{Deserialize, Serialize};
use silicon_core::audit::{append_audit_entry, verify_audit_chain};
use silicon_core::contracts::{CompactConfig, TokenBudget, estimate_messages_tokens};
use silicon_core::edit::apply_fuzzy_cascade;
use silicon_core::sandbox::detect_sandbox_status;
use silicon_core::harness_state::{
    HARNESS_PROTOCOL_VERSION, HARNESS_VERSION, PendingLearnProposal, PlanStatus, add_rule_scoped,
    approve_active_plan_scoped, clear_active_plan_scoped, clear_all_rules_scoped,
    clear_pending_proposal, compose_frozen_prefix_messages_scoped, default_data_dir,
    evaluate_plan_tool_call_guard_with_context, filter_read_only_tool_names_with_extras,
    format_tool_result_for_ui, list_learned_skills_scoped, load_active_plan_scoped,
    load_pending_proposal, load_rules_scoped, read_learned_skill_scoped,
    remove_rule_by_index_scoped, save_active_plan_scoped, save_learned_skill_scoped,
    save_pending_proposal,
};
use silicon_core::hippocampus::{
    ExtractedMemoryInput, HippocampusStore, ToolEpisodeEvent,
};
use silicon_core::jobs::{
    exec_with_auto_background, exec_with_auto_background_async, job_kill, job_list, job_status,
};
use silicon_core::kv::normalize_for_kv;
use silicon_core::llm::LlmClient;
use silicon_core::lms_import::export_lms_rescued_conversation;
use silicon_core::memory::{
    CompactionParams, CompactionReport, LineageStore, StrategyKind,
    aggressive_prune_for_manual_compact, run_compaction,
};
use silicon_core::tools::{
    execute_fs_op, grep_search_parallel, list_dir_entries, resolve_workspace_path,
    stream_read_file_lines,
};
use silicon_core::types::{Message, NoThinkStrategy};
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
pub struct PluginCompactRequest {
    pub messages: Vec<Message>,
    pub context_length: usize,
    #[serde(default = "default_true")]
    pub auto_compact: bool,
    #[serde(default = "default_trigger")]
    pub trigger_percent: u8,
    #[serde(default = "default_keep")]
    pub keep_recent_tokens: usize,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub force_deep: bool,
    #[serde(default)]
    pub rescue_title: Option<String>,
    #[serde(default)]
    pub rescue_to_dir: Option<PathBuf>,
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub previous_summary: Option<String>,
    /// Optional summary already generated natively via LM Studio SDK (avoids HTTP auth inside plugins).
    #[serde(default)]
    pub prebuilt_summary: Option<String>,
    /// When true, injects learned rules + active scoped `/plan` into Frozen Prefix before compacting.
    #[serde(default)]
    pub apply_harness_prefix: bool,
    #[serde(default)]
    pub scope_id: Option<String>,
}

fn default_true() -> bool {
    true
}
fn default_trigger() -> u8 {
    75
}
fn default_keep() -> usize {
    6_000
}
fn default_base_url() -> String {
    "http://127.0.0.1:1234/v1".to_string()
}

#[derive(Debug, Serialize)]
pub struct PluginCompactResponse {
    pub compacted: bool,
    pub messages: Vec<Message>,
    pub tokens_before: usize,
    pub tokens_after: usize,
    pub report: Option<CompactionReport>,
    pub rescued_conversation_path: Option<String>,
}

/// Shared async HybridThreeTier compaction kernel used by BOTH `--compact-stdin`
/// and the warm persistent Tokio daemon (`op: "compact"`, ~0.15 ms round-trip).
pub async fn execute_compact_request(req: PluginCompactRequest) -> Result<PluginCompactResponse> {
    let raw_msgs = if req.apply_harness_prefix {
        compose_frozen_prefix_messages_scoped(
            &default_data_dir(),
            req.scope_id.as_deref(),
            &req.messages,
        )
    } else {
        req.messages.clone()
    };
    let normalized = normalize_for_kv(&raw_msgs);
    let tokens_before = estimate_messages_tokens(&normalized);
    let cfg = CompactConfig::validated(req.auto_compact, req.trigger_percent, req.keep_recent_tokens);
    let budget = TokenBudget::auto_from_context(req.context_length.max(4_096), 0, cfg)
        .unwrap_or_else(|_| TokenBudget::new(req.context_length.max(4_096), 512, 0, 75).unwrap());

    let needs_compaction = req.force
        || req.force_deep
        || req.rescue_to_dir.is_some()
        || (cfg.auto_compact && tokens_before >= budget.trigger_tokens())
        || tokens_before > budget.usable_message_limit();

    if !needs_compaction {
        return Ok(PluginCompactResponse {
            compacted: false,
            messages: normalized,
            tokens_before,
            tokens_after: tokens_before,
            report: None,
            rescued_conversation_path: None,
        });
    }

    let data_dir = default_data_dir();
    let _ = std::fs::create_dir_all(&data_dir);
    let lineage = LineageStore::open_file(&data_dir.join("lineage.sqlite")).ok();

    let client = LlmClient::with_api_key(&req.base_url, req.api_key)?;
    let (final_msgs, report) = if let Some(summary_text) = &req.prebuilt_summary {
        let t0 = std::time::Instant::now();
        if let Some(store) = &lineage {
            let _ = store.archive_messages(None, &normalized);
            let _ = store.record_epoch(1, summary_text);
        }
        let (sys, middle, tail) =
            silicon_core::memory::partition_history(&normalized, cfg.keep_recent_tokens);
        let summarized_count = middle.len();
        let mut out = Vec::new();
        if let Some(s) = sys {
            out.push(s);
        }
        out.push(Message::assistant(format!(
            "<compacted-state mode=\"deep\">\n{summary_text}\n</compacted-state>"
        )));
        out.extend(tail);
        let (sealed, used_emergency_rescue) =
            match silicon_core::contracts::BoundedPrompt::try_seal(out.clone(), budget) {
                Ok(b) => (b, false),
                Err(_) => (
                    silicon_core::contracts::BoundedPrompt::emergency_seal(out, budget),
                    true,
                ),
            };
        let tokens_after = sealed.estimated_tokens();
        let dropped_messages = normalized.len().saturating_sub(sealed.messages().len());
        let rep = CompactionReport {
            strategy: StrategyKind::LineageFts,
            tokens_before,
            tokens_after,
            latency_ms: t0.elapsed().as_secs_f64() * 1000.0,
            llm_calls: 1,
            used_emergency_rescue,
            pruned_messages: 0,
            summarized_messages: summarized_count,
            dropped_messages,
            summary_preview: summary_text.chars().take(400).collect(),
        };
        (sealed.into_messages(), rep)
    } else if req.force && !req.force_deep {
        let t0 = std::time::Instant::now();
        if let Some(store) = &lineage {
            let _ = store.archive_messages(None, &normalized);
        }
        let pruned = aggressive_prune_for_manual_compact(&normalized, cfg.keep_recent_tokens);
        let pruned_count = normalized
            .iter()
            .zip(pruned.iter())
            .filter(|(a, b)| a.content.len() > b.content.len())
            .count();
        let (sealed, used_emergency_rescue) =
            match silicon_core::contracts::BoundedPrompt::try_seal(pruned.clone(), budget) {
                Ok(b) => (b, false),
                Err(_) => (
                    silicon_core::contracts::BoundedPrompt::emergency_seal(pruned, budget),
                    true,
                ),
            };
        let tokens_after = sealed.estimated_tokens();
        let dropped_messages = normalized.len().saturating_sub(sealed.messages().len());
        let rep = CompactionReport {
            strategy: StrategyKind::HybridThreeTier,
            tokens_before,
            tokens_after,
            latency_ms: t0.elapsed().as_secs_f64() * 1000.0,
            llm_calls: 0,
            used_emergency_rescue,
            pruned_messages: pruned_count,
            summarized_messages: 0,
            dropped_messages,
            summary_preview: "[Manual HybridThreeTier prune — 0 LLM calls]".to_string(),
        };
        (sealed.into_messages(), rep)
    } else {
        let strategy = if req.force_deep {
            StrategyKind::LineageFts
        } else {
            StrategyKind::HybridThreeTier
        };
        let (sealed, rep) = run_compaction(
            &normalized,
            CompactionParams {
                strategy,
                budget,
                cfg,
                client: &client,
                model: &req.model,
                no_think: NoThinkStrategy::ReasoningEffortNone,
                lineage: lineage.as_ref(),
                previous_summary: req.previous_summary.as_deref(),
            },
        )
        .await;
        (sealed.into_messages(), rep)
    };
    let tokens_after = estimate_messages_tokens(&final_msgs);

    let mut rescued_conversation_path = None;
    if let Some(dir) = &req.rescue_to_dir {
        let ts = Local::now().timestamp_millis();
        let out_file = dir.join(format!("{ts}.conversation.json"));
        let title = req
            .rescue_title
            .as_deref()
            .unwrap_or("Silicon Harness Chat");
        if export_lms_rescued_conversation(title, &final_msgs, &out_file).is_ok() {
            rescued_conversation_path = Some(out_file.display().to_string());
        }
    }

    Ok(PluginCompactResponse {
        compacted: true,
        messages: final_msgs,
        tokens_before,
        tokens_after,
        report: Some(report),
        rescued_conversation_path,
    })
}

/// CLI stdin/stdout bridge for one-shot compaction (`silicon-harness --compact-stdin`).
pub async fn run_compact_stdin_bridge() -> Result<()> {
    let mut raw = String::new();
    std::io::stdin().read_to_string(&mut raw)?;
    let req: PluginCompactRequest = serde_json::from_str(&raw)?;
    let resp = execute_compact_request(req).await?;
    println!("{}", serde_json::to_string(&resp)?);
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum HarnessRpcRequest {
    Ping,
    Compact(Box<PluginCompactRequest>),
    Cancel {
        target_id: String,
    },
    SandboxStatus,
    AuditAppend {
        scope_id: String,
        event: String,
        tool: String,
        capability: String,
        verdict: String,
        reason: String,
        #[serde(default)]
        redactions: usize,
    },
    AuditVerify {
        scope_id: String,
    },
    PlanLoad {
        #[serde(default)]
        scope_id: Option<String>,
    },
    PlanSave {
        goal: String,
        markdown: String,
        status: PlanStatus,
        #[serde(default)]
        scope_id: Option<String>,
    },
    PlanApprove {
        #[serde(default)]
        scope_id: Option<String>,
    },
    PlanClear {
        #[serde(default)]
        scope_id: Option<String>,
    },
    GateTools {
        tool_names: Vec<String>,
        #[serde(default)]
        extra_allowed: Vec<String>,
    },
    GuardToolCall {
        tool_name: String,
        #[serde(default)]
        args: serde_json::Value,
        #[serde(default)]
        workspace_root: Option<String>,
        #[serde(default)]
        extra_allowed: Vec<String>,
    },
    LearnList {
        #[serde(default)]
        scope_id: Option<String>,
    },
    LearnAddRule {
        rule: String,
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        global: bool,
    },
    LearnRemoveRule {
        index: usize,
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        global: bool,
    },
    LearnClearRules {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        global: bool,
    },
    LearnSaveProposal {
        proposal: PendingLearnProposal,
        #[serde(default)]
        scope_id: Option<String>,
    },
    LearnCommitProposal {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        global: bool,
    },
    SkillRead {
        name: String,
        #[serde(default)]
        scope_id: Option<String>,
    },
    FormatToolResult {
        raw: String,
    },
    ToolExec {
        command: String,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        wait_ms: Option<u64>,
        #[serde(default)]
        env: Option<serde_json::Map<String, serde_json::Value>>,
        #[serde(default)]
        login_shell: bool,
    },
    ToolJob {
        action: String, // "status" | "list" | "kill"
        #[serde(default)]
        job_id: Option<String>,
        #[serde(default)]
        tail_chars: Option<usize>,
    },
    ToolRead {
        path: String,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        offset: Option<usize>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        list_dir: bool,
        #[serde(default)]
        show_hidden: bool,
    },
    ToolGrep {
        pattern: String,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        max_results: Option<usize>,
    },
    ToolEdit {
        path: String,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        old_string: Option<String>,
        #[serde(default)]
        new_string: Option<String>,
        #[serde(default)]
        write_content: Option<String>,
    },
    ToolFs {
        action: String, // "mkdir" | "move" | "copy" | "delete"
        source: String,
        #[serde(default)]
        destination: Option<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        overwrite: bool,
        #[serde(default = "default_true")]
        recursive: bool,
    },
    ToolWebSearch {
        query: String,
        #[serde(default)]
        max_results: Option<usize>,
        #[serde(default)]
        domains: Option<Vec<String>>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        api_key: Option<String>,
        #[serde(default)]
        searxng_url: Option<String>,
    },
    ToolWebFetch {
        url: String,
        #[serde(default)]
        focus: Option<String>,
        #[serde(default)]
        max_chars: Option<usize>,
    },
    MemoryRecordEpisode {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
        user_text: String,
        assistant_text: String,
        #[serde(default)]
        tool_events: Vec<ToolEpisodeEvent>,
    },
    MemoryPending {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        max_chars: Option<usize>,
    },
    MemoryCommitSleep {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
        #[serde(default)]
        episode_ids: Vec<i64>,
        #[serde(default)]
        items: Vec<ExtractedMemoryInput>,
    },
    MemoryRecall {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
        #[serde(default)]
        query: String,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        max_chars: Option<usize>,
    },
    MemoryList {
        #[serde(default)]
        scope_id: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
    MemoryForget {
        memory_id: i64,
    },
    MemoryClear {
        #[serde(default)]
        scope_id: Option<String>,
    },
}

/// Executes one `HarnessRpcRequest` cleanly (shared by `--harness-rpc`, `--daemon`, and `--mcp`).
pub(crate) fn execute_sync_rpc(data_dir: &Path, req: HarnessRpcRequest) -> Result<serde_json::Value> {
    let val = match req {
        HarnessRpcRequest::Ping => serde_json::json!({
            "version": HARNESS_VERSION,
            "protocol": HARNESS_PROTOCOL_VERSION,
            "dataDir": data_dir.display().to_string(),
        }),
        HarnessRpcRequest::Compact(_) => {
            anyhow::bail!("op='compact' is handled asynchronously by --daemon")
        }
        HarnessRpcRequest::Cancel { target_id } => serde_json::json!({
            "cancelled": false,
            "targetId": target_id,
        }),
        HarnessRpcRequest::SandboxStatus => serde_json::to_value(detect_sandbox_status())?,
        HarnessRpcRequest::AuditAppend {
            scope_id,
            event,
            tool,
            capability,
            verdict,
            reason,
            redactions,
        } => {
            let entry = append_audit_entry(
                data_dir,
                &scope_id,
                &event,
                &tool,
                &capability,
                &verdict,
                &reason,
                redactions,
            )?;
            serde_json::to_value(entry)?
        }
        HarnessRpcRequest::AuditVerify { scope_id } => {
            serde_json::to_value(verify_audit_chain(data_dir, &scope_id))?
        }
        HarnessRpcRequest::PlanLoad { scope_id } => serde_json::json!({
            "plan": load_active_plan_scoped(data_dir, scope_id.as_deref()),
        }),
        HarnessRpcRequest::PlanSave {
            goal,
            markdown,
            status,
            scope_id,
        } => {
            let rec = save_active_plan_scoped(data_dir, scope_id.as_deref(), &goal, &markdown, status)?;
            serde_json::json!({ "plan": rec })
        }
        HarnessRpcRequest::PlanApprove { scope_id } => serde_json::json!({
            "plan": approve_active_plan_scoped(data_dir, scope_id.as_deref()),
        }),
        HarnessRpcRequest::PlanClear { scope_id } => serde_json::json!({
            "cleared": clear_active_plan_scoped(data_dir, scope_id.as_deref()),
        }),
        HarnessRpcRequest::GateTools {
            tool_names,
            extra_allowed,
        } => {
            let (allowed, blocked) =
                filter_read_only_tool_names_with_extras(&tool_names, &extra_allowed);
            serde_json::json!({ "allowed": allowed, "blocked": blocked })
        }
        HarnessRpcRequest::GuardToolCall {
            tool_name,
            args,
            workspace_root,
            extra_allowed,
        } => {
            let ws_path = workspace_root.as_deref().map(Path::new);
            serde_json::to_value(evaluate_plan_tool_call_guard_with_context(
                &tool_name,
                &args,
                ws_path,
                &extra_allowed,
            ))?
        }
        HarnessRpcRequest::LearnList { scope_id } => {
            let global_rules = load_rules_scoped(data_dir, None, true);
            let scoped_rules = if scope_id.as_deref().is_some_and(|s| s != "default") {
                load_rules_scoped(data_dir, scope_id.as_deref(), false)
            } else {
                Vec::new()
            };
            let skills = list_learned_skills_scoped(data_dir, scope_id.as_deref());
            let pending = load_pending_proposal(data_dir, scope_id.as_deref());
            serde_json::json!({
                "globalRules": global_rules,
                "scopedRules": scoped_rules,
                "rules": global_rules,
                "skills": skills,
                "pending": pending,
                "rulesFile": data_dir.join("memory").join("rules.md").display().to_string(),
                "skillsDir": data_dir.join("memory").join("skills").display().to_string(),
            })
        }
        HarnessRpcRequest::LearnAddRule {
            rule,
            scope_id,
            global,
        } => {
            let (added, total, file_path) =
                add_rule_scoped(data_dir, scope_id.as_deref(), global, &rule)?;
            serde_json::json!({
                "added": added,
                "total": total,
                "filePath": file_path.display().to_string(),
            })
        }
        HarnessRpcRequest::LearnRemoveRule {
            index,
            scope_id,
            global,
        } => {
            let (removed, remaining) =
                remove_rule_by_index_scoped(data_dir, scope_id.as_deref(), global, index);
            serde_json::json!({ "removed": removed, "remaining": remaining })
        }
        HarnessRpcRequest::LearnClearRules { scope_id, global } => {
            let cleared = clear_all_rules_scoped(data_dir, scope_id.as_deref(), global);
            clear_pending_proposal(data_dir, scope_id.as_deref());
            serde_json::json!({ "cleared": cleared })
        }
        HarnessRpcRequest::LearnSaveProposal { proposal, scope_id } => {
            save_pending_proposal(data_dir, scope_id.as_deref(), &proposal)?;
            serde_json::json!({ "saved": true })
        }
        HarnessRpcRequest::LearnCommitProposal { scope_id, global } => {
            let Some(pending) = load_pending_proposal(data_dir, scope_id.as_deref()) else {
                return Ok(serde_json::json!({
                    "committed": false,
                    "addedRules": 0,
                    "savedSkills": [],
                }));
            };
            let mut added_rules = 0usize;
            let mut target_file = data_dir.join("memory").join("rules.md");
            for r in &pending.rules {
                let (added, _tot, fp) = add_rule_scoped(data_dir, scope_id.as_deref(), global, r)?;
                target_file = fp;
                if added {
                    added_rules += 1;
                }
            }
            let mut saved_skills = Vec::new();
            for s in &pending.skills {
                let (p, bak) = save_learned_skill_scoped(
                    data_dir,
                    scope_id.as_deref(),
                    global,
                    &s.name,
                    &s.description,
                    &s.body,
                )?;
                saved_skills.push(serde_json::json!({
                    "path": p.display().to_string(),
                    "backupPath": bak.map(|b| b.display().to_string()),
                }));
            }
            clear_pending_proposal(data_dir, scope_id.as_deref());
            serde_json::json!({
                "committed": true,
                "addedRules": added_rules,
                "totalRules": load_rules_scoped(data_dir, scope_id.as_deref(), global).len(),
                "savedSkills": saved_skills,
                "rulesFile": target_file.display().to_string(),
            })
        }
        HarnessRpcRequest::SkillRead { name, scope_id } => {
            let body = read_learned_skill_scoped(data_dir, scope_id.as_deref(), &name)?;
            serde_json::json!({ "name": name, "body": body })
        }
        HarnessRpcRequest::FormatToolResult { raw } => serde_json::json!({
            "formatted": format_tool_result_for_ui(&raw),
        }),
        HarnessRpcRequest::ToolExec {
            command,
            cwd,
            wait_ms,
            env,
            ..
        } => {
            let base_cwd = cwd
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            let outcome = exec_with_auto_background(
                data_dir,
                &command,
                &base_cwd,
                wait_ms,
                env.as_ref(),
            )?;
            serde_json::to_value(outcome)?
        }
        HarnessRpcRequest::ToolJob {
            action,
            job_id,
            tail_chars,
        } => match action.as_str() {
            "list" => serde_json::json!({ "jobs": job_list(data_dir) }),
            "status" | "tail" => {
                let id = job_id.as_deref().unwrap_or("");
                serde_json::to_value(job_status(data_dir, id, tail_chars.unwrap_or(6_000))?)?
            }
            "kill" => {
                let id = job_id.as_deref().unwrap_or("");
                job_kill(data_dir, id)?
            }
            other => anyhow::bail!("Unknown sh_job action '{other}'"),
        },
        HarnessRpcRequest::ToolRead {
            path,
            cwd,
            offset,
            limit,
            list_dir,
            show_hidden,
        } => {
            let base_cwd = cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
            let target = resolve_workspace_path(base_cwd, &path);
            if list_dir || target.is_dir() {
                let entries = list_dir_entries(&target, show_hidden)?;
                serde_json::json!({ "path": target.display().to_string(), "entries": entries })
            } else {
                let text = stream_read_file_lines(
                    &target,
                    offset.unwrap_or(0),
                    limit.unwrap_or(200),
                )?;
                serde_json::json!({ "path": target.display().to_string(), "content": text })
            }
        }
        HarnessRpcRequest::ToolGrep {
            pattern,
            path,
            cwd,
            max_results,
        } => {
            let base_cwd = cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
            let root = resolve_workspace_path(base_cwd, path.as_deref().unwrap_or("."));
            let hits = grep_search_parallel(&root, &pattern, max_results.unwrap_or(50))?;
            serde_json::json!({ "root": root.display().to_string(), "matches": hits })
        }
        HarnessRpcRequest::ToolEdit {
            path,
            cwd,
            old_string,
            new_string,
            write_content,
        } => {
            let base_cwd = cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
            let target = resolve_workspace_path(base_cwd, &path);
            if let Some(content) = write_content {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&target, &content)?;
                serde_json::json!({
                    "ok": true,
                    "mode": "write",
                    "path": target.display().to_string(),
                    "bytesWritten": content.len(),
                })
            } else {
                let old = old_string.as_deref().unwrap_or("");
                let new = new_string.as_deref().unwrap_or("");
                let current = std::fs::read_to_string(&target)?;
                let res = apply_fuzzy_cascade(&current, old, new)?;
                std::fs::write(&target, &res.updated_content)?;
                serde_json::json!({
                    "ok": true,
                    "mode": "fuzzy_cascade",
                    "matchedStage": res.matched_stage,
                    "path": target.display().to_string(),
                })
            }
        }
        HarnessRpcRequest::ToolFs {
            action,
            source,
            destination,
            cwd,
            overwrite,
            recursive,
        } => {
            let base_cwd = cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
            let src = resolve_workspace_path(base_cwd, &source);
            let dst = destination
                .as_deref()
                .map(|d| resolve_workspace_path(base_cwd, d));
            execute_fs_op(&action, &src, dst.as_deref(), overwrite, recursive)?
        }
        HarnessRpcRequest::MemoryRecordEpisode {
            scope_id,
            workspace_root,
            user_text,
            assistant_text,
            tool_events,
        } => {
            let store = HippocampusStore::open_default(data_dir)?;
            let res = store.record_episode(
                scope_id.as_deref(),
                workspace_root.as_deref(),
                &user_text,
                &assistant_text,
                &tool_events,
            )?;
            serde_json::to_value(res)?
        }
        HarnessRpcRequest::MemoryPending {
            scope_id,
            limit,
            max_chars,
        } => {
            let store = HippocampusStore::open_default(data_dir)?;
            let res = store.list_pending_episodes(
                scope_id.as_deref(),
                limit.unwrap_or(12),
                max_chars.unwrap_or(10_000),
            )?;
            serde_json::to_value(res)?
        }
        HarnessRpcRequest::MemoryCommitSleep {
            scope_id,
            workspace_root,
            episode_ids,
            items,
        } => {
            let mut store = HippocampusStore::open_default(data_dir)?;
            let res = store.commit_sleep(
                scope_id.as_deref(),
                workspace_root.as_deref(),
                &episode_ids,
                &items,
            )?;
            serde_json::to_value(res)?
        }
        HarnessRpcRequest::MemoryRecall {
            scope_id,
            workspace_root,
            query,
            limit,
            max_chars,
        } => {
            let mut store = HippocampusStore::open_default(data_dir)?;
            let res = store.recall_memories(
                scope_id.as_deref(),
                workspace_root.as_deref(),
                &query,
                limit.unwrap_or(8),
                max_chars.unwrap_or(1_600),
            )?;
            serde_json::to_value(res)?
        }
        HarnessRpcRequest::MemoryList {
            scope_id,
            workspace_root,
            limit,
        } => {
            let store = HippocampusStore::open_default(data_dir)?;
            let res = store.list_memories(
                scope_id.as_deref(),
                workspace_root.as_deref(),
                limit.unwrap_or(30),
            )?;
            serde_json::to_value(res)?
        }
        HarnessRpcRequest::MemoryForget { memory_id } => {
            let store = HippocampusStore::open_default(data_dir)?;
            let removed = store.forget_memory(memory_id)?;
            serde_json::json!({ "removed": removed, "memoryId": memory_id })
        }
        HarnessRpcRequest::ToolWebSearch { .. } | HarnessRpcRequest::ToolWebFetch { .. } => {
            anyhow::bail!("tool_web_search/tool_web_fetch require async --daemon mode")
        }
        HarnessRpcRequest::MemoryClear { scope_id } => {
            let store = HippocampusStore::open_default(data_dir)?;
            let (memories_cleared, episodes_cleared) = store.clear_scope(scope_id.as_deref())?;
            serde_json::json!({
                "memoriesCleared": memories_cleared,
                "episodesCleared": episodes_cleared,
            })
        }
    };
    Ok(val)
}

/// Sub-millisecond Rust JSON-RPC bridge for `/plan`, `/learn`, tool gating, and UI formatting.
/// Keeps a single Rattle-contract source of truth in `~/.harness-compact/` shared by TUI & LM Studio UI.
pub fn run_harness_rpc_bridge() -> Result<()> {
    let mut raw = String::new();
    std::io::stdin().read_to_string(&mut raw)?;
    let req: HarnessRpcRequest = serde_json::from_str(&raw)?;
    let val = execute_sync_rpc(&default_data_dir(), req)?;
    println!("{}", serde_json::to_string(&val)?);
    Ok(())
}

#[derive(Debug, Deserialize)]
struct DaemonEnvelope {
    id: String,
    #[serde(flatten)]
    req: HarnessRpcRequest,
}

#[derive(Debug, Serialize)]
struct DaemonResponse {
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Persistent Tokio `kqueue` multi-threaded NDJSON daemon (`silicon-harness --daemon`).
/// - Eliminates per-call OS process spawns (~0.2ms warm round-trip)
/// - Dispatches every incoming request concurrently via `tokio::spawn`
/// - Runs `sh_exec` natively on `tokio::process::Command` (`EVFILT_PROC` zero-poll exit detection)
/// - Serializes stdout responses through a single bounded `mpsc` writer task (never interleaves)
pub async fn run_harness_daemon() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let (tx, mut rx) = tokio::sync::mpsc::channel::<DaemonResponse>(256);
    let writer_handle = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(resp) = rx.recv().await {
            if let Ok(line) = serde_json::to_string(&resp) {
                let _ = stdout.write_all(line.as_bytes()).await;
                let _ = stdout.write_all(b"\n").await;
                let _ = stdout.flush().await;
            }
        }
    });

    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();
    let data_dir = default_data_dir();
    let active_tasks: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, tokio::task::AbortHandle>>> =
        std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let env: DaemonEnvelope = match serde_json::from_str(trimmed) {
            Ok(e) => e,
            Err(e) => {
                let _ = tx
                    .send(DaemonResponse {
                        id: "unknown".to_string(),
                        ok: false,
                        result: None,
                        error: Some(format!("Invalid daemon JSON: {e}")),
                    })
                    .await;
                continue;
            }
        };

        if let HarnessRpcRequest::Cancel { target_id } = env.req {
            let cancelled = active_tasks
                .lock()
                .ok()
                .and_then(|mut map| map.remove(&target_id))
                .map(|handle| {
                    handle.abort();
                    true
                })
                .unwrap_or(false);
            let _ = tx
                .send(DaemonResponse {
                    id: env.id,
                    ok: true,
                    result: Some(serde_json::json!({
                        "cancelled": cancelled,
                        "targetId": target_id,
                    })),
                    error: None,
                })
                .await;
            continue;
        }

        let tx_clone = tx.clone();
        let dd = data_dir.clone();
        let tasks_ref = std::sync::Arc::clone(&active_tasks);
        let task_id = env.id.clone();
        let join_handle = tokio::spawn(async move {
            let id = env.id;
            let outcome: Result<serde_json::Value> = match env.req {
                HarnessRpcRequest::Compact(req) => match execute_compact_request(*req).await {
                    Ok(resp) => serde_json::to_value(resp).map_err(Into::into),
                    Err(e) => Err(e),
                },
                HarnessRpcRequest::ToolExec {
                    command,
                    cwd,
                    wait_ms,
                    env: extra_env,
                    login_shell,
                } => {
                    let base_cwd = cwd.as_deref().map(PathBuf::from).unwrap_or_else(|| {
                        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
                    });
                    match exec_with_auto_background_async(
                        &dd,
                        &command,
                        &base_cwd,
                        wait_ms,
                        extra_env.as_ref(),
                        login_shell,
                    )
                    .await
                    {
                        Ok(o) => serde_json::to_value(o).map_err(Into::into),
                        Err(e) => Err(e),
                    }
                }
                HarnessRpcRequest::ToolWebSearch {
                    query,
                    max_results,
                    domains,
                    provider,
                    api_key,
                    searxng_url,
                } => {
                    let resp = silicon_core::web::web_search(
                        &dd,
                        silicon_core::web::WebSearchRequest {
                            query,
                            max_results,
                            domains,
                            provider,
                            api_key,
                            searxng_url,
                        },
                    )
                    .await;
                    serde_json::to_value(resp).map_err(Into::into)
                }
                HarnessRpcRequest::ToolWebFetch {
                    url,
                    focus,
                    max_chars,
                } => {
                    let resp = silicon_core::web::web_fetch(
                        &dd,
                        silicon_core::web::WebFetchRequest {
                            url,
                            focus,
                            max_chars,
                        },
                    )
                    .await;
                    serde_json::to_value(resp).map_err(Into::into)
                }
                sync_req => {
                    match tokio::task::spawn_blocking(move || execute_sync_rpc(&dd, sync_req)).await
                    {
                        Ok(r) => r,
                        Err(e) => Err(anyhow::anyhow!("blocking worker panicked: {e}")),
                    }
                }
            };

            if let Ok(mut map) = tasks_ref.lock() {
                map.remove(&id);
            }

            let resp = match outcome {
                Ok(result) => DaemonResponse {
                    id,
                    ok: true,
                    result: Some(result),
                    error: None,
                },
                Err(e) => DaemonResponse {
                    id,
                    ok: false,
                    result: None,
                    error: Some(e.to_string()),
                },
            };
            let _ = tx_clone.send(resp).await;
        });

        if let Ok(mut map) = active_tasks.lock() {
            map.insert(task_id, join_handle.abort_handle());
        }
    }

    drop(tx);
    let _ = writer_handle.await;
    Ok(())
}
