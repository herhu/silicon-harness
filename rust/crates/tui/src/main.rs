mod acp;
mod bionic_sync;
mod bridge;
mod mcp_server;
mod remote;
mod remote_auth;
mod remote_ui;
mod serve;

use anyhow::{Context, Result};
use clap::Parser;
use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, Paragraph, Wrap};
use silicon_core::agent::{AgentEvent, AgentRuntime, ApprovalDecision, ExternalToolBridge};
use silicon_core::contracts::{CompactConfig, estimate_messages_tokens};
use silicon_core::llm::LlmClient;
use silicon_core::lms_import::{
    export_lms_rescued_conversation, export_session_markdown, load_lms_conversation_file,
};
use silicon_core::memory::LineageStore;
use silicon_core::session::SessionTree;
use silicon_core::silicon::{capture_silicon_snapshot, enforce_resident_model, read_swap_stats};
use silicon_core::tools::ApprovalMode;
use silicon_core::types::{ModelProfile, NoThinkStrategy};
use silicon_mcp_gateway::{DiscoverySummary, LiveMcpGateway};
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, mpsc, oneshot};

#[derive(Parser)]
#[command(
    name = "silicon-harness",
    about = "Pure Rust KV-Native Local Agent Harness for Apple Silicon + LM Studio"
)]
struct Cli {
    #[arg(long, default_value = "http://127.0.0.1:1234/v1")]
    base_url: String,

    #[arg(long, env = "LM_API_TOKEN")]
    api_key: Option<String>,

    #[arg(long)]
    model: Option<String>,

    #[arg(long, default_value_t = false)]
    allow_swap: bool,

    #[arg(long, default_value = "/Users/hernan/.lmstudio/mcp.json")]
    mcp_json: PathBuf,

    /// Disable connecting MCP servers at startup
    #[arg(long, default_value_t = false)]
    no_mcp: bool,

    /// Path to Phase-0 conformance profile JSON
    #[arg(long, default_value = "results/model-profiles.json")]
    profile_json: PathBuf,

    /// Import and rescue a stuck LM Studio `.conversation.json` file immediately
    #[arg(long)]
    import_lms: Option<PathBuf>,

    /// Run as an Agent Client Protocol (ACP) stdio JSON-RPC server
    #[arg(long, default_value_t = false)]
    acp: bool,

    /// Run as an OpenAI-compatible HTTP gateway (e.g. `127.0.0.1:8787`)
    #[arg(long)]
    serve: Option<String>,

    /// Run one-shot JSON stdin/stdout compaction bridge (used by LM Studio UI plugin)
    #[arg(long, default_value_t = false)]
    compact_stdin: bool,

    /// Run sub-millisecond JSON stdin/stdout RPC for /plan, /learn, and tool gating
    #[arg(long, default_value_t = false)]
    harness_rpc: bool,

    /// Run persistent Tokio kqueue multi-threaded NDJSON daemon for parallel tool execution
    #[arg(long, default_value_t = false)]
    daemon: bool,

    /// Run as a standard MCP stdio JSON-RPC 2.0 server (for Bionic, Claude Code, Codex, Cursor)
    #[arg(long, default_value_t = false)]
    mcp: bool,

    /// With --mcp: expose only the 3 shared Hippocampal memory tools (recommended for Bionic to avoid duplicating built-in file/shell tools)
    #[arg(long, default_value_t = false)]
    memory_only: bool,

    /// Read-only ingest completed Bionic chat turns into shared SQLite episodic buffer and exit
    #[arg(long, default_value_t = false)]
    sync_bionic_sleep: bool,

    /// Start strict 1:1 Remote Control server (LAN or Cloudflare Tunnel)
    #[arg(long, default_value_t = false)]
    remote: bool,

    /// Remote transport: lan (Wi-Fi only) or cloudflare (ephemeral HTTPS tunnel)
    #[arg(long, default_value = "lan")]
    remote_transport: String,

    /// Remote execution mode: hybrid (Live Mirror + Direct Rust fallback) or direct
    #[arg(long, default_value = "hybrid")]
    remote_mode: String,

    /// Optional LM Studio session ID or path to pin for Remote Control
    #[arg(long)]
    remote_session: Option<String>,

    /// Keep Mac awake (`caffeinate -di`) while Remote Control server is running
    #[arg(long, default_value_t = false)]
    keep_awake: bool,

    /// Compaction knob 1: auto-compact enabled
    #[arg(long, default_value_t = true)]
    auto_compact: bool,

    /// Compaction knob 2: trigger threshold % (40..92)
    #[arg(long, default_value_t = 75)]
    trigger_percent: u8,

