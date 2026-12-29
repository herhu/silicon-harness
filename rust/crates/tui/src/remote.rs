use crate::remote_auth::{
    COOKIE_NAME, DEFAULT_PAIR_TTL_SECS, PairError, RemoteAuthState, parse_device_label,
};
use crate::remote_ui::REMOTE_MOBILE_HTML;
use anyhow::{Context, Result};
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::Utc;
use futures_util::stream;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use silicon_core::agent::{AgentEvent, AgentRuntime};
use silicon_core::contracts::CompactConfig;
use silicon_core::harness_state::{default_data_dir, write_file_atomic};
use silicon_core::llm::LlmClient;
use silicon_core::lms_import::{
    RemoteMessage, load_lms_conversation_for_remote, write_lms_companion_conversation,
};
use silicon_core::memory::LineageStore;
use silicon_core::session::SessionTree;
use silicon_core::tools::ApprovalMode;
use silicon_core::types::{Message, ModelProfile, NoThinkStrategy};
use std::collections::VecDeque;
use std::convert::Infallible;
use std::io::{Read, Seek, SeekFrom};
use std::net::{SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, Notify, broadcast, mpsc};
use tokio::task::JoinHandle;

const MIRROR_ACK_TIMEOUT_MS: u64 = 8_000;
const MAX_RECENT_MSG_IDS: usize = 64;
const MAX_QUEUED_MESSAGES: usize = 20;
const BUSY_DISPATCH_GRACE_MS: i64 = 2_500;
const HUD_BUSY_FRESH_MS: i64 = 120_000;
const QUEUE_IDLE_SETTLE_MS: i64 = 750;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteTransport {
    Lan,
    Cloudflare,
    Ngrok,
}

impl RemoteTransport {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Lan => "lan",
            Self::Cloudflare => "cloudflare",
            Self::Ngrok => "ngrok",
        }
    }
    pub fn from_str_lossy(s: &str) -> Self {
        if s.eq_ignore_ascii_case("ngrok") {
            Self::Ngrok
        } else if s.eq_ignore_ascii_case("cloudflare") || s.eq_ignore_ascii_case("wan") {
            Self::Cloudflare
        } else {
            Self::Lan
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteMode {
    Hybrid,
    Direct,
}

impl RemoteMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Hybrid => "hybrid",
            Self::Direct => "direct",
        }
    }
    pub fn from_str_lossy(s: &str) -> Self {
        if s.eq_ignore_ascii_case("direct") {
            Self::Direct
        } else {
            Self::Hybrid
        }
    }
}

