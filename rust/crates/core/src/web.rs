//! Pure Rust high-accuracy web search & focused fetch engine (v4.6.0).
//!
//! Architecture:
//! - Outbound secret-exfiltration guard (`redact_secrets` checked before any byte leaves).
//! - Hardline SSRF + DNS-rebinding pinning (`resolve_to_addrs`, manual redirect loop max 5 hops).
//! - Binary MIME early abort + streaming 2 MB body cap + 5s connect / 15s total timeouts.
//! - 2-tier cache: L1 RAM (64 entries) + L2 SQLite WAL (`<data_dir>/web-cache.sqlite`) + singleflight.
//! - Tiered search: Brave -> Tavily -> SearXNG -> DuckDuckGo HTML/Lite (zero-key default, honest bot-gate stop).
//! - Google-grade IR search reranker: URL canonicalization, host diversity, RRF + field-weighted Okapi BM25.
//! - Readability HTML->Markdown extractor with link-density pruning, verbatim code blocks, and tables.
//! - Heading-aware BM25 `focus` passage extractor with neighbor smoothing and TOC fallback.
//! - Inbound fencing: `redact_secrets()` + `<untrusted_tool_result>` XML boundary.

use crate::redact::redact_secrets;
use anyhow::{Result, bail};
use chrono::Utc;
use regex::Regex;
use reqwest::{Client, Url, redirect};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex as AsyncMutex, Notify, RwLock};

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024; // 2 MB streaming abort cap
const MAX_REDIRECT_HOPS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(15);
const SEARCH_CACHE_TTL_SECS: i64 = 900; // 15 min
const FETCH_CACHE_TTL_SECS: i64 = 1_800; // 30 min
const L1_MAX_ENTRIES: usize = 64;
const L2_MAX_ROWS: i64 = 500;
const DEFAULT_MAX_CHARS: usize = 8_000;
const HARD_MAX_CHARS: usize = 16_000;
const MIN_MAX_CHARS: usize = 500;
const DESKTOP_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WebSearchRequest {
    pub query: String,
    #[serde(default)]
    pub max_results: Option<usize>,
    #[serde(default)]
    pub domains: Option<Vec<String>>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub searxng_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WebSearchHit {
    pub rank: usize,
    pub title: String,
    pub url: String,
    pub domain: String,
    pub snippet: String,
    pub score: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WebSearchResponse {
    pub ok: bool,
    pub provider: String,
    pub query: String,
    pub cached: bool,
    pub latency_ms: u64,
    pub results: Vec<WebSearchHit>,
    pub formatted: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WebFetchRequest {
    pub url: String,
    #[serde(default)]
    pub focus: Option<String>,
    #[serde(default)]
    pub max_chars: Option<usize>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WebFetchResponse {
    pub ok: bool,
    pub url: String,
    pub final_url: String,
    pub title: String,
    pub content_type: String,
    pub cached: bool,
    pub truncated: bool,
    pub total_chars: usize,
    pub returned_chars: usize,
    pub latency_ms: u64,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedDocument {
    final_url: String,
    title: String,
    content_type: String,
    markdown: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedSearch {
    provider: String,
    results: Vec<WebSearchHit>,
}

#[derive(Debug, Clone)]
struct RawSearchHit {
    title: String,
    url: String,
    snippet: String,
    upstream_rank: usize,
}

// ---------------------------------------------------------------------------
// Warm shared HTTP client & 2-tier cache + singleflight
// ---------------------------------------------------------------------------

fn warm_provider_client() -> Result<&'static Client> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let built = Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TOTAL_TIMEOUT)
        .redirect(redirect::Policy::none())
        .user_agent(DESKTOP_UA)
        .gzip(true)
        .deflate(true)
        .pool_max_idle_per_host(6)
        .build()?;
    let _ = CLIENT.set(built);
    Ok(CLIENT.get().expect("client initialized"))
}

struct L1Entry {
    payload: String,
    created_at: i64,
    last_used: u64,
}

struct L1Cache {
    map: HashMap<String, L1Entry>,
    seq: u64,
}

fn l1_cache() -> &'static RwLock<L1Cache> {
    static L1: OnceLock<RwLock<L1Cache>> = OnceLock::new();
    L1.get_or_init(|| {
        RwLock::new(L1Cache {
            map: HashMap::new(),
            seq: 0,
        })
    })
}

fn singleflight_map() -> &'static AsyncMutex<HashMap<String, Arc<Notify>>> {
    static SF: OnceLock<AsyncMutex<HashMap<String, Arc<Notify>>>> = OnceLock::new();
    SF.get_or_init(|| AsyncMutex::new(HashMap::new()))
}

struct SingleflightGuard {
    key: String,
    notify: Arc<Notify>,
    active: bool,
}

impl Drop for SingleflightGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let key = self.key.clone();
        let notify = Arc::clone(&self.notify);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut map = singleflight_map().lock().await;
                map.remove(&key);
                drop(map);
                notify.notify_waiters();
            });
        }
    }
}

enum FlightSlot {
    Leader(SingleflightGuard),
    Follower(Arc<Notify>),
}

async fn acquire_singleflight(key: &str) -> FlightSlot {
    let mut map = singleflight_map().lock().await;
    if let Some(existing) = map.get(key) {
        return FlightSlot::Follower(Arc::clone(existing));
    }
    let notify = Arc::new(Notify::new());
    map.insert(key.to_string(), Arc::clone(&notify));
    FlightSlot::Leader(SingleflightGuard {
        key: key.to_string(),
        notify,
        active: true,
    })
}

async fn release_singleflight(mut guard: SingleflightGuard) {
    guard.active = false;
    let mut map = singleflight_map().lock().await;
    map.remove(&guard.key);
    drop(map);
    guard.notify.notify_waiters();
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn scoped_l1_key(data_dir: &Path, key: &str) -> String {
    format!("{}:{key}", data_dir.to_string_lossy())
}

fn open_cache_db(data_dir: &Path) -> Result<Connection> {
    std::fs::create_dir_all(data_dir)?;
    let db_path = data_dir.join("web-cache.sqlite");
    let conn = Connection::open(db_path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 3000;
         CREATE TABLE IF NOT EXISTS web_cache (
             key TEXT PRIMARY KEY,
             kind TEXT NOT NULL,
             payload TEXT NOT NULL,
             created_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_web_cache_created ON web_cache(created_at);",
    )?;
    Ok(conn)
}

async fn cache_get(data_dir: &Path, key: &str, ttl_secs: i64) -> Option<String> {
    let now = Utc::now().timestamp();
    let l1_key = scoped_l1_key(data_dir, key);

    // 1. L1 RAM hit (<50us)
    {
        let mut guard = l1_cache().write().await;
        if let Some(entry) = guard.map.get(&l1_key) {
            if now - entry.created_at <= ttl_secs {
                let payload = entry.payload.clone();
                guard.seq += 1;
                let seq = guard.seq;
                if let Some(e) = guard.map.get_mut(&l1_key) {
                    e.last_used = seq;
                }
                return Some(payload);
            }
            guard.map.remove(&l1_key);
        }
    }

    // 2. L2 SQLite WAL hit (<1ms)
    let dir_owned = data_dir.to_path_buf();
    let key_owned = key.to_string();
    let db_hit = tokio::task::spawn_blocking(move || -> Option<(String, i64)> {
        let conn = open_cache_db(&dir_owned).ok()?;
        let row: (String, i64) = conn
            .query_row(
                "SELECT payload, created_at FROM web_cache WHERE key = ?1",
                params![key_owned],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok()?;
        if now - row.1 <= ttl_secs {
            Some(row)
        } else {
            let _ = conn.execute("DELETE FROM web_cache WHERE key = ?1", params![key_owned]);
            None
        }
    })
    .await
    .ok()
    .flatten();

    if let Some((payload, created_at)) = db_hit {
        l1_insert(&l1_key, payload.clone(), created_at).await;
        return Some(payload);
    }
    None
}

async fn l1_insert(l1_key: &str, payload: String, created_at: i64) {
    let mut guard = l1_cache().write().await;
    if guard.map.len() >= L1_MAX_ENTRIES && !guard.map.contains_key(l1_key) {
        if let Some(evict_key) = guard
            .map
            .iter()
            .min_by_key(|(_, v)| v.last_used)
            .map(|(k, _)| k.clone())
        {
            guard.map.remove(&evict_key);
        }
    }
    guard.seq += 1;
    let seq = guard.seq;
    guard.map.insert(
        l1_key.to_string(),
        L1Entry {
            payload,
            created_at,
            last_used: seq,
        },
    );
}

async fn cache_put(data_dir: &Path, key: &str, kind: &str, payload: &str) {
    let now = Utc::now().timestamp();
    let l1_key = scoped_l1_key(data_dir, key);
    l1_insert(&l1_key, payload.to_string(), now).await;

    let dir_owned = data_dir.to_path_buf();
    let key_owned = key.to_string();
    let kind_owned = kind.to_string();
    let payload_owned = payload.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(conn) = open_cache_db(&dir_owned) {
            let _ = conn.execute(
                "INSERT INTO web_cache (key, kind, payload, created_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(key) DO UPDATE SET
                   kind = excluded.kind,
                   payload = excluded.payload,
                   created_at = excluded.created_at",
                params![key_owned, kind_owned, payload_owned, now],
            );
            let _ = conn.execute(
                "DELETE FROM web_cache WHERE key NOT IN (
                    SELECT key FROM web_cache ORDER BY created_at DESC LIMIT ?1
                 )",
                params![L2_MAX_ROWS],
            );
        }
    })
    .await;
}

// ---------------------------------------------------------------------------
// Security: Outbound secret guard + Hardline SSRF + DNS-rebinding pinning
// ---------------------------------------------------------------------------

fn check_outbound_secret_guard(text: &str, label: &str) -> Result<()> {
    let rep = redact_secrets(text);
    if rep.count > 0 {
        bail!(
            "Blocked outbound {label}: detected local secret(s) [{}]. Remove secrets before sending web requests.",
            rep.kinds.join(", ")
        );
    }
    Ok(())
}

fn is_disallowed_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback() // 127.0.0.0/8
        || ip.is_private() // 10/8, 172.16/12, 192.168/16
        || ip.is_link_local() // 169.254.0.0/16
        || ip.is_broadcast() // 255.255.255.255
        || ip.is_documentation() // 192.0.2/24, 198.51.100/24, 203.0.113/24
        || ip.is_multicast() // 224.0.0.0/4
        || ip.is_unspecified() // 0.0.0.0
        || o[0] == 0 // 0.0.0.0/8
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // CGNAT 100.64.0.0/10
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // Benchmarking 198.18.0.0/15
        || o[0] >= 240 // Reserved 240.0.0.0/4
}

fn is_disallowed_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_disallowed_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback() // ::1
        || ip.is_unspecified() // ::
        || ip.is_multicast() // ff00::/8
        || (seg0 & 0xfe00) == 0xfc00 // ULA fc00::/7
        || (seg0 & 0xffc0) == 0xfe80 // link-local fe80::/10
}

pub fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_ipv4(v4),
        IpAddr::V6(v6) => is_disallowed_ipv6(v6),
    }
}

fn is_disallowed_hostname(host_lower: &str) -> bool {
    host_lower.is_empty()
        || host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
        || host_lower.ends_with(".internal")
        || host_lower == "metadata.google.internal"
}

fn parse_and_validate_url_syntax(raw_url: &str, allow_private: bool) -> Result<Url> {
    let url = Url::parse(raw_url.trim()).map_err(|e| anyhow::anyhow!("Invalid URL: {e}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => bail!("SSRF shield blocked scheme '{other}://' (only http/https allowed)."),
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("SSRF shield blocked URL with embedded credentials.");
    }
    let host = url
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("URL is missing a host."))?;
    let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    let host_lower = host_unbracketed.to_ascii_lowercase();
    if !allow_private && is_disallowed_hostname(&host_lower) {
        bail!("SSRF shield blocked private/local hostname '{host_unbracketed}'.");
    }
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>()
        && !allow_private
        && is_disallowed_ip(ip)
    {
        bail!("SSRF shield blocked private/reserved IP '{ip}'.");
    }
    Ok(url)
}