    /// Compaction knob 3: recent verbatim tail tokens
    #[arg(long, default_value_t = 6000)]
    keep_recent_tokens: usize,
}

struct SlashSpec {
    cmd: &'static str,
    desc: &'static str,
}

const SLASH_COMMANDS: &[SlashSpec] = &[
    SlashSpec {
        cmd: "/compact",
        desc: "Compact context now (add --deep for KV-cached Summarize-by-Append)",
    },
    SlashSpec {
        cmd: "/rescue",
        desc: "Export a clean ~5% context-ring .conversation.json to LM Studio",
    },
    SlashSpec {
        cmd: "/export",
        desc: "Export active branch to Obsidian Markdown: /export [file.md]",
    },
    SlashSpec {
        cmd: "/status",
        desc: "Show Apple Silicon RAM/swap, loaded model, and 3-knob budget",
    },
    SlashSpec {
        cmd: "/kv",
        desc: "Show per-turn KV-cache prefix hit ratio & invalidated tokens",
    },
    SlashSpec {
        cmd: "/tree",
        desc: "Visualize non-destructive JSONL Session Tree & active branch",
    },
    SlashSpec {
        cmd: "/fork",
        desc: "Branch from a historical node ID: /fork <node_id>",
    },
    SlashSpec {
        cmd: "/rewind",
        desc: "Rewind N nodes up the session tree: /rewind [N]",
    },
    SlashSpec {
        cmd: "/mcp",
        desc: "Show live BM25 MCP gateway servers, tools & collision stats",
    },
    SlashSpec {
        cmd: "/skills",
        desc: "List auto-discovered SKILL.md bundles (progressive disclosure)",
    },
    SlashSpec {
        cmd: "/mode",
        desc: "Switch approval mode: /mode <plan|default|yolo>",
    },
    SlashSpec {
        cmd: "/clear",
        desc: "Start a fresh branch from root (old branch stays in /tree)",
    },
    SlashSpec {
        cmd: "/help",
        desc: "Show slash commands and keyboard shortcuts",
    },
    SlashSpec {
        cmd: "/quit",
        desc: "Exit Silicon Harness cleanly",
    },
];

#[derive(Clone)]
struct DisplayEntry {
    tag: String,
    color: Color,
    text: String,
}

struct PendingApproval {
    tool_name: String,
    args_preview: String,
    responder: oneshot::Sender<ApprovalDecision>,
}

struct AppState {
    entries: Vec<DisplayEntry>,
    streaming_idx: Option<usize>,
    input: String,
    scroll: u16,
    busy: bool,
    status_line: String,
    last_kv_hit_pct: Option<f64>,
    last_prompt_tokens: usize,
    usable_limit: usize,
    model_id: String,
    mode: ApprovalMode,
    mcp_summary: Option<DiscoverySummary>,
    slash_selected: usize,
    pending_approval: Option<PendingApproval>,
    should_quit: bool,
}

impl AppState {
    fn push(&mut self, tag: impl Into<String>, color: Color, text: impl Into<String>) {
        self.streaming_idx = None;
        self.entries.push(DisplayEntry {
            tag: tag.into(),
            color,
            text: text.into(),
        });
        self.scroll = u16::MAX;
    }

    fn append_stream_delta(&mut self, delta: &str) {
        if let Some(idx) = self.streaming_idx
            && let Some(entry) = self.entries.get_mut(idx)
        {
            entry.text.push_str(delta);
            self.scroll = u16::MAX;
            return;
        }
        self.entries.push(DisplayEntry {
            tag: "ASSISTANT".into(),
            color: Color::Green,
            text: delta.to_string(),
        });
        self.streaming_idx = Some(self.entries.len() - 1);
        self.scroll = u16::MAX;
    }

    fn finalize_stream(&mut self, clean_text: String) {
        if let Some(idx) = self.streaming_idx.take()
            && let Some(entry) = self.entries.get_mut(idx)
        {
            entry.text = clean_text;
            self.scroll = u16::MAX;
            return;
        }
        self.push("ASSISTANT", Color::Green, clean_text);
    }

    fn matching_slash_commands(&self) -> Vec<&'static SlashSpec> {
        if !self.input.starts_with('/') || self.input.contains(' ') {
            return Vec::new();
        }
        let needle = self.input.to_lowercase();
        SLASH_COMMANDS
            .iter()
            .filter(|s| s.cmd.starts_with(&needle))
            .collect()
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();