#[derive(Debug, Clone)]
pub struct RemoteServerOpts {
    pub transport: RemoteTransport,
    pub mode: RemoteMode,
    pub session_id: Option<String>,
    pub keep_awake: bool,
    pub base_url: String,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct RemoteHostStatus {
    #[serde(default)]
    screen_locked: bool,
    #[serde(default)]
    lms_running: bool,
    #[serde(default)]
    active_chat_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LedgerEntry {
    role: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<String>,
    ts_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ActiveToolStatus {
    name: String,
    done: bool,
    is_err: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    elapsed_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    output: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ActiveTurnBuffer {
    active: bool,
    mode: String,
    thinking: String,
    text: String,
    tools: Vec<ActiveToolStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct QueuedMessage {
    id: String,
    text: String,
    #[serde(rename = "createdAtMs")]
    created_at_ms: i64,
}

#[derive(Clone)]
struct RemoteAppState {
    data_dir: PathBuf,
    transport: RemoteTransport,
    mode: RemoteMode,
    keep_awake: bool,
    port: u16,
    base_url: String,
    lms_base_url: String,
    lms_api_key: Option<String>,
    session_override: Option<String>,
    auth: Arc<Mutex<RemoteAuthState>>,
    tx: broadcast::Sender<String>,
    recent_msg_ids: Arc<Mutex<VecDeque<String>>>,
    last_turn_start_ms: Arc<Mutex<i64>>,
    active_turn: Arc<Mutex<ActiveTurnBuffer>>,
    active_direct_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    queued_messages: Arc<Mutex<VecDeque<QueuedMessage>>>,
    queue_paused: Arc<Mutex<bool>>,
    pending_send_now_id: Arc<Mutex<Option<String>>>,
    last_dispatch_ms: Arc<Mutex<i64>>,
    shutdown_notify: Arc<Notify>,
    disable_dispatch_for_test: bool,
}

#[derive(Debug, Deserialize)]
struct PairRequest {
    token: String,
}

#[derive(Debug, Deserialize)]
struct SendRequest {
    text: String,
    #[serde(default)]
    client_msg_id: Option<String>,
}

fn state_file(data_dir: &Path) -> PathBuf {
    data_dir.join("remote-state.json")
}
fn host_file(data_dir: &Path) -> PathBuf {
    data_dir.join("remote-host.json")
}
fn inbox_file(data_dir: &Path) -> PathBuf {
    data_dir.join("remote-inbox.json")
}
fn cancel_file(data_dir: &Path) -> PathBuf {
    data_dir.join("remote-cancel.json")
}
fn events_file(data_dir: &Path) -> PathBuf {
    data_dir.join("remote-events.jsonl")
}
fn ledger_path(data_dir: &Path, session_id: &str) -> PathBuf {
    data_dir
        .join("remote-sessions")
        .join(format!("{session_id}.jsonl"))
}

fn read_bound_project_root(data_dir: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(data_dir.join("active-project.json")).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let root = v
        .get("rootPath")
        .or_else(|| v.get("root_path"))
        .and_then(Value::as_str)?;
    let p = PathBuf::from(root);
    if p.is_dir() { Some(p) } else { None }
}

fn read_host_status(data_dir: &Path) -> RemoteHostStatus {
    std::fs::read_to_string(host_file(data_dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn resolve_conversations_dir() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".lmstudio")
        .join("conversations")
}

fn resolve_active_session_file(
    data_dir: &Path,
    session_override: Option<&str>,
) -> Option<(String, PathBuf)> {
    let dir = resolve_conversations_dir();
    if let Some(ov) = session_override.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = dir.join(format!("{ov}.conversation.json"));
        if candidate.exists() {
            return Some((ov.to_string(), candidate));
        }
        let direct = PathBuf::from(ov);
        if direct.exists() {
            let id = direct
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("remote")
                .trim_end_matches(".conversation.json")
                .to_string();
            return Some((id, direct));
        }
    }

    let host = read_host_status(data_dir);
    if let Some(chat_id) = host.active_chat_id.as_deref() {
        let clean = chat_id.trim().trim_end_matches(".conversation.json");
        if !clean.is_empty() {
            let p = dir.join(format!("{clean}.conversation.json"));
            if p.exists() {
                return Some((clean.to_string(), p));
            }
        }
    }

    // Fall back to most recently modified non-remote conversation JSON
    let entries = std::fs::read_dir(&dir).ok()?;
    let mut best: Option<(SystemTime, String, PathBuf)> = None;
    for e in entries.flatten() {
        let p = e.path();
        let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !fname.ends_with(".conversation.json") || fname.ends_with("-remote.conversation.json") {
            continue;
        }
        if let Ok(meta) = e.metadata()
            && let Ok(mtime) = meta.modified()
            && best.as_ref().is_none_or(|(t, _, _)| mtime > *t)
        {
            let id = fname.trim_end_matches(".conversation.json").to_string();
            best = Some((mtime, id, p));
        }
    }
    best.map(|(_, id, p)| (id, p))
}

fn read_ledger_entries(data_dir: &Path, session_id: &str) -> Vec<LedgerEntry> {
    let p = ledger_path(data_dir, session_id);
    let Ok(raw) = std::fs::read_to_string(p) else {
        return Vec::new();
    };
    raw.lines()
        .filter_map(|line| serde_json::from_str::<LedgerEntry>(line).ok())
        .collect()
}

fn append_ledger_entry(data_dir: &Path, session_id: &str, entry: &LedgerEntry) {
    let p = ledger_path(data_dir, session_id);
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(line) = serde_json::to_string(entry) {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn compute_effective_mode(state: &RemoteAppState) -> (&'static str, bool) {
    let host = read_host_status(&state.data_dir);
    let locked = host.screen_locked;
    if state.mode == RemoteMode::Direct || locked || !host.lms_running {
        ("direct", locked)
    } else {
        ("mirror", locked)
    }
}

async fn write_remote_state_snapshot(state: &RemoteAppState, active: bool) {
    let auth = state.auth.lock().await;
    let host = read_host_status(&state.data_dir);
    let (session_id, session_path) =
        resolve_active_session_file(&state.data_dir, state.session_override.as_deref())
            .map(|(id, p)| (Some(id), Some(p.display().to_string())))
            .unwrap_or((None, None));
    let (eff, _) = compute_effective_mode(state);
    let pairing_url = auth
        .pairing_token
        .as_deref()
        .map(|t| format!("{}/#t={t}", state.base_url.trim_end_matches('/')));

    let payload = json!({
        "active": active,
        "pid": std::process::id(),
        "port": state.port,
        "transport": state.transport.as_str(),
        "mode": state.mode.as_str(),
        "effectiveMode": eff,
        "screenLocked": host.screen_locked,
        "keepAwake": state.keep_awake,
        "url": state.base_url,
        "pairingUrl": pairing_url,
        "pairingExpiresAtMs": if auth.pairing_token.is_some() { Some(auth.pairing_expires_at_ms) } else { None },
        "paired": auth.paired_session_token.is_some(),
        "pairedDevice": auth.paired_device_label,
        "pairedAtMs": auth.paired_at_ms,
        "blockedAttempts": auth.blocked_attempts,
        "lastBlockedAtMs": auth.last_blocked_at_ms,
        "sessionId": session_id,
        "sessionPath": session_path,
        "controlToken": auth.control_token,
        "updatedAtMs": Utc::now().timestamp_millis(),
    });
    let _ = write_file_atomic(
        &state_file(&state.data_dir),
        &serde_json::to_string_pretty(&payload).unwrap_or_default(),
    );
}

fn detect_lan_ipv4() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
        && sock.connect("8.8.8.8:80").is_ok()
        && let Ok(addr) = sock.local_addr()
        && let std::net::IpAddr::V4(ip) = addr.ip()
        && !ip.is_loopback()
    {
        return ip.to_string();
    }
    "127.0.0.1".into()
}

fn find_cloudflared() -> Option<String> {
    for c in [
        "/opt/homebrew/bin/cloudflared",
        "/usr/local/bin/cloudflared",
        "cloudflared",
    ] {
        if c == "cloudflared" || Path::new(c).exists() {
            return Some(c.to_string());
        }
    }
    None
}

fn find_ngrok() -> Option<String> {
    for c in ["/opt/homebrew/bin/ngrok", "/usr/local/bin/ngrok", "ngrok"] {
        if c == "ngrok" {
            if std::process::Command::new("which")
                .arg("ngrok")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
            {
                return Some(c.to_string());
            }
        } else if Path::new(c).exists() {
            return Some(c.to_string());
        }
    }
    None
}

fn extract_ngrok_https_url(line: &str) -> Option<String> {
    if let Ok(v) = serde_json::from_str::<Value>(line)
        && v.get("msg").and_then(Value::as_str) == Some("started tunnel")
        && let Some(u) = v.get("url").and_then(Value::as_str)
        && u.starts_with("https://")
    {
        return Some(u.trim_end_matches('/').to_string());
    }
    let pos = line.find("https://")?;
    let url: String = line[pos..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '/' | '.' | '-' | '_'))
        .collect();
    if url.contains(".ngrok") {
        Some(url.trim_end_matches('/').to_string())
    } else {
        None
    }
}

async fn start_ngrok_tunnel(local_port: u16) -> Result<(Child, String)> {
    let bin = find_ngrok().context("ngrok not found (install via `brew install ngrok`)")?;
    let mut child = Command::new(bin)
        .args([
            "http",
            &format!("127.0.0.1:{local_port}"),
            "--log=stdout",
            "--log-format=json",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("failed to spawn ngrok")?;

    let stdout = child.stdout.take().context("ngrok stdout unavailable")?;
    let mut lines = BufReader::new(stdout).lines();

    let found_url = tokio::time::timeout(Duration::from_secs(12), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(url) = extract_ngrok_https_url(&line) {
                return Ok::<String, anyhow::Error>(url);
            }
        }
        anyhow::bail!("ngrok exited before publishing an HTTPS tunnel URL")
    })
    .await
    .context("timed out waiting for ngrok HTTPS tunnel URL (12s)")??;

    // Drain remaining stdout so pipe never blocks
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    Ok((child, found_url))
}

async fn start_cloudflared_tunnel(local_port: u16) -> Result<(Child, String)> {
    let bin = find_cloudflared()
        .context("cloudflared not found (install via `brew install cloudflared`)")?;
    let mut child = Command::new(bin)
        .args([
            "tunnel",
            "--url",
            &format!("http://127.0.0.1:{local_port}"),
            "--no-autoupdate",
            "--protocol",
            "http2",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("failed to spawn cloudflared")?;

    let stderr = child
        .stderr
        .take()
        .context("cloudflared stderr unavailable")?;
    let mut lines = BufReader::new(stderr).lines();

    let found_url = tokio::time::timeout(Duration::from_secs(12), async {
        let mut url_opt: Option<String> = None;
        let mut url_seen_at: Option<tokio::time::Instant> = None;
        while let Ok(Some(line)) = lines.next_line().await {
            if url_opt.is_none()
                && let Some(pos) = line.find("https://")
            {
                let tail = &line[pos..];
                let url: String = tail
                    .chars()
                    .take_while(|c| {
                        c.is_ascii_alphanumeric() || matches!(c, ':' | '/' | '.' | '-' | '_')
                    })
                    .collect();
                if url.contains(".trycloudflare.com") {
                    url_opt = Some(url.trim_end_matches('/').to_string());
                    url_seen_at = Some(tokio::time::Instant::now());
                }
            }
            if url_opt.is_some()
                && (line.contains("Registered tunnel connection")
                    || (line.contains("Connection") && line.contains("registered")))
            {
                return Ok::<String, anyhow::Error>(url_opt.unwrap());
            }
            if let (Some(u), Some(t0)) = (&url_opt, url_seen_at)
                && t0.elapsed() >= Duration::from_secs(4)
            {
                return Ok::<String, anyhow::Error>(u.clone());
            }
        }
        if let Some(u) = url_opt {
            return Ok::<String, anyhow::Error>(u);
        }
        anyhow::bail!("cloudflared exited before publishing a trycloudflare.com URL")
    })
    .await
    .context("timed out waiting for cloudflared tunnel URL (12s)")??;

    // Drain remaining stderr in background so pipe never fills
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

    // Wait 3s before first DNS query to avoid poisoning trycloudflare.com's 60s SOA negative cache
    let host = found_url.trim_start_matches("https://").to_string();
    tokio::time::sleep(Duration::from_secs(3)).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(mut addrs) = tokio::net::lookup_host((host.as_str(), 443)).await
            && addrs.next().is_some()
        {
            return Ok((child, found_url));
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }

    let _ = child.kill().await;
    anyhow::bail!("trycloudflare.com DNS did not resolve for {host}")
}

async fn start_wan_tunnel(local_port: u16) -> Result<(Child, String, RemoteTransport)> {
    match start_cloudflared_tunnel(local_port).await {
        Ok((child, url)) => Ok((child, url, RemoteTransport::Cloudflare)),
        Err(cf_err) => {
            if find_ngrok().is_some() {
                match start_ngrok_tunnel(local_port).await {
                    Ok((child, url)) => {
                        eprintln!(
                            "Cloudflare quick tunnel unavailable ({cf_err}); using ngrok WAN tunnel: {url}"
                        );
                        Ok((child, url, RemoteTransport::Ngrok))
                    }
                    Err(ng_err) => {
                        anyhow::bail!("WAN tunnel failed — Cloudflare: {cf_err}; ngrok: {ng_err}")
                    }
                }
            } else {
                Err(cf_err)
            }
        }
    }
}

async fn stop_stale_remote_server(data_dir: &Path) {
    let sp = state_file(data_dir);
    let Ok(raw) = std::fs::read_to_string(&sp) else {
        return;
    };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    if !v.get("active").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    let old_pid = v.get("pid").and_then(Value::as_u64).unwrap_or(0);
    if old_pid == 0 || old_pid == std::process::id() as u64 {
        return;
    }
    let old_port = v.get("port").and_then(Value::as_u64).unwrap_or(0);
    let tok = v
        .get("controlToken")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if old_port > 0 && !tok.is_empty() {
        let addr = format!("127.0.0.1:{old_port}");
        let req = format!(
            "POST /api/control/stop HTTP/1.1\r\nHost: 127.0.0.1:{old_port}\r\nX-Control-Token: {tok}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            use tokio::io::AsyncWriteExt;
            if let Ok(mut stream) = tokio::net::TcpStream::connect(&addr).await {
                let _ = stream.write_all(req.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        })
        .await;
        tokio::time::sleep(Duration::from_millis(350)).await;
    }
}

fn spawn_caffeinate_guard() -> Option<Child> {
    if !Path::new("/usr/bin/caffeinate").exists() {
        return None;
    }
    Command::new("/usr/bin/caffeinate")
        .args(["-di", "-w", &std::process::id().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()
}

fn build_router(state: RemoteAppState) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/api/pair", post(handle_pair))
        .route("/api/state", get(handle_state))
        .route("/api/events", get(handle_events))
        .route("/api/send", post(handle_send))
        .route("/api/queue/{id}", delete(handle_queue_delete))
        .route("/api/queue/{id}/send", post(handle_queue_send_now))
        .route("/api/stop", post(handle_stop))
        .route("/api/control/repair", post(handle_control_repair))
        .route("/api/control/stop", post(handle_control_stop))
        .with_state(state)
}

async fn serve_index() -> Html<&'static str> {
    Html(REMOTE_MOBILE_HTML)
}

async fn handle_pair(
    State(state): State<RemoteAppState>,
    headers: HeaderMap,
    Json(req): Json<PairRequest>,
) -> Response {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    let device = parse_device_label(ua);
    let result = {
        let mut auth = state.auth.lock().await;
        auth.try_pair(&req.token, &device)
    };
    match result {
        Ok(session_cookie) => {
            write_remote_state_snapshot(&state, true).await;
            let _ = state.tx.send(json!({ "type": "state_sync" }).to_string());
            let mut cookie = format!(
                "{COOKIE_NAME}={session_cookie}; HttpOnly; SameSite=Strict; Path=/"
            );
            if state.base_url.starts_with("https://") {
                cookie.push_str("; Secure");
            }
            let mut res = (StatusCode::OK, Json(json!({ "ok": true, "device": device }))).into_response();
            if let Ok(hv) = HeaderValue::from_str(&cookie) {
                res.headers_mut().append(header::SET_COOKIE, hv);
            }
            res
        }
        Err(PairError::AlreadyPaired) => {
            write_remote_state_snapshot(&state, true).await;
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "Session already paired (1:1 lock active)" })),
            )
                .into_response()
        }
        Err(PairError::InvalidOrExpired) => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Pairing token invalid or expired" })),
        )
            .into_response(),
    }
}

async fn require_paired(state: &RemoteAppState, headers: &HeaderMap) -> bool {
    let cookie = headers.get(header::COOKIE).and_then(|v| v.to_str().ok());
    state.auth.lock().await.verify_cookie(cookie)
}

async fn handle_state(State(state): State<RemoteAppState>, headers: HeaderMap) -> Response {
    if !require_paired(&state, &headers).await {
        return (StatusCode::UNAUTHORIZED, "Not paired").into_response();
    }

    let (session_id, session_path) =
        match resolve_active_session_file(&state.data_dir, state.session_override.as_deref()) {
            Some((id, p)) => (id, Some(p)),
            None => ("remote-default".to_string(), None),
        };

    let mut title = "LM Studio Chat".to_string();
    let mut model_id: Option<String> = None;
    let mut messages: Vec<RemoteMessage> = Vec::new();

    if let Some(p) = &session_path
        && let Ok(view) = load_lms_conversation_for_remote(p)
    {
        title = view.title;
        model_id = view.model_hint;
        messages = view.messages;
    }

    // Append any Direct Rust ledger turns not already present in the trailing conversation JSON
    let trailing_keys: Vec<(String, String)> = messages
        .iter()
        .rev()
        .take(6)
        .map(|m| (m.role.clone(), m.text.trim().to_lowercase()))
        .collect();
    for entry in read_ledger_entries(&state.data_dir, &session_id) {
        let key = (entry.role.clone(), entry.text.trim().to_lowercase());
        if trailing_keys.contains(&key) {
            continue;
        }
        messages.push(RemoteMessage {
            index: messages.len(),
            role: entry.role,
            text: entry.text,
            thinking: entry.thinking,
            tool_calls: Vec::new(),
            tool_name: None,
        });
    }

    let active_turn_snap = state.active_turn.lock().await.clone();
    let is_streaming = active_turn_snap.active;
    let hud: Value = std::fs::read_to_string(state.data_dir.join("live-hud.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let hud = normalize_hud_freshness(hud, is_streaming);
    let active_turn_json = if is_streaming {
        serde_json::to_value(&active_turn_snap).ok()
    } else {
        None
    };

    let queued_items: Vec<QueuedMessage> = state.queued_messages.lock().await.iter().cloned().collect();
    let queue_paused = *state.queue_paused.lock().await;

    let (eff, screen_locked) = compute_effective_mode(&state);
    Json(json!({
        "sessionId": session_id,
        "sessionTitle": title,
        "modelId": model_id,
        "effectiveMode": eff,
        "screenLocked": screen_locked,
        "isStreaming": is_streaming,
        "activeTurn": active_turn_json,
        "queuedMessages": queued_items,
        "queuePaused": queue_paused,
        "hud": hud,
        "messages": messages,
    }))
    .into_response()
}

async fn handle_events(State(state): State<RemoteAppState>, headers: HeaderMap) -> Response {
    if !require_paired(&state, &headers).await {
        return (StatusCode::UNAUTHORIZED, "Not paired").into_response();
    }
    let rx = state.tx.subscribe();
    let shutdown = state.shutdown_notify.clone();
    let stream = stream::unfold((rx, shutdown), |(mut rx, shutdown)| async move {
        loop {
            tokio::select! {
                _ = shutdown.notified() => return None,
                msg = rx.recv() => match msg {
                    Ok(payload) => {
                        return Some((
                            Ok::<Event, Infallible>(Event::default().data(payload)),
                            (rx, shutdown),
                        ));
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        }
    });

    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(12)).text("ping"))
        .into_response()
}

fn normalize_hud_freshness(mut hud: Value, turn_active: bool) -> Value {
    if turn_active {
        return hud;
    }
    let Some(obj) = hud.as_object_mut() else {
        return hud;
    };
    let st_name = obj.get("state").and_then(Value::as_str).unwrap_or("idle");
    if !matches!(st_name, "prefilling" | "thinking" | "generating" | "tool") {
        return hud;
    }
    let now_ms = Utc::now().timestamp_millis();
    let updated = obj.get("updatedAtMs").and_then(Value::as_f64).unwrap_or(0.0) as i64;
    let status_line = obj.get("statusLine").and_then(Value::as_str).unwrap_or("");
    let finished_tool = status_line.trim_start().starts_with('✓') && (now_ms - updated) >= 15_000;
    let stale = updated <= 0 || (now_ms - updated) >= HUD_BUSY_FRESH_MS || finished_tool;
    if stale {
        obj.insert("state".into(), json!("idle"));
        obj.insert("activeTool".into(), Value::Null);
        obj.insert("statusLine".into(), json!("Ready"));
    }
    hud
}

async fn is_model_busy(state: &RemoteAppState) -> bool {
    if state.active_turn.lock().await.active {
        return true;
    }
    if state
        .active_direct_task
        .lock()
        .await
        .as_ref()
        .is_some_and(|h| !h.is_finished())
    {
        return true;
    }
    let now_ms = Utc::now().timestamp_millis();
    if now_ms - *state.last_dispatch_ms.lock().await < BUSY_DISPATCH_GRACE_MS {
        return true;
    }
    if let Ok(raw) = std::fs::read_to_string(state.data_dir.join("live-hud.json"))
        && let Ok(v) = serde_json::from_str::<Value>(&raw)
    {
        let st_name = v.get("state").and_then(Value::as_str).unwrap_or("idle");
        let updated = v.get("updatedAtMs").and_then(Value::as_f64).unwrap_or(0.0) as i64;
        let status_line = v.get("statusLine").and_then(Value::as_str).unwrap_or("");
        let finished_tool =
            status_line.trim_start().starts_with('✓') && (now_ms - updated) >= 15_000;
        if matches!(st_name, "prefilling" | "thinking" | "generating" | "tool")
            && (now_ms - updated) < HUD_BUSY_FRESH_MS
            && !finished_tool
        {
            return true;
        }
    }
    false
}

async fn snapshot_queue(state: &RemoteAppState) -> (Vec<QueuedMessage>, bool) {
    let items: Vec<QueuedMessage> = state.queued_messages.lock().await.iter().cloned().collect();
    let paused = *state.queue_paused.lock().await;
    (items, paused)
}

async fn broadcast_queue_sync(state: &RemoteAppState) {
    let (items, paused) = snapshot_queue(state).await;
    let _ = state.tx.send(
        json!({
            "type": "queue_sync",
            "queuedMessages": items,
            "queuePaused": paused,
        })
        .to_string(),
    );
}

async fn dispatch_prompt_now(state: &RemoteAppState, msg_id: String, text: String) -> &'static str {
    *state.last_dispatch_ms.lock().await = Utc::now().timestamp_millis();
    *state.queue_paused.lock().await = false;

    if state.disable_dispatch_for_test {
        return "test";
    }

    let (eff, _) = compute_effective_mode(state);
    let active_session =
        resolve_active_session_file(&state.data_dir, state.session_override.as_deref());
    let session_id = active_session
        .as_ref()
        .map(|(id, _)| id.clone())
        .unwrap_or_else(|| "remote-default".into());
    let session_path = active_session.map(|(_, p)| p);

    if eff == "mirror" {
        let sent_at = Utc::now().timestamp_millis();
        let inbox_payload = json!({
            "id": msg_id,
            "text": text,
            "targetChatId": session_id,
            "createdAtMs": sent_at,
        });
        let _ = write_file_atomic(
            &inbox_file(&state.data_dir),
            &serde_json::to_string(&inbox_payload).unwrap_or_default(),
        );

        // Spawn non-blocking ACK watchdog: if LM Studio doesn't start within 8s
        // (checked via BOTH remote-events.jsonl turn_start AND active live-hud.json),
        // auto-fallback to Direct Rust so prompts are never lost on a locked screen.
        let st = state.clone();
        let text_fallback = text.clone();
        let sid = session_id.clone();
        let spath = session_path.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(MIRROR_ACK_TIMEOUT_MS)).await;
            let last_start = *st.last_turn_start_ms.lock().await;
            if last_start >= sent_at {
                return;
            }
            if let Ok(raw) = std::fs::read_to_string(st.data_dir.join("live-hud.json"))
                && let Ok(v) = serde_json::from_str::<Value>(&raw)
            {
                let updated = v.get("updatedAtMs").and_then(Value::as_f64).unwrap_or(0.0) as i64;
                let st_name = v.get("state").and_then(Value::as_str).unwrap_or("idle");
                if updated >= sent_at
                    && matches!(st_name, "prefilling" | "thinking" | "generating" | "tool")
                {
                    return;
                }
            }
            run_direct_rust_turn(st, sid, spath, text_fallback).await;
        });

        return "mirror";
    }

    // Path 2: Direct Rust Engine
    let st = state.clone();
    let sid = session_id.clone();
    let spath = session_path.clone();
    let handle = tokio::spawn(async move {
        run_direct_rust_turn(st, sid, spath, text).await;
    });
    *state.active_direct_task.lock().await = Some(handle);

    "direct"
}

async fn handle_send(
    State(state): State<RemoteAppState>,
    headers: HeaderMap,
    Json(req): Json<SendRequest>,
) -> Response {
    if !require_paired(&state, &headers).await {
        return (StatusCode::UNAUTHORIZED, "Not paired").into_response();
    }
    let text = req.text.trim().to_string();
    if text.is_empty() {
        return (StatusCode::BAD_REQUEST, "Empty message").into_response();
    }

    // Idempotent deduplication on client_msg_id
    let msg_id = req
        .client_msg_id
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    {
        let mut recent = state.recent_msg_ids.lock().await;
        if recent.iter().any(|id| id == &msg_id) {
            return (StatusCode::OK, Json(json!({ "ok": true, "dedup": true, "id": msg_id })))
                .into_response();
        }
        recent.push_back(msg_id.clone());
        while recent.len() > MAX_RECENT_MSG_IDS {
            recent.pop_front();
        }
    }

    let busy = is_model_busy(&state).await;
    let has_queue = !state.queued_messages.lock().await.is_empty();
    if busy || has_queue {
        {
            let mut q = state.queued_messages.lock().await;
            if q.len() >= MAX_QUEUED_MESSAGES {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    "Message queue is full (max 20)",
                )
                    .into_response();
            }
            q.push_back(QueuedMessage {
                id: msg_id.clone(),
                text,
                created_at_ms: Utc::now().timestamp_millis(),
            });
        }
        *state.queue_paused.lock().await = false;
        broadcast_queue_sync(&state).await;
        let (items, paused) = snapshot_queue(&state).await;
        return (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "queued": true,
                "id": msg_id,
                "queuedMessages": items,
                "queuePaused": paused,
            })),
        )
            .into_response();
    }

    let mode = dispatch_prompt_now(&state, msg_id.clone(), text).await;
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "queued": false, "mode": mode, "id": msg_id })),
    )
        .into_response()
}