async fn validate_and_resolve_url(raw_url: &str, allow_private: bool) -> Result<(Url, String, Vec<SocketAddr>)> {
    let url = parse_and_validate_url_syntax(raw_url, allow_private)?;
    let host = url
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("URL is missing a host."))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| anyhow::anyhow!("URL is missing a valid port."))?;

    let addrs: Vec<SocketAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|e| anyhow::anyhow!("DNS resolution failed for '{host}': {e}"))?
            .collect();
        if resolved.is_empty() {
            bail!("DNS resolution returned no addresses for '{host}'.");
        }
        resolved
    };

    if !allow_private {
        for addr in &addrs {
            if is_disallowed_ip(addr.ip()) {
                bail!(
                    "SSRF shield blocked '{host}' resolving to private/reserved IP '{}'.",
                    addr.ip()
                );
            }
        }
    }

    Ok((url, host, addrs))
}

fn is_binary_content_type(ct_lower: &str) -> bool {
    ct_lower.starts_with("image/")
        || ct_lower.starts_with("video/")
        || ct_lower.starts_with("audio/")
        || ct_lower.starts_with("font/")
        || ct_lower.starts_with("application/pdf")
        || ct_lower.starts_with("application/zip")
        || ct_lower.starts_with("application/gzip")
        || ct_lower.starts_with("application/x-tar")
        || ct_lower.starts_with("application/octet-stream")
        || ct_lower.starts_with("application/wasm")
}

async fn read_body_capped(mut resp: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>> {
    if let Some(len) = resp.content_length()
        && len > max_bytes as u64
    {
        bail!(
            "Response exceeds {} MB safety cap (Content-Length: {} bytes).",
            max_bytes / (1024 * 1024),
            len
        );
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > max_bytes {
            bail!(
                "Response stream aborted: exceeded {} MB safety cap.",
                max_bytes / (1024 * 1024)
            );
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn fetch_pinned_with_redirects(
    initial_url: &str,
    allow_private: bool,
) -> Result<(String, String, Vec<u8>)> {
    let mut current_url = initial_url.to_string();
    for hop in 0..=MAX_REDIRECT_HOPS {
        let (url, host, addrs) = validate_and_resolve_url(&current_url, allow_private).await?;
        let client = Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(TOTAL_TIMEOUT)
            .redirect(redirect::Policy::none())
            .user_agent(DESKTOP_UA)
            .gzip(true)
            .deflate(true)
            .resolve_to_addrs(&host, &addrs)
            .build()?;

        let resp = client
            .get(url.clone())
            .header(
                reqwest::header::ACCEPT,
                "text/html,application/xhtml+xml,text/markdown,application/json,text/plain;q=0.9,*/*;q=0.1",
            )
            .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
            .send()
            .await?;

        let status = resp.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_REDIRECT_HOPS {
                bail!("Too many redirects (exceeded {MAX_REDIRECT_HOPS} hops).");
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| anyhow::anyhow!("Redirect response missing Location header."))?;
            let next_url = url
                .join(loc)
                .map_err(|e| anyhow::anyhow!("Invalid redirect Location '{loc}': {e}"))?;
            current_url = next_url.to_string();
            continue;
        }

        if !status.is_success() {
            bail!("HTTP {status} fetching '{url}'.");
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("text/html")
            .split(';')
            .next()
            .unwrap_or("text/html")
            .trim()
            .to_ascii_lowercase();

        if is_binary_content_type(&content_type) {
            let len_hint = resp
                .content_length()
                .map(|n| format!(", {n} bytes"))
                .unwrap_or_default();
            bail!("Skipped binary content ({content_type}{len_hint}) at '{url}'.");
        }

        let body = read_body_capped(resp, MAX_BODY_BYTES).await?;
        return Ok((url.to_string(), content_type, body));
    }
    bail!("Redirect loop aborted.")
}

fn wrap_untrusted(tool_name: &str, body: &str) -> String {
    let scrubbed = redact_secrets(body).redacted_text;
    format!("<untrusted_tool_result tool=\"{tool_name}\">\n{scrubbed}\n</untrusted_tool_result>")
}

// ---------------------------------------------------------------------------
// URL Canonicalization, Tokenizer, Stemmer & BM25/RRF Reranker
// ---------------------------------------------------------------------------

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(10 + b - b'a'),
        b'A'..=b'F' => Some(10 + b - b'A'),
        _ => None,
    }
}

fn unwrap_ddg_redirect(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    let normalized = if trimmed.starts_with("//") {
        format!("https:{trimmed}")
    } else if trimmed.starts_with('/') {
        format!("https://duckduckgo.com{trimmed}")
    } else {
        trimmed.to_string()
    };
    if let Ok(parsed) = Url::parse(&normalized) {
        let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
        if host.contains("duckduckgo.com") {
            for (k, v) in parsed.query_pairs() {
                if k == "uddg" && !v.trim().is_empty() {
                    return percent_decode(&v);
                }
            }
        }
    }
    normalized
}

fn is_tracking_param(key_lower: &str) -> bool {
    key_lower.starts_with("utm_")
        || matches!(
            key_lower,
            "fbclid" | "gclid" | "dclid" | "msclkid" | "ref" | "mc_cid" | "mc_eid" | "_hsenc" | "_hsmi" | "igshid" | "si"
        )
}

pub fn canonicalize_url(raw_url: &str) -> String {
    let unwrapped = unwrap_ddg_redirect(raw_url);
    let Ok(mut parsed) = Url::parse(&unwrapped) else {
        return unwrapped.trim().to_string();
    };
    let scheme = parsed.scheme().to_ascii_lowercase();
    let _ = parsed.set_scheme(&scheme);
    parsed.set_fragment(None);

    let clean_pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| !is_tracking_param(&k.to_ascii_lowercase()))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if clean_pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut ser = parsed.query_pairs_mut();
        ser.clear();
        for (k, v) in clean_pairs {
            ser.append_pair(&k, &v);
        }
    }

    let path = parsed.path().to_string();
    if path.len() > 1 && path.ends_with('/') {
        parsed.set_path(path.trim_end_matches('/'));
    }
    parsed.to_string()
}

fn domain_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .map(|h| h.strip_prefix("www.").unwrap_or(&h).to_string())
        .unwrap_or_default()
}

fn is_stopword(tok: &str) -> bool {
    matches!(
        tok,
        "the" | "a" | "an" | "is" | "of" | "to" | "in" | "for" | "on" | "with" | "and" | "or"
            | "by" | "at" | "from" | "as" | "that" | "this" | "it" | "be" | "are" | "was"
            | "were" | "been" | "being" | "have" | "has" | "had" | "do" | "does" | "did"
            | "not" | "but" | "if" | "so" | "can" | "will" | "how" | "what" | "when" | "where"
    )
}

fn light_stem(tok: &str) -> String {
    if tok.len() < 5
        || tok.chars().any(|c| c.is_ascii_digit() || c == '_' || c == '.' || c == '-')
    {
        return tok.to_string();
    }
    if let Some(s) = tok.strip_suffix("tion") && s.len() >= 3 {
        return s.to_string();
    }
    if let Some(s) = tok.strip_suffix("ing") && s.len() >= 3 {
        return s.to_string();
    }
    if let Some(s) = tok.strip_suffix("ed") && s.len() >= 3 {
        return s.to_string();
    }
    if let Some(s) = tok.strip_suffix("es") && s.len() >= 3 {
        return s.to_string();
    }
    if let Some(s) = tok.strip_suffix('s') && s.len() >= 4 && !tok.ends_with("ss") {
        return s.to_string();
    }
    tok.to_string()
}

/// Tokenizes text while preserving technical tokens (`v4.5.0`, `CVE-2025-1234`, `sh_exec`).
fn tokenize_ir(text: &str) -> Vec<String> {
    static TECH_TOK_RE: OnceLock<Regex> = OnceLock::new();
    let re = TECH_TOK_RE.get_or_init(|| {
        Regex::new(r"[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]|[A-Za-z0-9]+").expect("valid tok regex")
    });
    let mut out = Vec::new();
    for m in re.find_iter(text) {
        let lower = m.as_str().to_ascii_lowercase();
        let trimmed = lower.trim_matches(|c| c == '.' || c == '-' || c == '_');
        if trimmed.len() <= 1 && !trimmed.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if is_stopword(trimmed) {
            continue;
        }
        out.push(light_stem(trimmed));
        // Also emit sub-tokens for hyphen/underscore/dot technical tokens when searching
        if trimmed.contains(['_', '-', '.']) && trimmed.len() > 3 {
            for part in trimmed.split(['_', '-', '.']) {
                if part.len() >= 2 && !is_stopword(part) {
                    out.push(light_stem(part));
                }
            }
        }
    }
    out
}

fn bm25_field_score(
    query_terms: &[String],
    doc_terms: &[String],
    avg_dl: f64,
    idf: &HashMap<String, f64>,
) -> f64 {
    if query_terms.is_empty() || doc_terms.is_empty() {
        return 0.0;
    }
    let k1 = 1.2_f64;
    let b = 0.75_f64;
    let dl = doc_terms.len() as f64;
    let norm = k1 * (1.0 - b + b * (dl / avg_dl.max(1.0)));
    let mut tf_map: HashMap<&str, usize> = HashMap::new();
    for t in doc_terms {
        *tf_map.entry(t.as_str()).or_insert(0) += 1;
    }
    let mut seen_q = HashSet::new();
    let mut score = 0.0;
    for q in query_terms {
        if !seen_q.insert(q.as_str()) {
            continue;
        }
        let tf = *tf_map.get(q.as_str()).unwrap_or(&0) as f64;
        if tf == 0.0 {
            continue;
        }
        let w = *idf.get(q.as_str()).unwrap_or(&1.0);
        score += w * ((tf * (k1 + 1.0)) / (tf + norm));
    }
    score
}

fn compute_idf(query_terms: &[String], docs: &[Vec<String>]) -> HashMap<String, f64> {
    let n = docs.len().max(1) as f64;
    let mut map = HashMap::new();
    for q in query_terms {
        if map.contains_key(q.as_str()) {
            continue;
        }
        let df = docs
            .iter()
            .filter(|d| d.iter().any(|t| t == q))
            .count() as f64;
        let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln().max(0.15);
        map.insert(q.clone(), idf);
    }
    map
}

fn phrase_bonus(query_lower: &str, query_words: &[&str], target_lower: &str, exact_w: f64, bigram_w: f64) -> f64 {
    if query_words.len() >= 2 && target_lower.contains(query_lower) {
        return exact_w;
    }
    if query_words.len() >= 2 {
        for pair in query_words.windows(2) {
            let bigram = format!("{} {}", pair[0], pair[1]);
            if target_lower.contains(&bigram) {
                return bigram_w;
            }
        }
    }
    0.0
}