    // Fast-path modes for LM Studio Desktop UI plugin bridge (zero TUI / zero MCP boot!)
    if cli.compact_stdin {
        return bridge::run_compact_stdin_bridge().await;
    }
    if cli.harness_rpc {
        return bridge::run_harness_rpc_bridge();
    }
    if cli.daemon {
        return bridge::run_harness_daemon().await;
    }
    if cli.mcp {
        return mcp_server::run_mcp_stdio_server(cli.memory_only).await;
    }
    if cli.sync_bionic_sleep {
        let data_dir = silicon_core::harness_state::default_data_dir();
        let summary = bionic_sync::run_sync_bionic_sleep(&data_dir, None)?;
        println!("{}", serde_json::to_string(&summary)?);
        return Ok(());
    }
    if cli.remote {
        return remote::run_remote_server(remote::RemoteServerOpts {
            transport: remote::RemoteTransport::from_str_lossy(&cli.remote_transport),
            mode: remote::RemoteMode::from_str_lossy(&cli.remote_mode),
            session_id: cli.remote_session,
            keep_awake: cli.keep_awake,
            base_url: cli.base_url,
            api_key: cli.api_key,
        })
        .await;
    }

    let cwd = std::env::current_dir()?;
    let silicon = capture_silicon_snapshot();
    let client = LlmClient::with_api_key(&cli.base_url, cli.api_key.clone())?;
    let models = client
        .list_models()
        .await
        .context("LM Studio not reachable — start it with `lms server start` and check LM_API_TOKEN")?;

    let model_id = if let Some(m) = cli.model.clone() {
        m
    } else if let Some(resident) = silicon.loaded_models.first() {
        resident.identifier.clone()
    } else if let Some(first) = models.first() {
        first.id.clone()
    } else {
        anyhow::bail!("No loaded model available in LM Studio");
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

    let profile = std::fs::read_to_string(&cli.profile_json)
        .ok()
        .and_then(|s| serde_json::from_str::<ModelProfile>(&s).ok())
        .filter(|p| p.model_id == model_id)
        .unwrap_or(ModelProfile {
            model_id: model_id.clone(),
            context_length,
            safe_no_think: NoThinkStrategy::ReasoningEffortNone,
            supports_native_tools: true,
            strips_think_tags: true,
            needs_schema_coercion: false,
            notes: Vec::new(),
        });

    let mut mcp_summary = None;
    let mcp_gateway_handle: Option<Arc<LiveMcpGateway>> =
        if !cli.no_mcp && cli.mcp_json.exists() {
            match LiveMcpGateway::from_mcp_json(&cli.mcp_json, Duration::from_secs(5)).await {
                Ok(gw) => {
                    mcp_summary = Some(gw.summary.clone());
                    Some(Arc::new(gw))
                }
                Err(_) => None,
            }
        } else {
            None
        };
    let mcp_bridge: Option<Arc<dyn ExternalToolBridge>> = mcp_gateway_handle
        .as_ref()
        .map(|g| Arc::clone(g) as Arc<dyn ExternalToolBridge>);

    let data_dir = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| cwd.clone())
        .join(".harness-compact");
    std::fs::create_dir_all(&data_dir)?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let session = SessionTree::open_or_create(data_dir.join(format!("session-{stamp}.jsonl")))?;
    let lineage = LineageStore::open_file(&data_dir.join("lineage.sqlite"))?;

    let compact_cfg =
        CompactConfig::validated(cli.auto_compact, cli.trigger_percent, cli.keep_recent_tokens);

    let mut runtime = AgentRuntime::new(
        client,
        profile.clone(),
        compact_cfg,
        cwd.clone(),
        session,
        lineage,
        mcp_bridge,
    );

    // Optional: Rescue & import a stuck LM Studio `.conversation.json` file!
    let mut import_banner: Option<String> = None;
    if let Some(lms_path) = &cli.import_lms {
        let imported = load_lms_conversation_file(lms_path)?;
        let _ = runtime.lineage.archive_messages(None, &imported.messages);
        for m in imported.messages {
            let _ = runtime.session.append(m, None);
        }
        let rep = runtime.compact_now(false, None).await?;
        import_banner = Some(format!(
            "Rescued LM Studio chat '{}' ({} orig tok, {} thinking steps stripped) -> compacted to ~{} tok in {:.0}ms! Full history archived in SQLite FTS5.",
            imported.title,
            imported
                .original_token_count
                .unwrap_or(imported.imported_estimated_tokens),
            imported.thinking_steps_stripped,
            rep.tokens_after,
            rep.latency_ms
        ));
    }

    let usable_limit = runtime.token_budget().usable_message_limit();
    let initial_tokens = estimate_messages_tokens(&runtime.build_active_prompt());
    let skills_count = runtime.skills.len();
    let runtime = Arc::new(Mutex::new(runtime));