async fn handle_queue_delete(
    State(state): State<RemoteAppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if !require_paired(&state, &headers).await {
        return (StatusCode::UNAUTHORIZED, "Not paired").into_response();
    }
    let emptied = {
        let mut q = state.queued_messages.lock().await;
        q.retain(|m| m.id != id);
        q.is_empty()
    };
    {
        let mut pending = state.pending_send_now_id.lock().await;
        if pending.as_deref() == Some(id.as_str()) {
            *pending = None;
        }
    }
    if emptied {
        *state.queue_paused.lock().await = false;
    }
    broadcast_queue_sync(&state).await;
    let (items, paused) = snapshot_queue(&state).await;
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "queuedMessages": items,
            "queuePaused": paused,
        })),
    )
        .into_response()
}

async fn handle_queue_send_now(
    State(state): State<RemoteAppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if !require_paired(&state, &headers).await {
        return (StatusCode::UNAUTHORIZED, "Not paired").into_response();
    }
    let exists = state.queued_messages.lock().await.iter().any(|m| m.id == id);
    if !exists {
        return (StatusCode::NOT_FOUND, "Queued message not found").into_response();
    }
    *state.queue_paused.lock().await = false;

    if !is_model_busy(&state).await {
        let popped = {
            let mut q = state.queued_messages.lock().await;
            q.iter()
                .position(|m| m.id == id)
                .and_then(|pos| q.remove(pos))
        };
        {
            let mut pending = state.pending_send_now_id.lock().await;
            if pending.as_deref() == Some(id.as_str()) {
                *pending = None;
            }
        }
        if let Some(item) = popped {
            broadcast_queue_sync(&state).await;
            let _ = state.tx.send(
                json!({
                    "type": "queued_dispatched",
                    "id": item.id,
                    "text": item.text,
                })
                .to_string(),
            );
            let mode = dispatch_prompt_now(&state, item.id, item.text).await;
            let (items, paused) = snapshot_queue(&state).await;
            return (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "dispatched": true,
                    "mode": mode,
                    "queuedMessages": items,
                    "queuePaused": paused,
                })),
            )
                .into_response();
        }
    }

    // Model is busy: move item to front, remember priority id, and request cancel cleanly.
    // Do NOT clear last_dispatch_ms or force-send early; the tailer waits for idle.
    {
        let mut q = state.queued_messages.lock().await;
        if let Some(pos) = q.iter().position(|m| m.id == id)
            && let Some(item) = q.remove(pos)
        {
            q.push_front(item);
        }
    }
    *state.pending_send_now_id.lock().await = Some(id);
    let _ = write_file_atomic(
        &cancel_file(&state.data_dir),
        &json!({ "timestampMs": Utc::now().timestamp_millis() }).to_string(),
    );
    if let Some(h) = state.active_direct_task.lock().await.take() {
        h.abort();
    }
    broadcast_queue_sync(&state).await;
    let (items, paused) = snapshot_queue(&state).await;
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "stoppingCurrent": true,
            "queuedMessages": items,
            "queuePaused": paused,
        })),
    )
        .into_response()
}