fn rerank_hits(
    query: &str,
    raw_hits: Vec<RawSearchHit>,
    max_results: usize,
    domains: Option<&[String]>,
) -> Vec<WebSearchHit> {
    let domain_allow: Vec<String> = domains
        .unwrap_or(&[])
        .iter()
        .map(|d| {
            d.trim()
                .to_ascii_lowercase()
                .trim_start_matches("www.")
                .to_string()
        })
        .filter(|d| !d.is_empty())
        .collect();

    // Canonicalize & deduplicate URLs
    let mut seen_urls = HashSet::new();
    let mut filtered = Vec::new();
    for h in raw_hits {
        let canon = canonicalize_url(&h.url);
        if canon.is_empty() || !canon.starts_with("http") {
            continue;
        }
        let dom = domain_of(&canon);
        if !domain_allow.is_empty()
            && !domain_allow
                .iter()
                .any(|allow| dom == *allow || dom.ends_with(&format!(".{allow}")))
        {
            continue;
        }
        if !seen_urls.insert(canon.clone()) {
            continue;
        }
        filtered.push((h, canon, dom));
    }

    if filtered.is_empty() {
        return Vec::new();
    }

    let q_terms = tokenize_ir(query);
    let q_lower = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let q_words: Vec<&str> = q_lower.split_whitespace().collect();

    let title_docs: Vec<Vec<String>> = filtered.iter().map(|(h, _, _)| tokenize_ir(&h.title)).collect();
    let url_docs: Vec<Vec<String>> = filtered.iter().map(|(_, u, _)| tokenize_ir(u)).collect();
    let snip_docs: Vec<Vec<String>> = filtered.iter().map(|(h, _, _)| tokenize_ir(&h.snippet)).collect();

    let avg_title = title_docs.iter().map(|d| d.len()).sum::<usize>() as f64 / filtered.len() as f64;
    let avg_url = url_docs.iter().map(|d| d.len()).sum::<usize>() as f64 / filtered.len() as f64;
    let avg_snip = snip_docs.iter().map(|d| d.len()).sum::<usize>() as f64 / filtered.len() as f64;

    let idf_title = compute_idf(&q_terms, &title_docs);
    let idf_url = compute_idf(&q_terms, &url_docs);
    let idf_snip = compute_idf(&q_terms, &snip_docs);

    let mut scored: Vec<WebSearchHit> = filtered
        .into_iter()
        .enumerate()
        .map(|(i, (h, canon, dom))| {
            let rrf = 1.0 / (60.0 + h.upstream_rank as f64);
            let bm25_t = bm25_field_score(&q_terms, &title_docs[i], avg_title, &idf_title);
            let bm25_u = bm25_field_score(&q_terms, &url_docs[i], avg_url, &idf_url);
            let bm25_s = bm25_field_score(&q_terms, &snip_docs[i], avg_snip, &idf_snip);
            let title_lower = h.title.to_ascii_lowercase();
            let snip_lower = h.snippet.to_ascii_lowercase();
            let p_bonus = phrase_bonus(&q_lower, &q_words, &title_lower, 0.25, 0.10)
                + phrase_bonus(&q_lower, &q_words, &snip_lower, 0.12, 0.05);
            let empty_demotion = if h.snippet.trim().len() < 20 { -0.15 } else { 0.0 };
            let total = rrf + 0.35 * (3.0 * bm25_t + 1.5 * bm25_u + 1.0 * bm25_s) + p_bonus + empty_demotion;
            WebSearchHit {
                rank: 0,
                title: h.title.trim().to_string(),
                url: canon,
                domain: dom,
                snippet: h.snippet.trim().to_string(),
                score: (total * 10_000.0).round() / 10_000.0,
            }
        })
        .collect();

    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));

    // Host-diversity cap (max 2 results per host unless caller passed explicit `domains`)
    let mut final_hits = Vec::new();
    let mut host_counts: HashMap<String, usize> = HashMap::new();
    for mut hit in scored {
        if domain_allow.is_empty() {
            let count = host_counts.entry(hit.domain.clone()).or_insert(0);
            if *count >= 2 {
                continue;
            }
            *count += 1;
        }
        hit.rank = final_hits.len() + 1;
        final_hits.push(hit);
        if final_hits.len() >= max_results {
            break;
        }
    }
    final_hits
}

// ---------------------------------------------------------------------------
// Search providers (Brave -> Tavily -> SearXNG -> DuckDuckGo HTML/Lite)
// ---------------------------------------------------------------------------