    // Phase 2 Platform Modes: --acp or --serve
    if cli.acp {
        let res = acp::run_acp_stdio(Arc::clone(&runtime)).await;
        if let Some(gw) = mcp_gateway_handle {
            gw.shutdown().await;
        }
        return res;
    }
    if let Some(addr) = &cli.serve {
        let res = serve::run_http_gateway(addr, Arc::clone(&runtime)).await;
        if let Some(gw) = mcp_gateway_handle {
            gw.shutdown().await;
        }
        return res;
    }

    let mut app = AppState {
        entries: Vec::new(),
        streaming_idx: None,
        input: String::new(),
        scroll: 0,
        busy: false,
        status_line: "Ready — type a message or `/` for commands".into(),
        last_kv_hit_pct: None,
        last_prompt_tokens: initial_tokens,
        usable_limit,
        model_id: model_id.clone(),
        mode: ApprovalMode::Default,
        mcp_summary: mcp_summary.clone(),
        slash_selected: 0,
        pending_approval: None,
        should_quit: false,
    };

    app.push(
        "SILICON",
        Color::Cyan,
        format!(
            "Harness online on {} ({:.0} GB RAM) | model: {} | safe_no_think: {:?} | skills: {} | MCP: {}",
            silicon.chip,
            silicon.total_ram_gb,
            model_id,
            profile.safe_no_think,
            skills_count,
            mcp_summary
                .as_ref()
                .map(|s| format!(
                    "{} tools ({}/{} servers) -> 3 BM25 bridge tools (stateful pool)",
                    s.total_tools,
                    s.servers_live.len(),
                    s.servers_configured
                ))
                .unwrap_or_else(|| "disabled".into())
        ),
    );
    if let Some(banner) = import_banner {
        app.push("RESCUED", Color::Green, banner);
    }
    for adv in &silicon.advisories {
        app.push("ADVISORY", Color::Yellow, adv.clone());
    }

    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen)?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentEvent>();
    let run_res = run_tui_loop(&mut terminal, &mut app, runtime, ev_tx, &mut ev_rx).await;

    disable_raw_mode()?;
    execute!(terminal.backend_mut(), LeaveAlternateScreen)?;
    terminal.show_cursor()?;

    if let Some(gw) = mcp_gateway_handle {
        gw.shutdown().await;
    }
    run_res
}