async fn run_direct_rust_turn(
    state: RemoteAppState,
    session_id: String,
    source_path: Option<PathBuf>,
    user_text: String,
) {
    let client = match LlmClient::with_api_key(&state.lms_base_url, state.lms_api_key.clone()) {
        Ok(c) => c,
        Err(e) => {
            let _ = state.tx.send(
                json!({ "type": "text_delta", "delta": format!("Direct Rust error: {e}") })
                    .to_string(),
            );
            let _ = state.tx.send(json!({ "type": "turn_done" }).to_string());
            return;
        }
    };

    let model_id = match client.list_models().await {
        Ok(models) if !models.is_empty() => models[0].id.clone(),
        _ => {
            let _ = state.tx.send(
                json!({
                    "type": "text_delta",
                    "delta": "LM Studio local server (127.0.0.1:1234) is not reachable or has no loaded model."
                })
                .to_string(),
            );
            let _ = state.tx.send(json!({ "type": "turn_done" }).to_string());
            return;
        }
    };

    {
        let mut buf = state.active_turn.lock().await;
        *buf = ActiveTurnBuffer {
            active: true,
            mode: "direct".into(),
            thinking: String::new(),
            text: String::new(),
            tools: Vec::new(),
        };
    }
    let _ = state.tx.send(
        json!({ "type": "turn_start", "mode": "direct", "ts": Utc::now().timestamp_millis() })
            .to_string(),
    );

    // Only write user turn into the Direct Rust ledger AFTER confirming LM Studio API is reachable
    let now_ms = Utc::now().timestamp_millis();
    append_ledger_entry(
        &state.data_dir,
        &session_id,
        &LedgerEntry {
            role: "user".into(),
            text: user_text.clone(),
            thinking: None,
            ts_ms: now_ms,
        },
    );

    let cwd = read_bound_project_root(&state.data_dir)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let lineage_path = state.data_dir.join("remote-lineage.sqlite");
    let Ok(lineage) = LineageStore::open_file(&lineage_path) else {
        let _ = state.tx.send(json!({ "type": "turn_done" }).to_string());
        return;
    };
    let session_jsonl = ledger_path(&state.data_dir, &format!("{session_id}-tree"));
    let Ok(mut session) = SessionTree::open_or_create(session_jsonl) else {
        let _ = state.tx.send(json!({ "type": "turn_done" }).to_string());
        return;
    };

    let mut base_title = "LM Studio Chat".to_string();
    let mut seed_messages: Vec<Message> = Vec::new();
    if let Some(src) = &source_path
        && let Ok(view) = load_lms_conversation_for_remote(src)
    {
        base_title = view.title;
        for m in view.messages {
            match m.role.as_str() {
                "user" => seed_messages.push(Message::user(m.text)),
                "assistant" if !m.text.is_empty() => seed_messages.push(Message::assistant(m.text)),
                _ => {}
            }
        }
    }
    for entry in read_ledger_entries(&state.data_dir, &session_id) {
        if entry.text == user_text && entry.ts_ms == now_ms {
            continue;
        }
        if entry.role == "user" {
            seed_messages.push(Message::user(entry.text));
        } else if entry.role == "assistant" {
            seed_messages.push(Message::assistant(entry.text));
        }
    }

    if session.active_messages().is_empty() {
        for m in &seed_messages {
            let _ = session.append(m.clone(), None);
        }
    }

    let profile = ModelProfile {
        model_id,
        context_length: 32_768,
        safe_no_think: NoThinkStrategy::ReasoningEffortNone,
        supports_native_tools: true,
        strips_think_tags: true,
        needs_schema_coercion: false,
        notes: Vec::new(),
    };
    let mut runtime = AgentRuntime::new(
        client,
        profile,
        CompactConfig::validated(true, 75, 6000),
        cwd,
        session,
        lineage,
        None,
    );
    runtime.interactive_approvals = false;
    runtime.mode = ApprovalMode::Default;

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentEvent>();
    let broadcast_tx = state.tx.clone();
    let active_buf_ref = Arc::clone(&state.active_turn);
    let collector = tokio::spawn(async move {
        let mut final_reply = String::new();
        while let Some(ev) = ev_rx.recv().await {
            match ev {
                AgentEvent::AssistantDelta(delta) => {
                    final_reply.push_str(&delta);
                    active_buf_ref.lock().await.text.push_str(&delta);
                    let _ = broadcast_tx
                        .send(json!({ "type": "text_delta", "delta": delta }).to_string());
                }
                AgentEvent::AssistantChunk(chunk) => {
                    if final_reply.is_empty() {
                        final_reply = chunk;
                    }
                }
                AgentEvent::ToolStart { name, .. } => {
                    active_buf_ref.lock().await.tools.push(ActiveToolStatus {
                        name: name.clone(),
                        done: false,
                        is_err: false,
                        label: None,
                        preview: None,
                        command: None,
                        badge: None,
                        elapsed_ms: None,
                        output: None,
                    });
                    let _ = broadcast_tx
                        .send(json!({ "type": "tool_start", "name": name }).to_string());
                }
                AgentEvent::ToolDone { name, is_err, .. } => {
                    {
                        let mut b = active_buf_ref.lock().await;
                        if let Some(t) = b.tools.iter_mut().rev().find(|t| t.name == name && !t.done)
                        {
                            t.done = true;
                            t.is_err = is_err;
                        }
                    }
                    let _ = broadcast_tx.send(
                        json!({ "type": "tool_end", "name": name, "isErr": is_err }).to_string(),
                    );
                }
                _ => {}
            }
        }
        final_reply
    });

    let _ = runtime.run_turn(&user_text, ev_tx).await;
    let final_reply = collector.await.unwrap_or_default();

    if !final_reply.trim().is_empty() {
        append_ledger_entry(
            &state.data_dir,
            &session_id,
            &LedgerEntry {
                role: "assistant".into(),
                text: final_reply.clone(),
                thinking: None,
                ts_ms: Utc::now().timestamp_millis(),
            },
        );
    }

    // Atomic companion `.conversation.json` — NEVER overwrites LM Studio's live open file!
    let mut companion_msgs = seed_messages;
    companion_msgs.push(Message::user(user_text));
    if !final_reply.trim().is_empty() {
        companion_msgs.push(Message::assistant(final_reply));
    }
    let out_path = resolve_conversations_dir().join(format!("{session_id}-remote.conversation.json"));
    let _ = write_lms_companion_conversation(
        source_path.as_deref(),
        &base_title,
        &companion_msgs,
        &out_path,
    );

    *state.active_turn.lock().await = ActiveTurnBuffer::default();
    let _ = state.tx.send(json!({ "type": "turn_done" }).to_string());
}