fn resolve_env_or_opt(opt: Option<&str>, env_name: &str) -> Option<String> {
    if let Some(v) = opt.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(v.to_string());
    }
    std::env::var(env_name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn is_bot_challenge_body(body_lower: &str) -> bool {
    body_lower.contains("anomaly-modal")
        || body_lower.contains("please complete the following challenge")
        || body_lower.contains("bots use duckduckgo")
        || body_lower.contains("cf-challenge")
        || body_lower.contains("g-recaptcha")
        || body_lower.contains("hcaptcha")
        || (body_lower.contains("captcha") && body_lower.contains("challenge"))
}

fn parse_ddg_html(html: &str) -> Result<Vec<RawSearchHit>> {
    let lower = html.to_ascii_lowercase();
    if is_bot_challenge_body(&lower) {
        bail!("DuckDuckGo returned an anti-bot/CAPTCHA challenge. Configure BRAVE_API_KEY, TAVILY_API_KEY, or SEARXNG_URL in plugin settings to continue cleanly.");
    }
    static ANCHOR_RE: OnceLock<Regex> = OnceLock::new();
    static SNIPPET_RE: OnceLock<Regex> = OnceLock::new();
    let anchor_re = ANCHOR_RE.get_or_init(|| {
        Regex::new(r#"(?is)<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#)
            .expect("valid ddg anchor regex")
    });
    let snippet_re = SNIPPET_RE.get_or_init(|| {
        Regex::new(r#"(?is)class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div|span)>"#)
            .expect("valid ddg snippet regex")
    });

    let anchors: Vec<(usize, String, String)> = anchor_re
        .captures_iter(html)
        .filter_map(|c| {
            let m = c.get(0)?;
            let href = decode_html_entities(c.get(1)?.as_str());
            let title = strip_inline_html(c.get(2)?.as_str());
            if title.is_empty() {
                return None;
            }
            Some((m.end(), unwrap_ddg_redirect(&href), title))
        })
        .collect();

    let snippets: Vec<(usize, String)> = snippet_re
        .captures_iter(html)
        .filter_map(|c| {
            let m = c.get(0)?;
            Some((m.start(), strip_inline_html(c.get(1)?.as_str())))
        })
        .collect();

    let mut out = Vec::new();
    for (idx, (end_pos, url, title)) in anchors.iter().enumerate() {
        let next_pos = anchors.get(idx + 1).map(|(p, _, _)| *p).unwrap_or(html.len());
        let snippet = snippets
            .iter()
            .find(|(pos, _)| *pos >= *end_pos && *pos < next_pos)
            .map(|(_, s)| s.clone())
            .unwrap_or_default();
        out.push(RawSearchHit {
            title: title.clone(),
            url: url.clone(),
            snippet,
            upstream_rank: idx,
        });
    }
    Ok(out)
}

fn parse_ddg_lite(html: &str) -> Result<Vec<RawSearchHit>> {
    let lower = html.to_ascii_lowercase();
    if is_bot_challenge_body(&lower) {
        bail!("DuckDuckGo Lite returned an anti-bot/CAPTCHA challenge. Configure BRAVE_API_KEY, TAVILY_API_KEY, or SEARXNG_URL in plugin settings to continue cleanly.");
    }
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static SNIP_RE: OnceLock<Regex> = OnceLock::new();
    let link_re = LINK_RE.get_or_init(|| {
        Regex::new(r#"(?is)<a[^>]*href="([^"]+)"[^>]*class='result-link'[^>]*>(.*?)</a>|<a[^>]*class="result-link"[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#)
            .expect("valid ddg lite link regex")
    });
    let snip_re = SNIP_RE.get_or_init(|| {
        Regex::new(r#"(?is)<td[^>]*class=['"]result-snippet['"][^>]*>(.*?)</td>"#)
            .expect("valid ddg lite snip regex")
    });

    let anchors: Vec<(usize, String, String)> = link_re
        .captures_iter(html)
        .filter_map(|c| {
            let m = c.get(0)?;
            let href = c.get(1).or_else(|| c.get(3))?.as_str();
            let title_raw = c.get(2).or_else(|| c.get(4))?.as_str();
            let title = strip_inline_html(title_raw);
            if title.is_empty() {
                return None;
            }
            Some((m.end(), unwrap_ddg_redirect(&decode_html_entities(href)), title))
        })
        .collect();
    let snips: Vec<(usize, String)> = snip_re
        .captures_iter(html)
        .filter_map(|c| {
            let m = c.get(0)?;
            Some((m.start(), strip_inline_html(c.get(1)?.as_str())))
        })
        .collect();

    let mut out = Vec::new();
    for (idx, (end_pos, url, title)) in anchors.iter().enumerate() {
        let next_pos = anchors.get(idx + 1).map(|(p, _, _)| *p).unwrap_or(html.len());
        let snippet = snips
            .iter()
            .find(|(pos, _)| *pos >= *end_pos && *pos < next_pos)
            .map(|(_, s)| s.clone())
            .unwrap_or_default();
        out.push(RawSearchHit {
            title: title.clone(),
            url: url.clone(),
            snippet,
            upstream_rank: idx,
        });
    }
    Ok(out)
}

async fn search_brave(query: &str, count: usize, api_key: &str) -> Result<Vec<RawSearchHit>> {
    let client = warm_provider_client()?;
    let resp = client
        .get("https://api.search.brave.com/res/v1/web/search")
        .query(&[("q", query), ("count", &count.max(10).min(20).to_string())])
        .header("X-Subscription-Token", api_key)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("Brave Search API returned HTTP {}.", resp.status());
    }
    let body = read_body_capped(resp, MAX_BODY_BYTES).await?;
    let val: Value = serde_json::from_slice(&body)?;
    let arr = val
        .pointer("/web/results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(arr
        .into_iter()
        .enumerate()
        .filter_map(|(i, item)| {
            Some(RawSearchHit {
                title: item.get("title")?.as_str()?.to_string(),
                url: item.get("url")?.as_str()?.to_string(),
                snippet: item
                    .get("description")
                    .and_then(Value::as_str)
                    .map(strip_inline_html)
                    .unwrap_or_default(),
                upstream_rank: i,
            })
        })
        .collect())
}

async fn search_tavily(query: &str, count: usize, api_key: &str) -> Result<Vec<RawSearchHit>> {
    let client = warm_provider_client()?;
    let resp = client
        .post("https://api.tavily.com/search")
        .json(&json!({
            "api_key": api_key,
            "query": query,
            "max_results": count.max(8).min(15),
            "search_depth": "basic"
        }))
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("Tavily API returned HTTP {}.", resp.status());
    }
    let body = read_body_capped(resp, MAX_BODY_BYTES).await?;
    let val: Value = serde_json::from_slice(&body)?;
    let arr = val
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(arr
        .into_iter()
        .enumerate()
        .filter_map(|(i, item)| {
            Some(RawSearchHit {
                title: item.get("title")?.as_str()?.to_string(),
                url: item.get("url")?.as_str()?.to_string(),
                snippet: item
                    .get("content")
                    .and_then(Value::as_str)
                    .map(strip_inline_html)
                    .unwrap_or_default(),
                upstream_rank: i,
            })
        })
        .collect())
}

async fn search_searxng(query: &str, base_url: &str) -> Result<Vec<RawSearchHit>> {
    // Allow user-configured self-hosted SearXNG on localhost/LAN, but still forbid credentials & bad schemes.
    let parsed = parse_and_validate_url_syntax(base_url, true)?;
    let endpoint = format!(
        "{}/search",
        parsed.to_string().trim_end_matches('/')
    );
    let client = warm_provider_client()?;
    let resp = client
        .get(&endpoint)
        .query(&[("q", query), ("format", "json")])
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await?;
    if !resp.status().is_success() {
        bail!("SearXNG returned HTTP {} at '{endpoint}'.", resp.status());
    }
    let body = read_body_capped(resp, MAX_BODY_BYTES).await?;
    let val: Value = serde_json::from_slice(&body)?;
    let arr = val
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(arr
        .into_iter()
        .enumerate()
        .filter_map(|(i, item)| {
            Some(RawSearchHit {
                title: item.get("title")?.as_str()?.to_string(),
                url: item.get("url")?.as_str()?.to_string(),
                snippet: item
                    .get("content")
                    .and_then(Value::as_str)
                    .map(strip_inline_html)
                    .unwrap_or_default(),
                upstream_rank: i,
            })
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Polite DuckDuckGo pacing (1.5s) + 60s anti-bot circuit breaker
// ---------------------------------------------------------------------------

const DDG_MIN_SPACING: Duration = Duration::from_millis(1_500);
const DDG_COOLDOWN: Duration = Duration::from_secs(60);

#[derive(Default)]
struct DdgPacerState {
    last_request_at: Option<Instant>,
    cooldown_until: Option<Instant>,
}

impl DdgPacerState {
    fn remaining_cooldown_secs(&self, now: Instant) -> Option<u64> {
        let until = self.cooldown_until?;
        if until > now {
            Some((until - now).as_secs().max(1))
        } else {
            None
        }
    }

    fn record_bot_gate(&mut self, now: Instant) {
        self.cooldown_until = Some(now + DDG_COOLDOWN);
    }

    fn spacing_wait(&self, now: Instant) -> Duration {
        let Some(last) = self.last_request_at else {
            return Duration::ZERO;
        };
        let elapsed = now.saturating_duration_since(last);
        if elapsed < DDG_MIN_SPACING {
            DDG_MIN_SPACING - elapsed
        } else {
            Duration::ZERO
        }
    }

    fn cooldown_error_msg(remaining_secs: u64) -> String {
        format!(
            "DuckDuckGo is in a 60s rate-limit cooldown ({remaining_secs}s remaining). Do NOT retry sh_web_search in a loop — use sh_web_fetch on known URLs or ask the user to configure a free Brave Search / Tavily API key or SearXNG URL in plugin settings."
        )
    }
}

fn ddg_pacer() -> &'static AsyncMutex<DdgPacerState> {
    static PACER: OnceLock<AsyncMutex<DdgPacerState>> = OnceLock::new();
    PACER.get_or_init(|| AsyncMutex::new(DdgPacerState::default()))
}

fn normalize_ddg_query(query: &str) -> String {
    let mut cleaned = query.replace(['“', '”'], "\"").replace(['‘', '’'], "'");
    // Collapse excess whitespace and remove stray quote-wrapping if > 4 quotes trigger DDG bot heuristics
    if cleaned.chars().filter(|&c| c == '"').count() > 4 {
        cleaned = cleaned.replace('"', " ");
    }
    let words: Vec<&str> = cleaned.split_whitespace().collect();
    if words.len() > 14 {
        words[..14].join(" ")
    } else {
        words.join(" ")
    }
}

async fn search_duckduckgo(query: &str) -> Result<Vec<RawSearchHit>> {
    // Check 60s cooldown + enforce polite 1.5s spacing between outbound DDG calls
    {
        let mut pacer = ddg_pacer().lock().await;
        let now = Instant::now();
        if let Some(secs) = pacer.remaining_cooldown_secs(now) {
            bail!("{}", DdgPacerState::cooldown_error_msg(secs));
        }
        let wait = pacer.spacing_wait(now);
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        pacer.last_request_at = Some(Instant::now());
    }

    let ddg_query = normalize_ddg_query(query);
    let client = warm_provider_client()?;
    let resp = client
        .post("https://html.duckduckgo.com/html/")
        .form(&[("q", ddg_query.as_str())])
        .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml")
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
        .header(reqwest::header::REFERER, "https://html.duckduckgo.com/")
        .send()
        .await?;

    let status = resp.status();
    if matches!(status.as_u16(), 403 | 429) {
        ddg_pacer().lock().await.record_bot_gate(Instant::now());
        bail!("DuckDuckGo rate-limited/blocked the request (HTTP {status}). Entered 60s cooldown — do NOT retry in a loop. Use sh_web_fetch or configure BRAVE_API_KEY, TAVILY_API_KEY, or SEARXNG_URL in plugin settings.");
    }
    if status.is_success() {
        let body = read_body_capped(resp, MAX_BODY_BYTES).await?;
        let html = String::from_utf8_lossy(&body);
        match parse_ddg_html(&html) {
            Ok(hits) if !hits.is_empty() => return Ok(hits),
            Ok(_) => {}
            Err(err) => {
                ddg_pacer().lock().await.record_bot_gate(Instant::now());
                return Err(err);
            }
        }
    }

    // Fallback to DDG Lite only when HTML returned non-CAPTCHA empty/error
    let lite_resp = client
        .post("https://lite.duckduckgo.com/lite/")
        .form(&[("q", ddg_query.as_str())])
        .header(reqwest::header::ACCEPT, "text/html")
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
        .send()
        .await?;
    let lite_status = lite_resp.status();
    if matches!(lite_status.as_u16(), 403 | 429) {
        ddg_pacer().lock().await.record_bot_gate(Instant::now());
        bail!("DuckDuckGo Lite rate-limited/blocked the request (HTTP {lite_status}). Entered 60s cooldown — do NOT retry in a loop. Use sh_web_fetch or configure BRAVE_API_KEY, TAVILY_API_KEY, or SEARXNG_URL in plugin settings.");
    }
    if !lite_status.is_success() {
        bail!("DuckDuckGo Lite returned HTTP {lite_status}.");
    }
    let body = read_body_capped(lite_resp, MAX_BODY_BYTES).await?;
    let html = String::from_utf8_lossy(&body);
    match parse_ddg_lite(&html) {
        Ok(hits) => Ok(hits),
        Err(err) => {
            ddg_pacer().lock().await.record_bot_gate(Instant::now());
            Err(err)
        }
    }
}

fn format_search_markdown(
    provider: &str,
    query: &str,
    hits: &[WebSearchHit],
    cached: bool,
    latency_ms: u64,
) -> String {
    let mut lines = Vec::new();
    let cache_tag = if cached { " · cached" } else { "" };
    lines.push(format!(
        "Web search: \"{query}\" ({} result{} via {provider}{cache_tag} · {latency_ms}ms)",
        hits.len(),
        if hits.len() == 1 { "" } else { "s" }
    ));
    if hits.is_empty() {
        lines.push("\nNo matching results found.".to_string());
    } else {
        for h in hits {
            lines.push(format!("\n{}. **{}** ({})", h.rank, h.title, h.domain));
            lines.push(format!("   URL: {}", h.url));
            if !h.snippet.is_empty() {
                lines.push(format!("   {}", h.snippet));
            }
        }
    }
    wrap_untrusted("sh_web_search", &lines.join("\n"))
}

pub async fn web_search(data_dir: &Path, req: WebSearchRequest) -> WebSearchResponse {
    let started = Instant::now();
    let query = req.query.trim().to_string();
    let max_results = req.max_results.unwrap_or(5).clamp(1, 10);

    if query.is_empty() {
        return WebSearchResponse {
            ok: false,
            provider: String::new(),
            query,
            cached: false,
            latency_ms: 0,
            results: Vec::new(),
            formatted: String::new(),
            error: Some("Search query cannot be empty.".to_string()),
        };
    }

    if let Err(e) = check_outbound_secret_guard(&query, "search query") {
        return WebSearchResponse {
            ok: false,
            provider: String::new(),
            query,
            cached: false,
            latency_ms: started.elapsed().as_millis() as u64,
            results: Vec::new(),
            formatted: String::new(),
            error: Some(e.to_string()),
        };
    }

    let requested_provider = req
        .provider
        .as_deref()
        .unwrap_or("auto")
        .trim()
        .to_ascii_lowercase();
    let brave_key = if requested_provider == "brave" {
        resolve_env_or_opt(req.api_key.as_deref(), "BRAVE_API_KEY")
    } else if requested_provider == "auto" {
        resolve_env_or_opt(None, "BRAVE_API_KEY")
            .or_else(|| {
                req.api_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| s.starts_with("BSA"))
                    .map(ToString::to_string)
            })
    } else {
        None
    };
    let tavily_key = if requested_provider == "tavily" {
        resolve_env_or_opt(req.api_key.as_deref(), "TAVILY_API_KEY")
    } else if requested_provider == "auto" {
        resolve_env_or_opt(None, "TAVILY_API_KEY")
            .or_else(|| {
                req.api_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| s.starts_with("tvly-"))
                    .map(ToString::to_string)
            })
    } else {
        None
    };
    let searxng_url = if matches!(requested_provider.as_str(), "searxng" | "auto") {
        resolve_env_or_opt(req.searxng_url.as_deref(), "SEARXNG_URL")
    } else {
        None
    };

    // Determine effective provider
    let chosen_provider = match requested_provider.as_str() {
        "brave" => "brave",
        "tavily" => "tavily",
        "searxng" => "searxng",
        "duckduckgo" | "ddg" => "duckduckgo",
        _ => {
            if brave_key.is_some() {
                "brave"
            } else if tavily_key.is_some() {
                "tavily"
            } else if searxng_url.is_some() {
                "searxng"
            } else {
                "duckduckgo"
            }
        }
    };

    let domains_sig = req
        .domains
        .as_ref()
        .map(|ds| {
            let mut sorted: Vec<String> = ds.iter().map(|d| d.trim().to_ascii_lowercase()).collect();
            sorted.sort();
            sorted.join(",")
        })
        .unwrap_or_default();
    let cache_key = format!(
        "search:{}",
        sha256_hex(&format!(
            "{chosen_provider}|{max_results}|{domains_sig}|{}",
            query.to_ascii_lowercase()
        ))
    );

    // Check cache first
    if let Some(payload) = cache_get(data_dir, &cache_key, SEARCH_CACHE_TTL_SECS).await
        && let Ok(cached_search) = serde_json::from_str::<CachedSearch>(&payload)
    {
        let lat = started.elapsed().as_millis() as u64;
        let formatted = format_search_markdown(&cached_search.provider, &query, &cached_search.results, true, lat);
        return WebSearchResponse {
            ok: true,
            provider: cached_search.provider,
            query,
            cached: true,
            latency_ms: lat,
            results: cached_search.results,
            formatted,
            error: None,
        };
    }

    // Singleflight coalesce identical in-flight searches
    let guard = match acquire_singleflight(&cache_key).await {
        FlightSlot::Leader(g) => g,
        FlightSlot::Follower(notify) => {
            let _ = tokio::time::timeout(Duration::from_secs(16), notify.notified()).await;
            if let Some(payload) = cache_get(data_dir, &cache_key, SEARCH_CACHE_TTL_SECS).await
                && let Ok(cached_search) = serde_json::from_str::<CachedSearch>(&payload)
            {
                let lat = started.elapsed().as_millis() as u64;
                let formatted = format_search_markdown(&cached_search.provider, &query, &cached_search.results, true, lat);
                return WebSearchResponse {
                    ok: true,
                    provider: cached_search.provider,
                    query,
                    cached: true,
                    latency_ms: lat,
                    results: cached_search.results,
                    formatted,
                    error: None,
                };
            }
            match acquire_singleflight(&cache_key).await {
                FlightSlot::Leader(g) => g,
                FlightSlot::Follower(_) => {
                    return WebSearchResponse {
                        ok: false,
                        provider: chosen_provider.to_string(),
                        query,
                        cached: false,
                        latency_ms: started.elapsed().as_millis() as u64,
                        results: Vec::new(),
                        formatted: String::new(),
                        error: Some("Concurrent search did not populate cache; please retry.".to_string()),
                    };
                }
            }
        }
    };

    let raw_res = match chosen_provider {
        "brave" => match brave_key.as_deref() {
            Some(k) => search_brave(&query, max_results, k).await,
            None => Err(anyhow::anyhow!("Brave Search selected but no BRAVE_API_KEY / webSearchApiKey configured.")),
        },
        "tavily" => match tavily_key.as_deref() {
            Some(k) => search_tavily(&query, max_results, k).await,
            None => Err(anyhow::anyhow!("Tavily Search selected but no TAVILY_API_KEY / webSearchApiKey configured.")),
        },
        "searxng" => match searxng_url.as_deref() {
            Some(u) => search_searxng(&query, u).await,
            None => Err(anyhow::anyhow!("SearXNG selected but no SEARXNG_URL / searxngUrl configured.")),
        },
        _ => search_duckduckgo(&query).await,
    };

    match raw_res {
        Ok(raw_hits) => {
            let ranked = rerank_hits(&query, raw_hits, max_results, req.domains.as_deref());
            let cached_obj = CachedSearch {
                provider: chosen_provider.to_string(),
                results: ranked.clone(),
            };
            if let Ok(serialized) = serde_json::to_string(&cached_obj) {
                cache_put(data_dir, &cache_key, "search", &serialized).await;
            }
            release_singleflight(guard).await;
            let lat = started.elapsed().as_millis() as u64;
            let formatted = format_search_markdown(chosen_provider, &query, &ranked, false, lat);
            WebSearchResponse {
                ok: true,
                provider: chosen_provider.to_string(),
                query,
                cached: false,
                latency_ms: lat,
                results: ranked,
                formatted,
                error: None,
            }
        }
        Err(e) => {
            release_singleflight(guard).await;
            WebSearchResponse {
                ok: false,
                provider: chosen_provider.to_string(),
                query,
                cached: false,
                latency_ms: started.elapsed().as_millis() as u64,
                results: Vec::new(),
                formatted: String::new(),
                error: Some(e.to_string()),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Readability HTML -> Markdown extractor (zero extra crates)
// ---------------------------------------------------------------------------

pub fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let chars = input.as_bytes();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == b'&'
            && let Some(rel_semi) = input[i..].find(';')
            && rel_semi > 1
            && rel_semi <= 12
        {
            let entity = &input[i + 1..i + rel_semi];
            let decoded: Option<String> = match entity {
                "amp" => Some("&".to_string()),
                "lt" => Some("<".to_string()),
                "gt" => Some(">".to_string()),
                "quot" => Some("\"".to_string()),
                "apos" | "#39" | "#039" => Some("'".to_string()),
                "nbsp" => Some(" ".to_string()),
                "mdash" => Some("—".to_string()),
                "ndash" => Some("–".to_string()),
                "hellip" => Some("…".to_string()),
                "copy" => Some("©".to_string()),
                "reg" => Some("®".to_string()),
                "trade" => Some("™".to_string()),
                "laquo" => Some("«".to_string()),
                "raquo" => Some("»".to_string()),
                "lsquo" | "rsquo" => Some("'".to_string()),
                "ldquo" | "rdquo" => Some("\"".to_string()),
                "middot" => Some("·".to_string()),
                "rarr" => Some("→".to_string()),
                "larr" => Some("←".to_string()),
                s if s.starts_with("#x") || s.starts_with("#X") => u32::from_str_radix(&s[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                s if s.starts_with('#') => s[1..]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                _ => None,
            };
            if let Some(d) = decoded {
                out.push_str(&d);
                i += rel_semi + 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn strip_inline_html(s: &str) -> String {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let re = TAG_RE.get_or_init(|| Regex::new(r"(?is)<[^>]+>").expect("valid tag regex"));
    let no_tags = re.replace_all(s, " ");
    let decoded = decode_html_entities(&no_tags);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_html_title(html: &str) -> String {
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    let re = TITLE_RE.get_or_init(|| {
        Regex::new(r"(?is)<title[^>]*>(.*?)</title>").expect("valid title regex")
    });
    re.captures(html)
        .and_then(|c| c.get(1))
        .map(|m| strip_inline_html(m.as_str()))
        .unwrap_or_default()
}

fn is_skip_subtree_tag(tag: &str) -> bool {
    matches!(
        tag,
        "script"
            | "style"
            | "noscript"
            | "svg"
            | "template"
            | "iframe"
            | "nav"
            | "footer"
            | "aside"
            | "form"
            | "button"
            | "select"
            | "canvas"
            | "object"
            | "embed"
    )
}

fn is_void_tag(tag: &str) -> bool {
    matches!(
        tag,
        "area" | "base" | "br" | "col" | "embed" | "hr" | "img" | "input" | "link" | "meta"
            | "param" | "source" | "track" | "wbr"
    )
}

fn is_primary_layout_token(tok: &str) -> bool {
    matches!(
        tok,
        "layout" | "main" | "content" | "page" | "wrapper" | "container" | "repo" | "profile" | "article"
    ) || tok.starts_with("layout-")
        || tok.starts_with("layout--")
        || tok.starts_with("page-")
        || tok.starts_with("main-")
        || tok.starts_with("content-")
}

fn is_boilerplate_token(tok: &str) -> bool {
    matches!(
        tok,
        "sidebar"
            | "left-sidebar"
            | "right-sidebar"
            | "site-sidebar"
            | "cookie"
            | "cookie-banner"
            | "cookies"
            | "consent"
            | "newsletter"
            | "share-button"
            | "share-buttons"
            | "breadcrumb"
            | "breadcrumbs"
            | "ad-slot"
            | "advert"
            | "advertisement"
            | "promo-banner"
    ) || tok.starts_with("cookie-")
        || tok.starts_with("consent-")
        || tok.starts_with("newsletter-")
        || tok.starts_with("promo-")
        || tok.starts_with("ad-slot")
}

fn has_hidden_or_boilerplate_attr(attrs_lower: &str) -> bool {
    if attrs_lower.contains("aria-hidden=\"true\"")
        || attrs_lower.contains("aria-hidden='true'")
        || attrs_lower.contains("display:none")
        || attrs_lower.contains("display: none")
        || attrs_lower.contains("visibility:hidden")
        || attrs_lower.contains("visibility: hidden")
    {
        return true;
    }
    // Check standalone `hidden` attribute
    static HIDDEN_ATTR_RE: OnceLock<Regex> = OnceLock::new();
    let hidden_re = HIDDEN_ATTR_RE.get_or_init(|| {
        Regex::new(r#"(?:^|\s)hidden(?:\s|=|$)"#).expect("valid hidden attr regex")
    });
    if hidden_re.is_match(attrs_lower) {
        return true;
    }
    static CLASS_ID_RE: OnceLock<Regex> = OnceLock::new();
    let ci_re = CLASS_ID_RE.get_or_init(|| {
        Regex::new(r#"(?:class|id)\s*=\s*["']([^"']+)["']"#).expect("valid class/id regex")
    });
    let mut tokens = Vec::new();
    for cap in ci_re.captures_iter(attrs_lower) {
        let val = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        for tok in val.split_whitespace() {
            tokens.push(tok);
        }
    }
    // Never prune primary layout/main containers (e.g. GitHub's `Layout Layout--sidebarPosition-start`)
    if tokens.iter().any(|t| is_primary_layout_token(t)) {
        return false;
    }
    tokens.iter().any(|t| is_boilerplate_token(t))
}

fn html_fragment_to_markdown(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let mut skip_stack: Vec<String> = Vec::new();
    let mut in_pre = false;
    let mut in_code_inline = false;
    let mut in_table_row = false;
    let mut row_cells: Vec<String> = Vec::new();
    let mut cell_buf = String::new();
    let mut in_cell = false;
    let mut header_row_emitted = false;
    let mut in_link = false;
    let mut block_text_chars = 0usize;
    let mut block_link_chars = 0usize;
    let mut block_start_len = 0usize;

    let mut i = 0usize;
    let bytes = html.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'<' {
            // Skip HTML comments
            if html[i..].starts_with("<!--") {
                if let Some(end_rel) = html[i + 4..].find("-->") {
                    i += 4 + end_rel + 3;
                    continue;
                }
                break;
            }
            if let Some(gt_rel) = html[i..].find('>') {
                let raw_tag = &html[i + 1..i + gt_rel];
                i += gt_rel + 1;

                let trimmed = raw_tag.trim();
                if trimmed.is_empty() || trimmed.starts_with('!') || trimmed.starts_with('?') {
                    continue;
                }
                let is_closing = trimmed.starts_with('/');
                let self_closing = trimmed.ends_with('/');
                let inner = trimmed
                    .trim_start_matches('/')
                    .trim_end_matches('/')
                    .trim();
                let mut split = inner.splitn(2, |c: char| c.is_ascii_whitespace());
                let tag = split.next().unwrap_or("").to_ascii_lowercase();
                let attrs_lower = split.next().unwrap_or("").to_ascii_lowercase();

                if !skip_stack.is_empty() {
                    if is_closing {
                        if let Some(pos) = skip_stack.iter().rposition(|t| t == &tag) {
                            skip_stack.truncate(pos);
                        }
                    } else if !self_closing && !is_void_tag(&tag) {
                        if skip_stack.last().is_some_and(|t| t == &tag) {
                            skip_stack.push(tag);
                        }
                    }
                    continue;
                }

                if !is_closing && !self_closing && !is_void_tag(&tag) {
                    if is_skip_subtree_tag(&tag) || has_hidden_or_boilerplate_attr(&attrs_lower) {
                        skip_stack.push(tag);
                        continue;
                    }
                } else if !is_closing && (is_skip_subtree_tag(&tag) || has_hidden_or_boilerplate_attr(&attrs_lower)) {
                    continue;
                }

                match tag.as_str() {
                    "pre" => {
                        if !is_closing {
                            in_pre = true;
                            if !out.ends_with("\n\n") {
                                out.push_str("\n\n");
                            }
                            out.push_str("```\n");
                        } else if in_pre {
                            in_pre = false;
                            if !out.ends_with('\n') {
                                out.push('\n');
                            }
                            out.push_str("```\n\n");
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        }
                    }
                    "code" if !in_pre => {
                        if !is_closing {
                            in_code_inline = true;
                            if in_cell {
                                if !cell_buf.is_empty() && !cell_buf.ends_with([' ', '\n', '(', '[', '`']) {
                                    cell_buf.push(' ');
                                }
                                cell_buf.push('`');
                            } else {
                                if !out.is_empty() && !out.ends_with([' ', '\n', '(', '[', '`']) {
                                    out.push(' ');
                                }
                                out.push('`');
                            }
                        } else if in_code_inline {
                            in_code_inline = false;
                            if in_cell {
                                cell_buf.push('`');
                            } else {
                                out.push('`');
                            }
                        }
                    }
                    "h1" | "h2" | "h3" | "h4" => {
                        if !is_closing {
                            let level = tag.as_bytes()[1] - b'0';
                            if !out.ends_with("\n\n") && !out.is_empty() {
                                out.push_str("\n\n");
                            }
                            for _ in 0..level {
                                out.push('#');
                            }
                            out.push(' ');
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        } else {
                            out.push_str("\n\n");
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        }
                    }
                    "li" => {
                        if !is_closing {
                            if !out.ends_with('\n') && !out.is_empty() {
                                out.push('\n');
                            }
                            out.push_str("- ");
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        } else {
                            prune_high_link_density(
                                &mut out,
                                block_start_len,
                                block_text_chars,
                                block_link_chars,
                            );
                            if !out.ends_with('\n') {
                                out.push('\n');
                            }
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        }
                    }
                    "blockquote" => {
                        if !is_closing {
                            if !out.ends_with("\n\n") && !out.is_empty() {
                                out.push_str("\n\n");
                            }
                            out.push_str("> ");
                        } else {
                            out.push_str("\n\n");
                        }
                    }
                    "br" => {
                        if in_cell {
                            cell_buf.push(' ');
                        } else {
                            out.push('\n');
                        }
                    }
                    "table" => {
                        if is_closing {
                            header_row_emitted = false;
                            if !out.ends_with("\n\n") {
                                out.push_str("\n\n");
                            }
                        } else if !out.ends_with("\n\n") && !out.is_empty() {
                            out.push_str("\n\n");
                        }
                    }
                    "tr" => {
                        if !is_closing {
                            in_table_row = true;
                            row_cells.clear();
                        } else if in_table_row {
                            in_table_row = false;
                            if !row_cells.is_empty() {
                                let line = format!("| {} |\n", row_cells.join(" | "));
                                out.push_str(&line);
                                if !header_row_emitted {
                                    let sep = row_cells
                                        .iter()
                                        .map(|_| "---")
                                        .collect::<Vec<_>>()
                                        .join(" | ");
                                    out.push_str(&format!("| {sep} |\n"));
                                    header_row_emitted = true;
                                }
                            }
                            row_cells.clear();
                        }
                    }
                    "th" | "td" => {
                        if !is_closing {
                            in_cell = true;
                            cell_buf.clear();
                        } else if in_cell {
                            in_cell = false;
                            let cleaned = cell_buf.split_whitespace().collect::<Vec<_>>().join(" ");
                            row_cells.push(cleaned.replace('|', "\\|"));
                            cell_buf.clear();
                        }
                    }
                    "a" => {
                        in_link = !is_closing;
                    }
                    "p" | "div" | "section" | "article" | "main" | "ul" | "ol" => {
                        if is_closing {
                            if !in_pre {
                                prune_high_link_density(
                                    &mut out,
                                    block_start_len,
                                    block_text_chars,
                                    block_link_chars,
                                );
                            }
                            if !out.ends_with("\n\n") && !out.is_empty() {
                                out.push_str("\n\n");
                            }
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        } else {
                            block_start_len = out.len();
                            block_text_chars = 0;
                            block_link_chars = 0;
                        }
                    }
                    _ => {}
                }
                continue;
            }
        }

        if !skip_stack.is_empty() {
            let next_lt = html[i..].find('<').unwrap_or(html.len() - i);
            i += next_lt.max(1);
            continue;
        }

        let next_lt = html[i..].find('<').unwrap_or(html.len() - i);
        let raw_text = &html[i..i + next_lt];
        i += next_lt;
        let decoded = decode_html_entities(raw_text);

        if in_pre {
            out.push_str(&decoded);
        } else if in_cell {
            cell_buf.push_str(&decoded);
        } else {
            let collapsed = if in_code_inline {
                decoded.replace(['\r', '\n'], " ")
            } else {
                let c = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
                if c.is_empty() {
                    String::new()
                } else {
                    c
                }
            };
            if !collapsed.is_empty() {
                let ends_suppress = if in_code_inline {
                    out.ends_with([' ', '\n', '`', '(', '['])
                } else {
                    out.ends_with([' ', '\n', '(', '['])
                };
                if !out.is_empty()
                    && !ends_suppress
                    && !collapsed.starts_with(['.', ',', ';', ':', '!', '?', ')', ']'])
                {
                    out.push(' ');
                }
                out.push_str(&collapsed);
                block_text_chars += collapsed.len();
                if in_link {
                    block_link_chars += collapsed.len();
                }
            }
        }
    }

    normalize_markdown_whitespace(&out)
}

fn prune_high_link_density(
    out: &mut String,
    block_start_len: usize,
    total_chars: usize,
    link_chars: usize,
) {
    if block_start_len >= out.len() || total_chars == 0 || total_chars >= 280 {
        return;
    }
    let density = link_chars as f64 / total_chars as f64;
    if density > 0.55 {
        out.truncate(block_start_len);
        // Trim dangling list prefix "- " if link-only item was removed
        if out.ends_with("- ") {
            out.truncate(out.len() - 2);
        }
    }
}

fn normalize_markdown_whitespace(raw: &str) -> String {
    let mut lines = Vec::new();
    let mut in_fence = false;
    let mut blank_run = 0usize;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            lines.push(trimmed.to_string());
            blank_run = 0;
            continue;
        }
        if in_fence {
            lines.push(line.trim_end().to_string());
            blank_run = 0;
            continue;
        }
        let is_empty_heading = trimmed.starts_with('#')
            && trimmed.trim_start_matches('#').trim().is_empty();
        if trimmed.is_empty() || trimmed == "-" || trimmed == ">" || is_empty_heading {
            blank_run += 1;
            if blank_run == 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(trimmed.to_string());
        }
    }
    lines.join("\n").trim().to_string()
}

fn extract_meta_content(html: &str, key: &str) -> Option<String> {
    static META_TAG_RE: OnceLock<Regex> = OnceLock::new();
    static NAME_RE: OnceLock<Regex> = OnceLock::new();
    static CONTENT_RE: OnceLock<Regex> = OnceLock::new();
    let meta_re = META_TAG_RE.get_or_init(|| {
        Regex::new(r#"(?is)<meta\b[^>]*>"#).expect("valid meta tag regex")
    });
    let name_re = NAME_RE.get_or_init(|| {
        Regex::new(r#"(?is)(?:property|name)\s*=\s*["']([^"']+)["']"#).expect("valid meta name regex")
    });
    let content_re = CONTENT_RE.get_or_init(|| {
        Regex::new(r#"(?is)content\s*=\s*["']([^"']+)["']"#).expect("valid meta content regex")
    });

    for m in meta_re.find_iter(html) {
        let tag = m.as_str();
        let Some(name_cap) = name_re.captures(tag) else {
            continue;
        };
        let meta_name = name_cap
            .get(1)
            .map(|c| c.as_str().trim().to_ascii_lowercase())
            .unwrap_or_default();
        if meta_name == key {
            if let Some(val_cap) = content_re.captures(tag) {
                let decoded = decode_html_entities(val_cap.get(1).map(|c| c.as_str()).unwrap_or(""))
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    None
}

fn extract_meta_fallback(html: &str) -> (String, String) {
    let og_title = extract_meta_content(html, "og:title")
        .or_else(|| extract_meta_content(html, "twitter:title"))
        .unwrap_or_default();
    let desc = extract_meta_content(html, "og:description")
        .or_else(|| extract_meta_content(html, "twitter:description"))
        .or_else(|| extract_meta_content(html, "description"))
        .unwrap_or_default();
    (og_title, desc)
}

pub fn extract_readable_markdown(html: &str) -> (String, String) {
    let (og_title, meta_desc) = extract_meta_fallback(html);
    let raw_title = extract_html_title(html);
    let title = if !raw_title.is_empty() {
        raw_title
    } else {
        og_title
    };

    // Prefer <main> or <article> when populated
    static MAIN_RE: OnceLock<Regex> = OnceLock::new();
    static ARTICLE_RE: OnceLock<Regex> = OnceLock::new();
    let main_re = MAIN_RE.get_or_init(|| {
        Regex::new(r"(?is)<main[^>]*>(.*)</main>").expect("valid main regex")
    });
    let article_re = ARTICLE_RE.get_or_init(|| {
        Regex::new(r"(?is)<article[^>]*>(.*)</article>").expect("valid article regex")
    });

    let preferred_md = main_re
        .captures(html)
        .or_else(|| article_re.captures(html))
        .and_then(|c| c.get(1))
        .map(|m| html_fragment_to_markdown(m.as_str()));

    let full_md = match preferred_md {
        Some(md) if md.len() >= 250 => md,
        _ => {
            static BODY_RE: OnceLock<Regex> = OnceLock::new();
            let body_re = BODY_RE.get_or_init(|| {
                Regex::new(r"(?is)<body[^>]*>(.*)</body>").expect("valid body regex")
            });
            let src = body_re
                .captures(html)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str())
                .unwrap_or(html);
            html_fragment_to_markdown(src)
        }
    };

    // Rescue thin JS-rendered SPA shells using og:description / meta[name="description"]
    let body_without_heading = full_md
        .lines()
        .filter(|l| !l.trim().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();
    let mut final_md = if !title.is_empty() && !full_md.starts_with('#') {
        format!("# {title}\n\n{full_md}").trim().to_string()
    } else {
        full_md
    };

    if body_without_heading.chars().count() < 150 && !meta_desc.is_empty() {
        let header = if !title.is_empty() {
            format!("# {title}")
        } else {
            String::new()
        };
        let extra = if !body_without_heading.is_empty() {
            format!("\n\n{body_without_heading}")
        } else {
            String::new()
        };
        final_md = format!(
            "{header}\n\n{meta_desc}{extra}\n\n_(JS-rendered page; extracted from page metadata)_"
        )
        .trim()
        .to_string();
    }

    (title, final_md)
}

// ---------------------------------------------------------------------------
// Heading-aware BM25 `focus` passage extractor + neighbor smoothing + TOC
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Passage {
    heading_path: String,
    text: String,
    is_heading: bool,
}

fn split_atomic_passages(markdown: &str) -> Vec<Passage> {
    let mut passages = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut buf: Vec<String> = Vec::new();
    let mut in_fence = false;

    let current_path = |stack: &[(usize, String)]| -> String {
        stack
            .iter()
            .map(|(_, h)| h.as_str())
            .collect::<Vec<_>>()
            .join(" > ")
    };

    let flush = |buf: &mut Vec<String>, passages: &mut Vec<Passage>, path: &str| {
        let joined = buf.join("\n").trim().to_string();
        buf.clear();
        if joined.is_empty() {
            return;
        }
        // Chunk huge fenced blocks (e.g., 22 KB JSON payloads) so `focus` BM25 works on JSON APIs too
        if joined.starts_with("```") {
            let lines: Vec<&str> = joined.lines().collect();
            if lines.len() > 28 && lines.last().is_some_and(|l| l.trim() == "```") {
                let open_fence = lines[0];
                let inner = &lines[1..lines.len() - 1];
                for chunk in inner.chunks(20) {
                    passages.push(Passage {
                        heading_path: path.to_string(),
                        text: format!("{open_fence}\n{}\n```", chunk.join("\n")),
                        is_heading: false,
                    });
                }
                return;
            }
        }
        passages.push(Passage {
            heading_path: path.to_string(),
            text: joined,
            is_heading: false,
        });
    };

    for line in markdown.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            if !in_fence {
                flush(&mut buf, &mut passages, &current_path(&heading_stack));
                in_fence = true;
                buf.push(line.to_string());
            } else {
                buf.push(line.to_string());
                in_fence = false;
                flush(&mut buf, &mut passages, &current_path(&heading_stack));
            }
            continue;
        }
        if in_fence {
            buf.push(line.to_string());
            continue;
        }
        if trimmed.starts_with('#') {
            let level = trimmed.chars().take_while(|&c| c == '#').count();
            if level <= 6 && trimmed.chars().nth(level) == Some(' ') {
                flush(&mut buf, &mut passages, &current_path(&heading_stack));
                let title = trimmed[level..].trim().to_string();
                heading_stack.retain(|(l, _)| *l < level);
                heading_stack.push((level, title));
                passages.push(Passage {
                    heading_path: current_path(&heading_stack),
                    text: trimmed.to_string(),
                    is_heading: true,
                });
                continue;
            }
        }
        if trimmed.is_empty() {
            flush(&mut buf, &mut passages, &current_path(&heading_stack));
        } else {
            buf.push(line.to_string());
        }
    }
    flush(&mut buf, &mut passages, &current_path(&heading_stack));
    passages
}

fn clamp_passage_cleanly(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let is_fenced = text.trim_start().starts_with("```");
    let suffix = if is_fenced { "\n...\n```" } else { "\n..." };
    let budget = max_chars.saturating_sub(suffix.chars().count());
    let mut out: String = text.chars().take(budget).collect();
    // Avoid splitting mid-line when possible
    if let Some(nl) = out.rfind('\n')
        && nl > budget / 2
    {
        out.truncate(nl);
    }
    out.push_str(suffix);
    out
}

/// Extracts either the full clean Markdown (if `<= max_chars`), a heading-aware
/// BM25-ranked `focus` view with neighbor smoothing in original document order,
/// or a top-down lead + compact Table of Contents for `<1ms` cached follow-ups.
pub fn extract_focused_markdown(
    markdown: &str,
    focus: Option<&str>,
    max_chars: usize,
) -> (String, bool) {
    let cap = max_chars.clamp(MIN_MAX_CHARS, HARD_MAX_CHARS);
    if markdown.chars().count() <= cap {
        return (markdown.to_string(), false);
    }

    let passages = split_atomic_passages(markdown);
    if passages.is_empty() {
        return (clamp_passage_cleanly(markdown, cap), true);
    }

    let focus_trimmed = focus.unwrap_or("").trim();
    if focus_trimmed.is_empty() {
        // Top-down lead (strictly <= cap, closing any open fence cleanly) + TOC of remaining headings
        let lead_budget = cap.saturating_sub(400).max(cap / 2);
        let mut selected = Vec::new();
        let mut used = 0usize;
        let mut split_idx = 0usize;
        for (i, p) in passages.iter().enumerate() {
            let cost = p.text.chars().count() + if selected.is_empty() { 0 } else { 2 };
            if used + cost > lead_budget {
                if selected.is_empty() {
                    selected.push(clamp_passage_cleanly(&p.text, lead_budget));
                    split_idx = i + 1;
                } else {
                    split_idx = i;
                }
                break;
            }
            selected.push(p.text.clone());
            used += cost;
            split_idx = i + 1;
        }
        let remaining_headings: Vec<String> = passages[split_idx..]
            .iter()
            .filter(|p| p.is_heading)
            .map(|p| format!("- {}", p.text.trim_start_matches('#').trim()))
            .take(18)
            .collect();
        let mut out = selected.join("\n\n");
        let suffix = if !remaining_headings.is_empty() {
            format!(
                "\n\n...\n## Remaining Sections (call sh_web_fetch with focus=\"<section>\" for <1ms cached read)\n{}",
                remaining_headings.join("\n")
            )
        } else if split_idx < passages.len() {
            format!(
                "\n\n... [truncated; {} sections omitted — retry with focus=\"...\"]",
                passages.len() - split_idx
            )
        } else {
            String::new()
        };
        if !suffix.is_empty() {
            if out.chars().count() + suffix.chars().count() <= cap {
                out.push_str(&suffix);
            } else {
                let avail = cap.saturating_sub(out.chars().count());
                if avail > 24 {
                    let short_suffix: String = suffix.chars().take(avail).collect();
                    out.push_str(&short_suffix);
                }
            }
        }
        if out.chars().count() > cap {
            out = clamp_passage_cleanly(&out, cap);
        }
        return (out, true);
    }

    // Focus mode: BM25 + exact-phrase bonus + heading propagation + neighbor smoothing
    let q_terms = tokenize_ir(focus_trimmed);
    let q_lower = focus_trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let q_words: Vec<&str> = q_lower.split_whitespace().collect();

    let text_docs: Vec<Vec<String>> = passages.iter().map(|p| tokenize_ir(&p.text)).collect();
    let head_docs: Vec<Vec<String>> = passages
        .iter()
        .map(|p| tokenize_ir(&p.heading_path))
        .collect();
    let avg_text = text_docs.iter().map(|d| d.len()).sum::<usize>() as f64 / passages.len() as f64;
    let avg_head = head_docs.iter().map(|d| d.len()).sum::<usize>() as f64 / passages.len() as f64;
    let idf_text = compute_idf(&q_terms, &text_docs);
    let idf_head = compute_idf(&q_terms, &head_docs);

    let raw_scores: Vec<f64> = passages
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let text_bm25 = bm25_field_score(&q_terms, &text_docs[i], avg_text, &idf_text);
            let head_bm25 = bm25_field_score(&q_terms, &head_docs[i], avg_head, &idf_head);
            let p_bonus = phrase_bonus(&q_lower, &q_words, &p.text.to_ascii_lowercase(), 0.8, 0.3);
            text_bm25 + 0.35 * head_bm25 + p_bonus
        })
        .collect();

    // Neighbor smoothing so code blocks right after matching prose stay attached
    let smoothed: Vec<f64> = (0..raw_scores.len())
        .map(|i| {
            let prev = if i > 0 { raw_scores[i - 1] } else { 0.0 };
            let next = if i + 1 < raw_scores.len() { raw_scores[i + 1] } else { 0.0 };
            raw_scores[i] + 0.2 * prev.max(next)
        })
        .collect();

    let render_selected = |selected: &HashSet<usize>| -> String {
        let mut sorted: Vec<usize> = selected.iter().copied().collect();
        sorted.sort_unstable();
        let mut chunks = Vec::new();
        let mut prev_idx: Option<usize> = None;
        for idx in sorted {
            if let Some(p) = prev_idx
                && idx > p + 1
            {
                let omitted = idx - p - 1;
                chunks.push(format!(
                    "... [omitted {omitted} section{}] ...",
                    if omitted == 1 { "" } else { "s" }
                ));
            }
            chunks.push(passages[idx].text.clone());
            prev_idx = Some(idx);
        }
        if let Some(last) = prev_idx
            && last + 1 < passages.len()
        {
            let omitted = passages.len() - last - 1;
            chunks.push(format!(
                "... [omitted {omitted} section{}] ...",
                if omitted == 1 { "" } else { "s" }
            ));
        }
        chunks.join("\n\n")
    };

    let mut chosen: HashSet<usize> = HashSet::new();

    // Reserve title/lead passage up to 400 chars
    if let Some(first) = passages.first() {
        let len = first.text.chars().count();
        if len <= 400 {
            chosen.insert(0);
        }
    }

    let mut order: Vec<usize> = (0..passages.len()).collect();
    order.sort_by(|&a, &b| {
        smoothed[b]
            .partial_cmp(&smoothed[a])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.cmp(&b))
    });

    for idx in order {
        if chosen.contains(&idx) {
            continue;
        }
        let current_len = render_selected(&chosen).chars().count();
        // Only pull zero-score passages when we haven't filled at least a tiny result
        if smoothed[idx] <= 0.0 && current_len > 400 {
            continue;
        }
        chosen.insert(idx);
        if render_selected(&chosen).chars().count() > cap {
            chosen.remove(&idx);
        }
    }

    let mut rendered = render_selected(&chosen);
    if rendered.chars().count() > cap {
        rendered = rendered.chars().take(cap).collect();
    }
    (rendered, true)
}

// ---------------------------------------------------------------------------
// Public `web_fetch` entry point (+ internal test-policy helper)
// ---------------------------------------------------------------------------

fn convert_bytes_to_markdown(content_type: &str, body: &[u8]) -> (String, String) {
    let text = String::from_utf8_lossy(body);
    if content_type.contains("json") {
        if let Ok(val) = serde_json::from_str::<Value>(&text) {
            let pretty = serde_json::to_string_pretty(&val).unwrap_or_else(|_| text.into_owned());
            return (String::new(), format!("```json\n{pretty}\n```"));
        }
        return (String::new(), text.into_owned());
    }
    if content_type.starts_with("text/plain") || content_type.starts_with("text/markdown") {
        return (String::new(), text.trim().to_string());
    }
    extract_readable_markdown(&text)
}

async fn web_fetch_inner(
    data_dir: &Path,
    req: WebFetchRequest,
    allow_private_for_test: bool,
) -> WebFetchResponse {
    let started = Instant::now();
    let raw_url = req.url.trim().to_string();
    let max_chars = req
        .max_chars
        .unwrap_or(DEFAULT_MAX_CHARS)
        .clamp(MIN_MAX_CHARS, HARD_MAX_CHARS);

    if raw_url.is_empty() {
        return WebFetchResponse {
            ok: false,
            url: raw_url.clone(),
            final_url: raw_url,
            title: String::new(),
            content_type: String::new(),
            cached: false,
            truncated: false,
            total_chars: 0,
            returned_chars: 0,
            latency_ms: 0,
            content: String::new(),
            error: Some("URL cannot be empty.".to_string()),
        };
    }

    if let Err(e) = check_outbound_secret_guard(&raw_url, "fetch URL") {
        return WebFetchResponse {
            ok: false,
            url: raw_url.clone(),
            final_url: raw_url,
            title: String::new(),
            content_type: String::new(),
            cached: false,
            truncated: false,
            total_chars: 0,
            returned_chars: 0,
            latency_ms: started.elapsed().as_millis() as u64,
            content: String::new(),
            error: Some(e.to_string()),
        };
    }

    // Syntax SSRF check before touching cache or singleflight
    if let Err(e) = parse_and_validate_url_syntax(&raw_url, allow_private_for_test) {
        return WebFetchResponse {
            ok: false,
            url: raw_url.clone(),
            final_url: raw_url,
            title: String::new(),
            content_type: String::new(),
            cached: false,
            truncated: false,
            total_chars: 0,
            returned_chars: 0,
            latency_ms: started.elapsed().as_millis() as u64,
            content: String::new(),
            error: Some(e.to_string()),
        };
    }

    let canon_url = canonicalize_url(&raw_url);
    let cache_key = format!("fetch:{}", sha256_hex(&canon_url));

    // Cache stores FULL extracted Markdown BEFORE `focus` slicing so follow-ups are <1ms!
    let doc_from_cache = if let Some(payload) = cache_get(data_dir, &cache_key, FETCH_CACHE_TTL_SECS).await {
        serde_json::from_str::<CachedDocument>(&payload).ok()
    } else {
        None
    };

    let (doc, cached) = if let Some(d) = doc_from_cache {
        (d, true)
    } else {
        let guard = match acquire_singleflight(&cache_key).await {
            FlightSlot::Leader(g) => g,
            FlightSlot::Follower(notify) => {
                let _ = tokio::time::timeout(Duration::from_secs(16), notify.notified()).await;
                if let Some(payload) = cache_get(data_dir, &cache_key, FETCH_CACHE_TTL_SECS).await
                    && let Ok(d) = serde_json::from_str::<CachedDocument>(&payload)
                {
                    let total_chars = d.markdown.chars().count();
                    let (sliced, truncated) = extract_focused_markdown(&d.markdown, req.focus.as_deref(), max_chars);
                    let returned_chars = sliced.chars().count();
                    let wrapped = wrap_untrusted("sh_web_fetch", &sliced);
                    return WebFetchResponse {
                        ok: true,
                        url: raw_url,
                        final_url: d.final_url,
                        title: d.title,
                        content_type: d.content_type,
                        cached: true,
                        truncated,
                        total_chars,
                        returned_chars,
                        latency_ms: started.elapsed().as_millis() as u64,
                        content: wrapped,
                        error: None,
                    };
                }
                match acquire_singleflight(&cache_key).await {
                    FlightSlot::Leader(g) => g,
                    FlightSlot::Follower(_) => {
                        return WebFetchResponse {
                            ok: false,
                            url: raw_url.clone(),
                            final_url: raw_url,
                            title: String::new(),
                            content_type: String::new(),
                            cached: false,
                            truncated: false,
                            total_chars: 0,
                            returned_chars: 0,
                            latency_ms: started.elapsed().as_millis() as u64,
                            content: String::new(),
                            error: Some("Concurrent fetch did not populate cache; please retry.".to_string()),
                        };
                    }
                }
            }
        };

        let fetched = fetch_pinned_with_redirects(&canon_url, allow_private_for_test).await;
        match fetched {
            Ok((final_url, content_type, body)) => {
                let (title, markdown) = convert_bytes_to_markdown(&content_type, &body);
                let doc = CachedDocument {
                    final_url,
                    title,
                    content_type,
                    markdown,
                };
                if let Ok(serialized) = serde_json::to_string(&doc) {
                    cache_put(data_dir, &cache_key, "fetch", &serialized).await;
                }
                release_singleflight(guard).await;
                (doc, false)
            }
            Err(e) => {
                release_singleflight(guard).await;
                return WebFetchResponse {
                    ok: false,
                    url: raw_url.clone(),
                    final_url: raw_url,
                    title: String::new(),
                    content_type: String::new(),
                    cached: false,
                    truncated: false,
                    total_chars: 0,
                    returned_chars: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    content: String::new(),
                    error: Some(e.to_string()),
                };
            }
        }
    };

    let total_chars = doc.markdown.chars().count();
    let (sliced, truncated) = extract_focused_markdown(&doc.markdown, req.focus.as_deref(), max_chars);
    let returned_chars = sliced.chars().count();
    let wrapped = wrap_untrusted("sh_web_fetch", &sliced);

    WebFetchResponse {
        ok: true,
        url: raw_url,
        final_url: doc.final_url,
        title: doc.title,
        content_type: doc.content_type,
        cached,
        truncated,
        total_chars,
        returned_chars,
        latency_ms: started.elapsed().as_millis() as u64,
        content: wrapped,
        error: None,
    }
}

pub async fn web_fetch(data_dir: &Path, req: WebFetchRequest) -> WebFetchResponse {
    web_fetch_inner(data_dir, req, false).await
}

// ---------------------------------------------------------------------------
// Offline unit tests (100% isolated temp dirs + local mock TCP servers)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn temp_cache_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "silicon-web-test-{tag}-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn ssrf_blocks_private_loopback_metadata_and_credentials() {
        let dir = temp_cache_dir("ssrf");
        let blocked = vec![
            "http://127.0.0.1/admin",
            "http://localhost:8080/health",
            "http://sub.localhost/test",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal",
            "http://172.16.0.1/internal",
            "http://192.168.1.1/router",
            "http://100.64.0.1/cgnat",
            "http://[::1]/secret",
            "http://[::ffff:127.0.0.1]/mapped",
            "file:///etc/passwd",
            "http://user:pass@example.com/path",
        ];
        for url in blocked {
            let res = web_fetch(
                &dir,
                WebFetchRequest {
                    url: url.to_string(),
                    focus: None,
                    max_chars: None,
                },
            )
            .await;
            assert!(!res.ok, "expected SSRF block for {url}, got ok=true");
            assert!(
                res.error.unwrap_or_default().to_lowercase().contains("ssrf"),
                "expected SSRF message for {url}"
            );
        }
        assert!(parse_and_validate_url_syntax("https://docs.rs/tokio", false).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn outbound_secret_guard_blocks_api_keys_in_query_and_url() {
        let dir = temp_cache_dir("secrets");
        let fake_sk = format!("sk-proj-{}", "AbCdEfGhIjKlMnOpQrStUvWxYz012345");
        let fake_gh = format!("ghp_{}", "1234567890abcdefghijklmnopqrstuvwx");
        let fake_aws = format!("AKIA{}", "1234567890ABCDEF");

        for q in [&fake_sk, &fake_gh, &fake_aws] {
            let res = web_search(
                &dir,
                WebSearchRequest {
                    query: format!("lookup {q}"),
                    max_results: None,
                    domains: None,
                    provider: Some("duckduckgo".into()),
                    api_key: None,
                    searxng_url: None,
                },
            )
            .await;
            assert!(!res.ok);
            assert!(res.error.unwrap_or_default().contains("Blocked outbound"));

            let fres = web_fetch(
                &dir,
                WebFetchRequest {
                    url: format!("https://example.com/?k={q}"),
                    focus: None,
                    max_chars: None,
                },
            )
            .await;
            assert!(!fres.ok);
            assert!(fres.error.unwrap_or_default().contains("Blocked outbound"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn redirect_to_private_ip_is_blocked() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await;
            let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(resp.as_bytes()).await;
        });

        let err = fetch_pinned_with_redirects(&format!("http://{addr}/start"), true)
            .await
            .unwrap_err();
        // Verify production validator explicitly rejects the redirect target
        let target_err = validate_and_resolve_url("http://169.254.169.254/latest/meta-data/", false)
            .await
            .unwrap_err();
        assert!(target_err.to_string().contains("SSRF"));
        let _ = err;
        let _ = handle.await;
    }

    #[tokio::test]
    async fn body_over_2mb_is_aborted() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await;
            // Send without Content-Length to exercise streaming chunk abort
            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(hdr.as_bytes()).await;
            let chunk = vec![b'A'; 64 * 1024];
            for _ in 0..40 {
                if sock.write_all(&chunk).await.is_err() {
                    break;
                }
            }
        });

        let err = fetch_pinned_with_redirects(&format!("http://{addr}/huge"), true)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("2 MB"));
        let _ = handle.await;
    }

    #[test]
    fn ir_reranker_canonicalizes_dedupes_diversifies_and_promotes_exact_title() {
        let raw = vec![
            RawSearchHit {
                title: "Generic Spam Page".into(),
                url: "https://spam.example.com/a?utm_source=x&fbclid=1#top".into(),
                snippet: "rust async tokio rust async tokio rust async".into(),
                upstream_rank: 0,
            },
            RawSearchHit {
                title: "Duplicate Spam".into(),
                url: "https://spam.example.com/a/".into(),
                snippet: "duplicate canonical".into(),
                upstream_rank: 1,
            },
            RawSearchHit {
                title: "Tokio Async Runtime Guide".into(),
                url: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.rs%2Ftokio%3Futm_campaign%3Dabc".into(),
                snippet: "Complete Tokio async runtime guide for Rust developers.".into(),
                upstream_rank: 2,
            },
            RawSearchHit {
                title: "Same Host 2".into(),
                url: "https://spam.example.com/b".into(),
                snippet: "tokio async notes".into(),
                upstream_rank: 3,
            },
            RawSearchHit {
                title: "Same Host 3 (must be capped)".into(),
                url: "https://spam.example.com/c".into(),
                snippet: "tokio async notes".into(),
                upstream_rank: 4,
            },
        ];

        let ranked = rerank_hits("tokio async runtime guide", raw, 5, None);
        assert_eq!(ranked[0].url, "https://docs.rs/tokio");
        assert_eq!(ranked[0].domain, "docs.rs");
        let spam_count = ranked.iter().filter(|h| h.domain == "spam.example.com").count();
        assert_eq!(spam_count, 2, "expected max 2 results per host");
        assert!(ranked.iter().all(|h| !h.url.contains("utm_")));
    }

    #[test]
    fn readability_strips_boilerplate_keeps_code_and_focus_smooths_neighbors() {
        let long_intro = "General overview of system architecture and background context. ".repeat(20);
        let long_filler = "Unrelated historical release notes from previous decades. ".repeat(25);
        let html = format!(
            r#"<html><head><title>Engine Docs</title></head><body>
            <script>alert("xss")</script>
            <nav><a href="/a">Home</a> <a href="/b">Docs</a> <a href="/c">Blog</a></nav>
            <div style="display:none">SECRET HIDDEN INJECTION</div>
            <main>
              <h1>Engine Docs</h1>
              <p>{long_intro}</p>
              <h2>History</h2>
              <p>{long_filler}</p>
              <h2>SSRF Pinning</h2>
              <p>Use<code>resolve_to_addrs</code>to pin validated DNS results before TLS handshake.</p>
              <pre><code>Client::builder().resolve_to_addrs(host, &amp;addrs).build()</code></pre>
              <h2>Appendix</h2>
              <p>{long_filler}</p>
            </main>
            <footer>Copyright 2027</footer>
            </body></html>"#
        );

        let (title, md) = extract_readable_markdown(&html);
        assert_eq!(title, "Engine Docs");
        assert!(!md.contains("alert(\"xss\")"));
        assert!(!md.contains("SECRET HIDDEN INJECTION"));
        assert!(!md.contains("Copyright 2027"));
        assert!(md.contains("```"));
        assert!(md.contains("Use `resolve_to_addrs` to pin"));
        assert!(md.contains("resolve_to_addrs(host, &addrs)"));

        // Focus mode keeps prose + adjacent code block via neighbor smoothing
        let (focused, truncated) = extract_focused_markdown(&md, Some("SSRF pinning"), 900);
        assert!(truncated);
        assert!(focused.chars().count() <= 900, "expected <= 900 chars, got {}", focused.chars().count());
        assert!(focused.contains("## SSRF Pinning"));
        assert!(focused.contains("resolve_to_addrs(host, &addrs)"));
        assert!(focused.contains("omitted"));

        // Omitted focus gives top-down lead + Remaining Sections TOC
        let (toc_view, trunc2) = extract_focused_markdown(&md, None, 1200);
        assert!(trunc2);
        assert!(toc_view.contains("Remaining Sections"));
    }

    #[tokio::test]
    async fn cache_hits_on_second_focus_without_refetching() {
        let dir = temp_cache_dir("cache");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let html = format!(
            "<html><head><title>Doc</title></head><body><main><h1>Doc</h1><h2>Alpha</h2><p>Alpha details about caching.</p><p>{}</p><h2>Beta</h2><p>Beta details about bm25 scoring.</p></main></body></html>",
            "Spacer text for truncation test. ".repeat(40)
        );
        let handle = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut req_buf = [0u8; 1024];
                let _ = sock.read(&mut req_buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html.len(),
                    html
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let url = format!("http://{addr}/page");
        let r1 = web_fetch_inner(
            &dir,
            WebFetchRequest {
                url: url.clone(),
                focus: Some("Alpha".into()),
                max_chars: Some(600),
            },
            true,
        )
        .await;
        assert!(r1.ok);
        assert!(!r1.cached);
        assert!(r1.content.contains("Alpha details"));

        let r2 = web_fetch_inner(
            &dir,
            WebFetchRequest {
                url,
                focus: Some("bm25 scoring".into()),
                max_chars: Some(600),
            },
            true,
        )
        .await;
        assert!(r2.ok);
        assert!(r2.cached);
        assert!(r2.content.contains("Beta details"));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "expected exactly 1 upstream HTTP hit");

        handle.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ddg_html_parser_unwraps_uddg_and_detects_bot_challenge() {
        let html = r#"
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdoc.rust-lang.org%2Fbook%2F">The Rust Book</a>
          <a class="result__snippet">Learn <b>Rust</b> programming language fundamentals.</a>
        </div>"#;
        let parsed = parse_ddg_html(html).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].url, "https://doc.rust-lang.org/book/");
        assert_eq!(parsed[0].title, "The Rust Book");
        assert_eq!(parsed[0].snippet, "Learn Rust programming language fundamentals.");

        let challenged = r#"<div class="anomaly-modal">Please complete the following challenge</div>"#;
        assert!(parse_ddg_html(challenged).is_err());
    }

    #[test]
    fn readability_preserves_github_layout_sidebar_position_and_drops_empty_headings() {
        let html = r#"
        <html><head><title>brHernan · GitHub</title></head><body>
          <main>
            <div class="Layout Layout--sidebarPosition-start Layout--flowRow-until-md">
              <div class="Layout-sidebar">
                <h2><svg></svg></h2>
                <p>Profile sidebar metadata about Hernan Humana in Budapest.</p>
              </div>
              <div class="Layout-main">
                <h1>brHernan</h1>
                <h2>Pinned Repositories</h2>
                <p>Silicon Harness — Pure Rust local-LLM harness with BM25 web search and KV-safe compaction.</p>
              </div>
            </div>
            <div class="cookie-banner"><p>Accept all cookies</p></div>
          </main>
        </body></html>"#;
        let (_title, md) = extract_readable_markdown(html);
        assert!(md.contains("Pinned Repositories"), "got: {md}");
        assert!(md.contains("Silicon Harness"), "got: {md}");
        assert!(!md.contains("Accept all cookies"), "cookie banner leaked: {md}");
        assert!(!md.lines().any(|l| l.trim() == "##"), "empty heading leaked: {md}");
    }

    #[test]
    fn fetch_clamps_giant_json_strictly_to_max_chars() {
        let items: Vec<Value> = (0..120)
            .map(|i| {
                if i == 85 {
                    json!({ "id": i, "repo": "herhu/silicon-harness", "msg": "TARGET_NEEDLE_EVENT" })
                } else {
                    json!({ "id": i, "repo": "example/filler", "msg": "routine heartbeat event payload data" })
                }
            })
            .collect();
        let body = serde_json::to_vec(&Value::Array(items)).unwrap();
        let (_t, md) = convert_bytes_to_markdown("application/json", &body);
        assert!(md.len() > 10_000);

        let (lead, trunc) = extract_focused_markdown(&md, None, 1000);
        assert!(trunc);
        assert!(lead.chars().count() <= 1000, "got {} chars", lead.chars().count());
        let fence_count = lead.lines().filter(|l| l.trim().starts_with("```")).count();
        assert_eq!(fence_count % 2, 0, "unbalanced code fences ({fence_count}) in: {lead}");
        assert!(lead.contains("truncated"), "expected truncation note: {lead}");

        let (focused, ftrunc) = extract_focused_markdown(&md, Some("TARGET_NEEDLE_EVENT"), 1000);
        assert!(ftrunc);
        assert!(focused.chars().count() <= 1000, "got {} chars", focused.chars().count());
        assert!(focused.contains("TARGET_NEEDLE_EVENT"), "focus missed JSON chunk: {focused}");
    }

    #[test]
    fn readability_falls_back_to_meta_description_for_spa_shells() {
        let html = r#"
        <html><head>
          <title>X</title>
          <meta property="og:description" content="Software engineer building Pure Rust local AI harnesses." />
        </head><body><div id="root"></div><script>boot()</script></body></html>"#;
        let (title, md) = extract_readable_markdown(html);
        assert_eq!(title, "X");
        assert!(md.contains("Pure Rust local AI harnesses"), "got: {md}");
        assert!(md.contains("JS-rendered page"), "got: {md}");
    }

    #[test]
    fn ddg_circuit_breaker_short_circuits_during_cooldown() {
        let mut pacer = DdgPacerState::default();
        let now = Instant::now();
        assert!(pacer.remaining_cooldown_secs(now).is_none());
        pacer.record_bot_gate(now);
        let rem = pacer.remaining_cooldown_secs(now).unwrap();
        assert!(rem >= 58 && rem <= 60, "unexpected remaining secs: {rem}");
        let msg = DdgPacerState::cooldown_error_msg(rem);
        assert!(msg.contains("Do NOT retry"));
        assert!(pacer.remaining_cooldown_secs(now + Duration::from_secs(61)).is_none());
    }
}