async fn run_tui_loop(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    app: &mut AppState,
    runtime: Arc<Mutex<AgentRuntime>>,
    ev_tx: mpsc::UnboundedSender<AgentEvent>,
    ev_rx: &mut mpsc::UnboundedReceiver<AgentEvent>,
) -> Result<()> {
    while !app.should_quit {
        while let Ok(ev) = ev_rx.try_recv() {
            match ev {
                AgentEvent::Status(s) => app.status_line = s,
                AgentEvent::AssistantDelta(delta) => app.append_stream_delta(&delta),
                AgentEvent::AssistantChunk(c) => app.finalize_stream(c),
                AgentEvent::ToolStart { name, args_preview } => {
                    app.push("TOOL →", Color::Magenta, format!("{name}({args_preview})"));
                }
                AgentEvent::ToolDone {
                    name,
                    result_preview,
                    is_err,
                } => {
                    app.push(
                        if is_err { "TOOL ERR" } else { "TOOL ←" },
                        if is_err { Color::Red } else { Color::DarkGray },
                        format!("{name}: {result_preview}"),
                    );
                }
                AgentEvent::ApprovalNeeded {
                    tool_name,
                    args_preview,
                    responder,
                } => {
                    app.status_line = format!("Approval required for '{tool_name}' — [y] Allow / [a] Always / [n] Deny");
                    app.pending_approval = Some(PendingApproval {
                        tool_name,
                        args_preview,
                        responder,
                    });
                }
                AgentEvent::KvAudit(a) => {
                    app.last_kv_hit_pct = Some(a.prefix_hit_ratio * 100.0);
                    app.last_prompt_tokens = a.total_prompt_tokens;
                }
                AgentEvent::Compacted(rep) => {
                    app.push(
                        "COMPACT",
                        Color::Cyan,
                        format!(
                            "{:?}: {} -> {} tok in {:.0}ms (llm_calls={}, rescue={})",
                            rep.strategy,
                            rep.tokens_before,
                            rep.tokens_after,
                            rep.latency_ms,
                            rep.llm_calls,
                            rep.used_emergency_rescue
                        ),
                    );
                    app.last_prompt_tokens = rep.tokens_after;
                }
                AgentEvent::Warning(w) => app.push("WARN", Color::Yellow, w),
                AgentEvent::TurnDone {
                    ttft_ms,
                    total_ms,
                    prompt_tokens,
                } => {
                    app.streaming_idx = None;
                    app.last_prompt_tokens = prompt_tokens;
                    app.busy = false;
                    app.status_line = format!(
                        "Done (TTFT {:.0}ms | Total {:.0}ms | Prompt {} tok)",
                        ttft_ms, total_ms, prompt_tokens
                    );
                }
            }
        }

        terminal.draw(|f| draw_ui(f, app))?;

        if event::poll(Duration::from_millis(25))?
            && let Event::Key(key) = event::read()?
            && key.kind == KeyEventKind::Press
        {
            // Priority 1: Interactive [y/a/n] Approval Modal in DEFAULT mode
            if app.pending_approval.is_some() {
                match key.code {
                    KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => {
                        if let Some(p) = app.pending_approval.take() {
                            let _ = p.responder.send(ApprovalDecision::AllowOnce);
                        }
                    }
                    KeyCode::Char('a') | KeyCode::Char('A') => {
                        if let Some(p) = app.pending_approval.take() {
                            let _ = p.responder.send(ApprovalDecision::AllowToolSession);
                        }
                    }
                    KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                        if let Some(p) = app.pending_approval.take() {
                            let _ = p.responder.send(ApprovalDecision::Deny);
                        }
                    }
                    KeyCode::Char('c') if key.modifiers == KeyModifiers::CONTROL => {
                        if let Some(p) = app.pending_approval.take() {
                            let _ = p.responder.send(ApprovalDecision::Deny);
                        }
                        app.should_quit = true;
                    }
                    _ => {}
                }
                continue;
            }

            match (key.code, key.modifiers) {
                (KeyCode::Char('c'), KeyModifiers::CONTROL) => app.should_quit = true,
                (KeyCode::PageUp, _) => app.scroll = app.scroll.saturating_sub(8),
                (KeyCode::PageDown, _) => app.scroll = app.scroll.saturating_add(8),
                (KeyCode::Up, _) if !app.matching_slash_commands().is_empty() => {
                    app.slash_selected = app.slash_selected.saturating_sub(1);
                }
                (KeyCode::Down, _) if !app.matching_slash_commands().is_empty() => {
                    let max_idx = app.matching_slash_commands().len().saturating_sub(1);
                    app.slash_selected = (app.slash_selected + 1).min(max_idx);
                }
                (KeyCode::Tab, _) => {
                    let matches = app.matching_slash_commands();
                    if let Some(spec) = matches.get(app.slash_selected) {
                        app.input = format!("{} ", spec.cmd);
                        app.slash_selected = 0;
                    }
                }
                (KeyCode::Esc, _) => {
                    app.input.clear();
                    app.slash_selected = 0;
                }
                (KeyCode::Backspace, _) => {
                    app.input.pop();
                    app.slash_selected = 0;
                }
                (KeyCode::Enter, _) => {
                    let raw = app.input.trim().to_string();
                    if raw.is_empty() {
                        continue;
                    }
                    let submitted = if raw.starts_with('/') && !raw.contains(' ') {
                        let matches = app.matching_slash_commands();
                        if let Some(spec) = matches.get(app.slash_selected) {
                            spec.cmd.to_string()
                        } else {
                            raw
                        }
                    } else {
                        raw
                    };
                    app.input.clear();
                    app.slash_selected = 0;

                    if submitted.starts_with('/') {
                        handle_slash_command(&submitted, app, &runtime, &ev_tx).await;
                    } else if app.busy {
                        app.push("WARN", Color::Yellow, "Model is currently running a turn — wait for completion.");
                    } else {
                        app.push("YOU", Color::White, submitted.clone());
                        app.busy = true;
                        app.status_line = "Dispatching turn...".into();
                        let rt = Arc::clone(&runtime);
                        let tx = ev_tx.clone();
                        tokio::spawn(async move {
                            let mut guard = rt.lock().await;
                            if let Err(e) = guard.run_turn(&submitted, tx.clone()).await {
                                let _ = tx.send(AgentEvent::Warning(format!("Turn failed: {e}")));
                                let _ = tx.send(AgentEvent::TurnDone {
                                    ttft_ms: 0.0,
                                    total_ms: 0.0,
                                    prompt_tokens: 0,
                                });
                            }
                        });
                    }
                }
                (KeyCode::Char(ch), _) => {
                    app.input.push(ch);
                    app.slash_selected = 0;
                }
                _ => {}
            }
        }
    }
    Ok(())
}