async fn handle_stop(State(state): State<RemoteAppState>, headers: HeaderMap) -> Response {
    if !require_paired(&state, &headers).await {
        return (StatusCode::UNAUTHORIZED, "Not paired").into_response();
    }
    let _ = write_file_atomic(
        &cancel_file(&state.data_dir),
        &json!({ "timestampMs": Utc::now().timestamp_millis() }).to_string(),
    );
    if let Some(h) = state.active_direct_task.lock().await.take() {
        h.abort();
    }
    *state.active_turn.lock().await = ActiveTurnBuffer::default();
    if !state.queued_messages.lock().await.is_empty() {
        *state.queue_paused.lock().await = true;
        *state.pending_send_now_id.lock().await = None;
        broadcast_queue_sync(&state).await;
    }
    let _ = state.tx.send(json!({ "type": "turn_done" }).to_string());
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

async fn handle_control_repair(
    State(state): State<RemoteAppState>,
    headers: HeaderMap,
) -> Response {
    let tok = headers
        .get("x-control-token")
        .and_then(|v| v.to_str().ok());
    if !state.auth.lock().await.verify_control_token(tok) {
        return (StatusCode::FORBIDDEN, "Invalid control token").into_response();
    }
    state.auth.lock().await.mint_new_pairing(DEFAULT_PAIR_TTL_SECS);
    write_remote_state_snapshot(&state, true).await;
    let _ = state.tx.send(json!({ "type": "state_sync" }).to_string());
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

async fn handle_control_stop(State(state): State<RemoteAppState>, headers: HeaderMap) -> Response {
    let tok = headers
        .get("x-control-token")
        .and_then(|v| v.to_str().ok());
    if !state.auth.lock().await.verify_control_token(tok) {
        return (StatusCode::FORBIDDEN, "Invalid control token").into_response();
    }
    state.shutdown_notify.notify_waiters();
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

pub async fn run_remote_server(opts: RemoteServerOpts) -> Result<()> {
    let data_dir = default_data_dir();
    std::fs::create_dir_all(&data_dir)?;
    stop_stale_remote_server(&data_dir).await;

    let bind_ip = match opts.transport {
        RemoteTransport::Lan => "0.0.0.0:0",
        RemoteTransport::Cloudflare | RemoteTransport::Ngrok => "127.0.0.1:0",
    };
    let listener = tokio::net::TcpListener::bind(bind_ip).await?;
    let port = listener.local_addr()?.port();

    let mut tunnel_child: Option<Child> = None;
    let (base_url, active_transport) = match opts.transport {
        RemoteTransport::Lan => (
            format!("http://{}:{port}", detect_lan_ipv4()),
            RemoteTransport::Lan,
        ),
        RemoteTransport::Cloudflare => {
            let (child, url, actual_transport) = start_wan_tunnel(port).await?;
            tunnel_child = Some(child);
            (url, actual_transport)
        }
        RemoteTransport::Ngrok => {
            let (child, url) = start_ngrok_tunnel(port).await?;
            tunnel_child = Some(child);
            (url, RemoteTransport::Ngrok)
        }
    };

    let mut caffeinate_child = if opts.keep_awake {
        spawn_caffeinate_guard()
    } else {
        None
    };

    let (tx, _) = broadcast::channel::<String>(256);
    let state = RemoteAppState {
        data_dir: data_dir.clone(),
        transport: active_transport,
        mode: opts.mode,
        keep_awake: opts.keep_awake,
        port,
        base_url: base_url.clone(),
        lms_base_url: opts.base_url,
        lms_api_key: opts.api_key,
        session_override: opts.session_id,
        auth: Arc::new(Mutex::new(RemoteAuthState::new(DEFAULT_PAIR_TTL_SECS))),
        tx: tx.clone(),
        recent_msg_ids: Arc::new(Mutex::new(VecDeque::new())),
        last_turn_start_ms: Arc::new(Mutex::new(0)),
        active_turn: Arc::new(Mutex::new(ActiveTurnBuffer::default())),
        active_direct_task: Arc::new(Mutex::new(None)),
        queued_messages: Arc::new(Mutex::new(VecDeque::new())),
        queue_paused: Arc::new(Mutex::new(false)),
        pending_send_now_id: Arc::new(Mutex::new(None)),
        last_dispatch_ms: Arc::new(Mutex::new(0)),
        shutdown_notify: Arc::new(Notify::new()),
        disable_dispatch_for_test: false,
    };

    write_remote_state_snapshot(&state, true).await;

    // Background tailer: forward LM Studio plugin events, live HUD updates, auto-drain queue & .conversation.json flushes over SSE
    let tail_state = state.clone();
    let tailer = tokio::spawn(async move {
        let mut offset: u64 = 0;
        let mut last_first_line = String::new();
        let mut last_hud_raw = String::new();
        let mut last_conv_sig: (u64, u64) = (0, 0);
        let mut idle_since_ms: Option<i64> = None;
        let mut tick: u32 = 0;
        loop {
            tokio::time::sleep(Duration::from_millis(45)).await;
            tick = tick.wrapping_add(1);

            let ev_path = events_file(&tail_state.data_dir);
            if let Ok(meta) = std::fs::metadata(&ev_path) {
                let len = meta.len();
                let mut reset_needed = len < offset;
                if !reset_needed && len > 0
                    && let Ok(mut f0) = std::fs::File::open(&ev_path)
                {
                    let mut head_buf = vec![0u8; len.min(256) as usize];
                    if f0.read(&mut head_buf).is_ok() {
                        let first_line = String::from_utf8_lossy(&head_buf)
                            .lines()
                            .next()
                            .unwrap_or("")
                            .to_string();
                        if !last_first_line.is_empty() && first_line != last_first_line {
                            reset_needed = true;
                        }
                        if reset_needed || last_first_line.is_empty() {
                            last_first_line = first_line;
                        }
                    }
                }
                if reset_needed {
                    offset = 0;
                }
                if len > offset
                    && let Ok(mut f) = std::fs::File::open(&ev_path)
                    && f.seek(SeekFrom::Start(offset)).is_ok()
                {
                    let mut buf = String::new();
                    if f.read_to_string(&mut buf).is_ok() {
                        offset += buf.len() as u64;
                        for line in buf.lines() {
                            let t = line.trim();
                            if t.is_empty() {
                                continue;
                            }
                            if let Ok(v) = serde_json::from_str::<Value>(t) {
                                let ev_type = v.get("type").and_then(Value::as_str).unwrap_or("");
                                match ev_type {
                                    "turn_start" => {
                                        *tail_state.last_turn_start_ms.lock().await =
                                            Utc::now().timestamp_millis();
                                        *tail_state.queue_paused.lock().await = false;
                                        let mode = v
                                            .get("mode")
                                            .and_then(Value::as_str)
                                            .unwrap_or("mirror")
                                            .to_string();
                                        *tail_state.active_turn.lock().await = ActiveTurnBuffer {
                                            active: true,
                                            mode,
                                            thinking: String::new(),
                                            text: String::new(),
                                            tools: Vec::new(),
                                        };
                                    }
                                    "thinking_delta" => {
                                        if let Some(d) = v.get("delta").and_then(Value::as_str) {
                                            tail_state.active_turn.lock().await.thinking.push_str(d);
                                        }
                                    }
                                    "text_delta" => {
                                        if let Some(d) = v.get("delta").and_then(Value::as_str) {
                                            tail_state.active_turn.lock().await.text.push_str(d);
                                        }
                                    }
                                    "tool_start" => {
                                        if let Some(n) = v.get("name").and_then(Value::as_str) {
                                            let label = v
                                                .get("label")
                                                .and_then(Value::as_str)
                                                .map(ToString::to_string);
                                            let command = v
                                                .get("command")
                                                .and_then(Value::as_str)
                                                .map(ToString::to_string);
                                            tail_state.active_turn.lock().await.tools.push(
                                                ActiveToolStatus {
                                                    name: n.to_string(),
                                                    done: false,
                                                    is_err: false,
                                                    label,
                                                    preview: None,
                                                    command,
                                                    badge: None,
                                                    elapsed_ms: None,
                                                    output: None,
                                                },
                                            );
                                        }
                                    }
                                    "tool_end" => {
                                        let n = v.get("name").and_then(Value::as_str).unwrap_or("");
                                        let is_err = v
                                            .get("isErr")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let preview = v
                                            .get("preview")
                                            .and_then(Value::as_str)
                                            .map(ToString::to_string);
                                        let badge = v
                                            .get("badge")
                                            .and_then(Value::as_str)
                                            .map(ToString::to_string);
                                        let elapsed_ms =
                                            v.get("elapsedMs").and_then(Value::as_u64);
                                        let output = v
                                            .get("output")
                                            .and_then(Value::as_str)
                                            .map(ToString::to_string);
                                        let mut ab = tail_state.active_turn.lock().await;
                                        if let Some(tl) =
                                            ab.tools.iter_mut().rev().find(|tl| tl.name == n && !tl.done)
                                        {
                                            tl.done = true;
                                            tl.is_err = is_err;
                                            tl.preview = preview;
                                            tl.badge = badge;
                                            tl.elapsed_ms = elapsed_ms;
                                            tl.output = output;
                                        }
                                    }
                                    "turn_done" => {
                                        *tail_state.active_turn.lock().await =
                                            ActiveTurnBuffer::default();
                                    }
                                    _ => {}
                                }
                                let _ = tail_state.tx.send(t.to_string());
                            }
                        }
                    }
                }
            }

            if tick % 6 == 0 {
                let hud_path = tail_state.data_dir.join("live-hud.json");
                if let Ok(raw) = std::fs::read_to_string(&hud_path)
                    && raw != last_hud_raw
                {
                    last_hud_raw = raw.clone();
                    if let Ok(hud) = serde_json::from_str::<Value>(&raw) {
                        let turn_active = tail_state.active_turn.lock().await.active;
                        let hud = normalize_hud_freshness(hud, turn_active);
                        let (eff, locked) = compute_effective_mode(&tail_state);
                        let _ = tail_state.tx.send(
                            json!({
                                "type": "hud_tick",
                                "hud": hud,
                                "effectiveMode": eff,
                                "screenLocked": locked,
                            })
                            .to_string(),
                        );
                    }
                }

                // Auto-drain queued messages once LM Studio settles idle
                let has_queued = !tail_state.queued_messages.lock().await.is_empty();
                let paused = *tail_state.queue_paused.lock().await;
                if has_queued && !paused {
                    if is_model_busy(&tail_state).await {
                        idle_since_ms = None;
                    } else {
                        let now_ms = Utc::now().timestamp_millis();
                        let since = *idle_since_ms.get_or_insert(now_ms);
                        if now_ms - since >= QUEUE_IDLE_SETTLE_MS {
                            let target_id = tail_state.pending_send_now_id.lock().await.take();
                            let popped = {
                                let mut q = tail_state.queued_messages.lock().await;
                                if let Some(tid) = target_id {
                                    q.iter()
                                        .position(|m| m.id == tid)
                                        .and_then(|pos| q.remove(pos))
                                        .or_else(|| q.pop_front())
                                } else {
                                    q.pop_front()
                                }
                            };
                            idle_since_ms = None;
                            if let Some(item) = popped {
                                broadcast_queue_sync(&tail_state).await;
                                let _ = tail_state.tx.send(
                                    json!({
                                        "type": "queued_dispatched",
                                        "id": item.id,
                                        "text": item.text,
                                    })
                                    .to_string(),
                                );
                                let _ = dispatch_prompt_now(&tail_state, item.id, item.text).await;
                            }
                        }
                    }
                } else {
                    idle_since_ms = None;
                }
            }

            // Poll active .conversation.json (mtime, size) every ~1.2s so phone catches up on LM Studio flushes
            if tick % 26 == 0
                && let Some((_, conv_path)) = resolve_active_session_file(
                    &tail_state.data_dir,
                    tail_state.session_override.as_deref(),
                )
                && let Ok(meta) = std::fs::metadata(&conv_path)
            {
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let sig = (mtime_ms, meta.len());
                if last_conv_sig != (0, 0) && sig != last_conv_sig {
                    let _ = tail_state.tx.send(json!({ "type": "state_sync" }).to_string());
                }
                last_conv_sig = sig;
            }
        }
    });

    let app = build_router(state.clone());
    let shutdown_notify = state.shutdown_notify.clone();

    eprintln!("Colo Remote listening on {base_url}");
    let server = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        tokio::select! {
            _ = shutdown_notify.notified() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    });

    let _ = server.await;

    tailer.abort();
    if let Some(h) = state.active_direct_task.lock().await.take() {
        h.abort();
    }
    if let Some(mut tc) = tunnel_child {
        let _ = tc.kill().await;
    }
    if let Some(mut caf) = caffeinate_child.take() {
        let _ = caf.kill().await;
    }
    write_remote_state_snapshot(&state, false).await;
    let _ = std::fs::remove_file(inbox_file(&state.data_dir));
    let _ = std::fs::remove_file(cancel_file(&state.data_dir));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;

    fn make_test_state(tmp_dir: PathBuf) -> RemoteAppState {
        let (tx, _) = broadcast::channel::<String>(16);
        RemoteAppState {
            data_dir: tmp_dir,
            transport: RemoteTransport::Lan,
            mode: RemoteMode::Hybrid,
            keep_awake: false,
            port: 0,
            base_url: "http://127.0.0.1:0".into(),
            lms_base_url: "http://127.0.0.1:1234/v1".into(),
            lms_api_key: None,
            session_override: None,
            auth: Arc::new(Mutex::new(RemoteAuthState::new(120))),
            tx,
            recent_msg_ids: Arc::new(Mutex::new(VecDeque::new())),
            last_turn_start_ms: Arc::new(Mutex::new(0)),
            active_turn: Arc::new(Mutex::new(ActiveTurnBuffer::default())),
            active_direct_task: Arc::new(Mutex::new(None)),
            queued_messages: Arc::new(Mutex::new(VecDeque::new())),
            queue_paused: Arc::new(Mutex::new(false)),
            pending_send_now_id: Arc::new(Mutex::new(None)),
            last_dispatch_ms: Arc::new(Mutex::new(0)),
            shutdown_notify: Arc::new(Notify::new()),
            disable_dispatch_for_test: true,
        }
    }

    async fn call_app(app: &Router, req: Request<Body>) -> Response {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.clone();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let method = req.method().clone();
        let uri = req.uri().to_string();
        let headers = req.headers().clone();
        let bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let mut rb = client.request(
            reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap(),
            format!("http://{addr}{uri}"),
        );
        for (k, v) in headers.iter() {
            rb = rb.header(k.as_str(), v.as_bytes());
        }
        let resp = rb.body(bytes.to_vec()).send().await.unwrap();
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap();
        let mut out = Response::builder().status(status);
        for (k, v) in resp.headers().iter() {
            out = out.header(k.as_str(), v.as_bytes());
        }
        let body = resp.bytes().await.unwrap();
        srv.abort();
        out.body(Body::from(body)).unwrap()
    }

    #[tokio::test]
    async fn enforces_one_to_one_lock_and_idempotent_send() {
        let tmp = std::env::temp_dir().join(format!("sh-remote-srv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let state = make_test_state(tmp.clone());
        let tok = state.auth.lock().await.pairing_token.clone().unwrap();
        let app = build_router(state);

        // Unauthenticated state rejected (401)
        let r_unauth = call_app(
            &app,
            Request::builder().uri("/api/state").body(Body::empty()).unwrap(),
        )
        .await;
        assert_eq!(r_unauth.status(), StatusCode::UNAUTHORIZED);

        // First phone pairs cleanly
        let r_pair1 = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/pair")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::USER_AGENT, "iPhone Safari")
                .body(Body::from(json!({ "token": tok }).to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(r_pair1.status(), StatusCode::OK);
        let set_cookie = r_pair1
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Second phone rejected (403)
        let r_pair2 = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/pair")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "token": tok }).to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(r_pair2.status(), StatusCode::FORBIDDEN);

        // Idempotent send deduplicates repeated client_msg_id
        let payload = json!({ "text": "hello", "client_msg_id": "msg-abc-1" }).to_string();
        let r_s1 = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/send")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &set_cookie)
                .body(Body::from(payload.clone()))
                .unwrap(),
        )
        .await;
        assert_eq!(r_s1.status(), StatusCode::OK);

        let r_s2 = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/send")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &set_cookie)
                .body(Body::from(payload))
                .unwrap(),
        )
        .await;
        let b2 = axum::body::to_bytes(r_s2.into_body(), 4096).await.unwrap();
        let j2: Value = serde_json::from_slice(&b2).unwrap();
        assert_eq!(j2["dedup"], true);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn queues_messages_while_busy_and_supports_delete_and_send_now() {
        let tmp = std::env::temp_dir().join(format!("sh-remote-qtest-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let state = make_test_state(tmp.clone());
        let tok = state.auth.lock().await.pairing_token.clone();
        let app = build_router(state.clone());

        let r_pair = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/pair")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "token": tok }).to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(r_pair.status(), StatusCode::OK);
        let set_cookie = r_pair
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Mark model busy
        state.active_turn.lock().await.active = true;

        // First message while busy queues instead of dispatching
        let r1 = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/send")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &set_cookie)
                .body(Body::from(json!({ "text": "first queued", "client_msg_id": "q-1" }).to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(r1.status(), StatusCode::OK);
        let b1 = axum::body::to_bytes(r1.into_body(), 4096).await.unwrap();
        let j1: Value = serde_json::from_slice(&b1).unwrap();
        assert_eq!(j1["queued"], true);
        assert_eq!(j1["queuedMessages"].as_array().unwrap().len(), 1);

        // Second message also queues
        let r2 = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/send")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &set_cookie)
                .body(Body::from(json!({ "text": "second queued", "client_msg_id": "q-2" }).to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(r2.status(), StatusCode::OK);
        let b2 = axum::body::to_bytes(r2.into_body(), 4096).await.unwrap();
        let j2: Value = serde_json::from_slice(&b2).unwrap();
        assert_eq!(j2["queued"], true);
        assert_eq!(j2["queuedMessages"].as_array().unwrap().len(), 2);

        // GET /api/state exposes both queued messages
        let r_st = call_app(
            &app,
            Request::builder()
                .method("GET")
                .uri("/api/state")
                .header(header::COOKIE, &set_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(r_st.status(), StatusCode::OK);
        let bst = axum::body::to_bytes(r_st.into_body(), usize::MAX).await.unwrap();
        let jst: Value = serde_json::from_slice(&bst).unwrap();
        assert_eq!(jst["queuedMessages"].as_array().unwrap().len(), 2);

        // DELETE second message
        let r_del = call_app(
            &app,
            Request::builder()
                .method("DELETE")
                .uri("/api/queue/q-2")
                .header(header::COOKIE, &set_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(r_del.status(), StatusCode::OK);
        let bdel = axum::body::to_bytes(r_del.into_body(), 4096).await.unwrap();
        let jdel: Value = serde_json::from_slice(&bdel).unwrap();
        assert_eq!(jdel["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(jdel["queuedMessages"][0]["id"], "q-1");

        // Clear busy state and send first message now
        state.active_turn.lock().await.active = false;
        let r_sn = call_app(
            &app,
            Request::builder()
                .method("POST")
                .uri("/api/queue/q-1/send")
                .header(header::COOKIE, &set_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(r_sn.status(), StatusCode::OK);
        let bsn = axum::body::to_bytes(r_sn.into_body(), 4096).await.unwrap();
        let jsn: Value = serde_json::from_slice(&bsn).unwrap();
        assert_eq!(jsn["dispatched"], true);
        assert_eq!(jsn["queuedMessages"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_ngrok_url_and_transport() {
        let line = r#"{"lvl":"info","msg":"started tunnel","url":"https://curious-unbenumbed-rex.ngrok-free.dev"}"#;
        assert_eq!(
            extract_ngrok_https_url(line).as_deref(),
            Some("https://curious-unbenumbed-rex.ngrok-free.dev")
        );
        assert_eq!(RemoteTransport::from_str_lossy("ngrok"), RemoteTransport::Ngrok);
        assert_eq!(RemoteTransport::Ngrok.as_str(), "ngrok");
    }

    #[test]
    fn normalizes_stale_active_hud_to_idle() {
        let now = Utc::now().timestamp_millis();
        let stale = json!({
            "state": "tool",
            "activeTool": "sh_exec",
            "statusLine": "✓ 'sh_exec' finished (0.4s)",
            "updatedAtMs": now - 300_000,
        });
        let out_stale = normalize_hud_freshness(stale, false);
        assert_eq!(out_stale["state"], "idle");
        assert!(out_stale["activeTool"].is_null());

        let fresh = json!({
            "state": "prefilling",
            "statusLine": "Prefilling 37%",
            "updatedAtMs": now - 5_000,
        });
        let out_fresh = normalize_hud_freshness(fresh, false);
        assert_eq!(out_fresh["state"], "prefilling");
    }
}