async fn handle_slash_command(
    line: &str,
    app: &mut AppState,
    runtime: &Arc<Mutex<AgentRuntime>>,
    ev_tx: &mpsc::UnboundedSender<AgentEvent>,
) {
    let parts: Vec<&str> = line.split_whitespace().collect();
    let cmd = parts[0];
    match cmd {
        "/quit" | "/exit" => app.should_quit = true,
        "/help" => {
            let mut text = String::from("Slash Commands (Tab to autocomplete, PgUp/PgDn to scroll, Ctrl+C to quit):\n");
            for s in SLASH_COMMANDS {
                text.push_str(&format!("  {:<10} — {}\n", s.cmd, s.desc));
            }
            app.push("HELP", Color::Cyan, text);
        }
        "/compact" => {
            if app.busy {
                app.push("WARN", Color::Yellow, "Wait for active turn before compacting.");
                return;
            }
            let deep = parts.contains(&"--deep");
            app.busy = true;
            app.status_line = if deep {
                "Running KV-cached Summarize-by-Append (LineageFts)...".into()
            } else {
                "Running HybridThreeTier compaction...".into()
            };
            let rt = Arc::clone(runtime);
            let tx = ev_tx.clone();
            tokio::spawn(async move {
                let mut guard = rt.lock().await;
                match guard.compact_now(deep, Some(&tx)).await {
                    Ok(rep) => {
                        let _ = tx.send(AgentEvent::TurnDone {
                            ttft_ms: 0.0,
                            total_ms: rep.latency_ms,
                            prompt_tokens: rep.tokens_after,
                        });
                    }
                    Err(e) => {
                        let _ = tx.send(AgentEvent::Warning(format!("Compaction error: {e}")));
                        let _ = tx.send(AgentEvent::TurnDone {
                            ttft_ms: 0.0,
                            total_ms: 0.0,
                            prompt_tokens: 0,
                        });
                    }
                }
            });
        }
        "/export" => {
            let guard = runtime.lock().await;
            let default_name = format!("session-{}.md", guard.session.session_id);
            let target = parts
                .get(1)
                .map(PathBuf::from)
                .unwrap_or_else(|| guard.cwd.join(default_name));
            match export_session_markdown(&guard.session, &guard.profile.model_id, &target) {
                Ok(bytes) => app.push(
                    "EXPORT",
                    Color::Green,
                    format!("Exported Obsidian Markdown ({bytes} bytes) -> {}", target.display()),
                ),
                Err(e) => app.push("WARN", Color::Yellow, format!("Export failed: {e}")),
            }
        }
        "/rescue" => {
            let guard = runtime.lock().await;
            let msgs = guard.build_active_prompt();
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
            let ts = chrono::Local::now().timestamp_millis();
            let out_path = PathBuf::from(home)
                .join(".lmstudio/conversations")
                .join(format!("{ts}.conversation.json"));
            match export_lms_rescued_conversation("Silicon Harness", &msgs, &out_path) {
                Ok(()) => app.push(
                    "RESCUE",
                    Color::Green,
                    format!(
                        "Wrote clean LM Studio chat (~{} tok) -> {} (refresh LM Studio sidebar to open!)",
                        estimate_messages_tokens(&msgs),
                        out_path.display()
                    ),
                ),
                Err(e) => app.push("WARN", Color::Yellow, format!("Rescue export failed: {e}")),
            }
        }
        "/status" => {
            let snap = capture_silicon_snapshot();
            let guard = runtime.lock().await;
            let budget = guard.token_budget();
            let cur_tok = estimate_messages_tokens(&guard.build_active_prompt());
            let swap_str = snap
                .swap
                .map(|s| format!("{:.0} MB / {:.0} MB", s.used_mb, s.total_mb))
                .unwrap_or_else(|| "n/a".into());
            app.push(
                "STATUS",
                Color::Cyan,
                format!(
                    "Chip: {} ({:.0} GB RAM) | Swap: {}\n\
                     Model: {} | Safe No-Think: {:?} | Mode: {}\n\
                     Prompt: ~{} / {} usable tok (trigger {}%, keep_recent {} tok, auto={})\n\
                     Frozen Prefix Hash: {}... | Session Nodes: {}",
                    snap.chip,
                    snap.total_ram_gb,
                    swap_str,
                    guard.profile.model_id,
                    guard.profile.safe_no_think,
                    guard.mode.as_str(),
                    cur_tok,
                    budget.usable_message_limit(),
                    guard.compact_cfg.trigger_percent,
                    guard.compact_cfg.keep_recent_tokens,
                    guard.compact_cfg.auto_compact,
                    &guard.frozen_prefix.hash()[..12],
                    guard.session.node_count()
                ),
            );
        }
        "/kv" => {
            let guard = runtime.lock().await;
            if guard.kv_auditor.events.is_empty() {
                app.push("KV", Color::Cyan, "No turns recorded yet.");
            } else {
                let lines: Vec<String> = guard
                    .kv_auditor
                    .events
                    .iter()
                    .rev()
                    .take(10)
                    .map(|e| {
                        format!(
                            "Turn {:>2}: total={} tok | reused={} | invalidated={} | hit={:.1}%",
                            e.turn,
                            e.total_prompt_tokens,
                            e.reused_prefix_tokens,
                            e.invalidated_tokens,
                            e.prefix_hit_ratio * 100.0
                        )
                    })
                    .collect();
                app.push("KV", Color::Cyan, lines.join("\n"));
            }
        }
        "/tree" => {
            let guard = runtime.lock().await;
            app.push("TREE", Color::Cyan, guard.session.render_tree());
        }
        "/fork" => {
            let Some(target) = parts.get(1) else {
                app.push("WARN", Color::Yellow, "Usage: /fork <node_id_prefix> (run /tree to see IDs)");
                return;
            };
            let mut guard = runtime.lock().await;
            match guard.session.checkout(target) {
                Ok(id) => app.push("TREE", Color::Green, format!("Branched active leaf to node {id}.")),
                Err(e) => app.push("WARN", Color::Yellow, e.to_string()),
            }
        }
        "/rewind" => {
            let steps = parts.get(1).and_then(|s| s.parse::<usize>().ok()).unwrap_or(2);
            let mut guard = runtime.lock().await;
            match guard.session.rewind(steps) {
                Ok(Some(id)) => app.push("TREE", Color::Green, format!("Rewound {steps} steps -> active leaf {id}.")),
                Ok(None) => app.push("TREE", Color::Green, "Rewound back to empty root."),
                Err(e) => app.push("WARN", Color::Yellow, e.to_string()),
            }
        }
        "/mcp" => {
            if let Some(s) = &app.mcp_summary {
                app.push(
                    "MCP",
                    Color::Cyan,
                    format!(
                        "Bm25Bridge3 (Stateful Pool): {} tools across {}/{} live servers ({})\n\
                         Duplicate tool collisions safely namespaced: {:?}\n\
                         Offline/failed servers: {}",
                        s.total_tools,
                        s.servers_live.len(),
                        s.servers_configured,
                        s.servers_live.join(", "),
                        s.duplicate_original_names,
                        s.servers_failed.len()
                    ),
                );
            } else {
                app.push("MCP", Color::Yellow, "MCP gateway is not active.");
            }
        }
        "/skills" => {
            let guard = runtime.lock().await;
            if guard.skills.is_empty() {
                app.push("SKILLS", Color::Cyan, "No SKILL.md bundles discovered.");
            } else {
                let list: Vec<String> = guard
                    .skills
                    .list()
                    .iter()
                    .map(|s| {
                        format!(
                            "- {} [{}]: {}",
                            s.name,
                            s.source,
                            s.description.chars().take(80).collect::<String>()
                        )
                    })
                    .collect();
                app.push("SKILLS", Color::Cyan, list.join("\n"));
            }
        }
        "/mode" => {
            let target = parts.get(1).copied().unwrap_or("");
            let new_mode = match target {
                "plan" => Some(ApprovalMode::Plan),
                "default" => Some(ApprovalMode::Default),
                "yolo" => Some(ApprovalMode::Yolo),
                _ => None,
            };
            if let Some(m) = new_mode {
                let mut guard = runtime.lock().await;
                guard.mode = m;
                app.mode = m;
                app.push(
                    "MODE",
                    Color::Green,
                    format!(
                        "Switched to {} mode (12-pattern hardline floor remains active).",
                        m.as_str().to_uppercase()
                    ),
                );
            } else {
                app.push("WARN", Color::Yellow, "Usage: /mode <plan|default|yolo>");
            }
        }
        "/clear" => {
            let mut guard = runtime.lock().await;
            guard.session.active_leaf = None;
            guard.last_summary = None;
            app.last_prompt_tokens = 0;
            app.push(
                "TREE",
                Color::Green,
                "Started fresh branch from root (previous branches remain saved in /tree).",
            );
        }
        _ => {
            app.push(
                "WARN",
                Color::Yellow,
                format!("Unknown command '{cmd}'. Type /help for options."),
            );
        }
    }
}

fn draw_ui(f: &mut ratatui::Frame, app: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(5),
            Constraint::Length(3),
            Constraint::Length(1),
        ])
        .split(f.area());

    let kv_str = app
        .last_kv_hit_pct
        .map(|p| format!("KV {p:.0}%"))
        .unwrap_or_else(|| "KV --".into());
    let ctx_pct = (app.last_prompt_tokens as f64 / app.usable_limit.max(1) as f64) * 100.0;
    let swap_mb = read_swap_stats().map(|s| s.used_mb).unwrap_or(0.0);
    let mode_color = match app.mode {
        ApprovalMode::Plan => Color::Blue,
        ApprovalMode::Default => Color::Yellow,
        ApprovalMode::Yolo => Color::Red,
    };

    let hud_line = Line::from(vec![
        Span::styled(
            " SILICON HARNESS ",
            Style::default()
                .fg(Color::Black)
                .bg(Color::Cyan)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(format!(" {}  |  ", app.model_id)),
        Span::styled(
            format!("[{}]", app.mode.as_str().to_uppercase()),
            Style::default()
                .fg(mode_color)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(format!(
            "  |  {kv_str}  |  Ctx {ctx_pct:.0}% ({}/{})  |  Swap {swap_mb:.0}MB",
            app.last_prompt_tokens, app.usable_limit
        )),
    ]);
    let header = Paragraph::new(hud_line).block(Block::default().borders(Borders::ALL));
    f.render_widget(header, chunks[0]);

    let mut lines: Vec<Line> = Vec::new();
    for e in &app.entries {
        let mut first = true;
        for text_line in e.text.lines() {
            if first {
                lines.push(Line::from(vec![
                    Span::styled(
                        format!("[{}] ", e.tag),
                        Style::default()
                            .fg(e.color)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::raw(text_line.to_string()),
                ]));
                first = false;
            } else {
                lines.push(Line::from(format!("    {text_line}")));
            }
        }
        lines.push(Line::from(""));
    }
    let visible_h = chunks[1].height.saturating_sub(2) as usize;
    let max_scroll = lines.len().saturating_sub(visible_h) as u16;
    let effective_scroll = app.scroll.min(max_scroll);

    let transcript = Paragraph::new(lines)
        .block(Block::default().title(" Session ").borders(Borders::ALL))
        .wrap(Wrap { trim: false })
        .scroll((effective_scroll, 0));
    f.render_widget(transcript, chunks[1]);

    let prompt_title = if app.busy {
        " Input (running...) "
    } else {
        " Input (type `/` for commands, Enter to send) "
    };
    let input_widget = Paragraph::new(format!("> {}", app.input))
        .block(Block::default().title(prompt_title).borders(Borders::ALL));
    f.render_widget(input_widget, chunks[2]);

    let footer = Paragraph::new(format!(" {}", app.status_line))
        .style(Style::default().fg(Color::DarkGray));
    f.render_widget(footer, chunks[3]);

    // Floating Live `/` Autocomplete Popup
    let matches = app.matching_slash_commands();
    if !matches.is_empty() && app.pending_approval.is_none() {
        let popup_h = (matches.len() as u16 + 2).min(chunks[1].height.saturating_sub(1));
        let popup_y = chunks[2].y.saturating_sub(popup_h);
        let popup_area = Rect::new(chunks[2].x, popup_y, chunks[2].width.min(84), popup_h);

        let items: Vec<ListItem> = matches
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let style = if i == app.slash_selected {
                    Style::default()
                        .fg(Color::Black)
                        .bg(Color::Cyan)
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(Color::White)
                };
                ListItem::new(format!(" {:<10}  {}", s.cmd, s.desc)).style(style)
            })
            .collect();

        let list = List::new(items).block(
            Block::default()
                .title(" / Commands (↑↓ select, Tab/Enter confirm) ")
                .borders(Borders::ALL)
                .border_style(Style::default().fg(Color::Cyan)),
        );
        f.render_widget(Clear, popup_area);
        f.render_widget(list, popup_area);
    }

    // Floating Interactive [y/a/n] Approval Modal (DEFAULT mode)
    if let Some(pending) = &app.pending_approval {
        let modal_w = f.area().width.saturating_sub(10).min(78);
        let modal_h = 8;
        let x = (f.area().width.saturating_sub(modal_w)) / 2;
        let y = (f.area().height.saturating_sub(modal_h)) / 2;
        let area = Rect::new(x, y, modal_w, modal_h);

        let body = vec![
            Line::from(vec![
                Span::styled("Tool: ", Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD)),
                Span::raw(pending.tool_name.clone()),
            ]),
            Line::from(format!("Args: {}", pending.args_preview)),
            Line::from(""),
            Line::from(vec![
                Span::styled("[y/Enter] Allow Once   ", Style::default().fg(Color::Green).add_modifier(Modifier::BOLD)),
                Span::styled("[a] Always (Session)   ", Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)),
                Span::styled("[n/Esc] Deny", Style::default().fg(Color::Red).add_modifier(Modifier::BOLD)),
            ]),
        ];
        let modal = Paragraph::new(body)
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .title(" Approval Required (DEFAULT Mode) ")
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(Color::Yellow)),
            );
        f.render_widget(Clear, area);
        f.render_widget(modal, area);
    }
}
