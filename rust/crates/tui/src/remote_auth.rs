use chrono::Utc;
use std::io::Read;
use std::time::{Duration, Instant};

pub const DEFAULT_PAIR_TTL_SECS: u64 = 120;
pub const COOKIE_NAME: &str = "sh_remote";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairError {
    AlreadyPaired,
    InvalidOrExpired,
}

#[derive(Debug)]
pub struct RemoteAuthState {
    pub pairing_token: Option<String>,
    pub pairing_expires_at: Instant,
    pub pairing_expires_at_ms: i64,
    pub paired_session_token: Option<String>,
    pub paired_device_label: Option<String>,
    pub paired_at_ms: Option<i64>,
    pub blocked_attempts: u32,
    pub last_blocked_at_ms: Option<i64>,
    pub control_token: String,
}

impl RemoteAuthState {
    pub fn new(ttl_secs: u64) -> Self {
        let now_ms = Utc::now().timestamp_millis();
        Self {
            pairing_token: Some(mint_secret_hex()),
            pairing_expires_at: Instant::now() + Duration::from_secs(ttl_secs),
            pairing_expires_at_ms: now_ms + (ttl_secs as i64) * 1000,
            paired_session_token: None,
            paired_device_label: None,
            paired_at_ms: None,
            blocked_attempts: 0,
            last_blocked_at_ms: None,
            control_token: mint_secret_hex(),
        }
    }

    pub fn mint_new_pairing(&mut self, ttl_secs: u64) -> String {
        let tok = mint_secret_hex();
        let now_ms = Utc::now().timestamp_millis();
        self.pairing_token = Some(tok.clone());
        self.pairing_expires_at = Instant::now() + Duration::from_secs(ttl_secs);
        self.pairing_expires_at_ms = now_ms + (ttl_secs as i64) * 1000;
        self.paired_session_token = None;
        self.paired_device_label = None;
        self.paired_at_ms = None;
        self.blocked_attempts = 0;
        self.last_blocked_at_ms = None;
        tok
    }

    #[allow(dead_code)]
    pub fn revoke(&mut self) {
        self.pairing_token = None;
        self.paired_session_token = None;
        self.paired_device_label = None;
        self.paired_at_ms = None;
    }

    pub fn try_pair(&mut self, candidate_token: &str, device_label: &str) -> Result<String, PairError> {
        // Strict 1:1 lock: any second device gets HTTP 403 immediately
        if self.paired_session_token.is_some() {
            self.blocked_attempts = self.blocked_attempts.saturating_add(1);
            self.last_blocked_at_ms = Some(Utc::now().timestamp_millis());
            return Err(PairError::AlreadyPaired);
        }

        let Some(expected) = self.pairing_token.as_deref() else {
            return Err(PairError::InvalidOrExpired);
        };
        if Instant::now() > self.pairing_expires_at {
            self.pairing_token = None;
            return Err(PairError::InvalidOrExpired);
        }
        if !ct_eq(expected.as_bytes(), candidate_token.trim().as_bytes()) {
            return Err(PairError::InvalidOrExpired);
        }

        // Single-use token consumed immediately on first valid scan
        self.pairing_token = None;
        let session = mint_secret_hex();
        self.paired_session_token = Some(session.clone());
        self.paired_device_label = Some(sanitize_device_label(device_label));
        self.paired_at_ms = Some(Utc::now().timestamp_millis());
        Ok(session)
    }

    pub fn verify_cookie(&self, cookie_header: Option<&str>) -> bool {
        let Some(expected) = self.paired_session_token.as_deref() else {
            return false;
        };
        let Some(raw) = cookie_header else {
            return false;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some(val) = trimmed.strip_prefix(&format!("{COOKIE_NAME}="))
                && ct_eq(expected.as_bytes(), val.trim().as_bytes())
            {
                return true;
            }
        }
        false
    }

    pub fn verify_control_token(&self, candidate: Option<&str>) -> bool {
        let Some(c) = candidate else {
            return false;
        };
        ct_eq(self.control_token.as_bytes(), c.trim().as_bytes())
    }
}

pub fn mint_secret_hex() -> String {
    let mut bytes = [0u8; 32];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom")
        && f.read_exact(&mut bytes).is_ok()
    {
        return hex::encode(bytes);
    }
    let u1 = uuid::Uuid::new_v4();
    let u2 = uuid::Uuid::new_v4();
    bytes[..16].copy_from_slice(u1.as_bytes());
    bytes[16..].copy_from_slice(u2.as_bytes());
    hex::encode(bytes)
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn parse_device_label(user_agent: Option<&str>) -> String {
    let ua = user_agent.unwrap_or("").to_lowercase();
    let device = if ua.contains("iphone") {
        "iPhone"
    } else if ua.contains("ipad") {
        "iPad"
    } else if ua.contains("android") {
        "Android"
    } else if ua.contains("macintosh") {
        "Mac"
    } else {
        "Phone"
    };
    let browser = if ua.contains("crios") || ua.contains("chrome") {
        "Chrome"
    } else if ua.contains("fxios") || ua.contains("firefox") {
        "Firefox"
    } else if ua.contains("safari") {
        "Safari"
    } else {
        "Browser"
    };
    format!("{device} {browser}")
}

fn sanitize_device_label(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == ' ' || *c == '-' || *c == '_')
        .take(40)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Phone Browser".into()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_one_to_one_pairing_lifecycle() {
        let mut auth = RemoteAuthState::new(120);
        let tok = auth.pairing_token.clone().unwrap();
        assert_eq!(tok.len(), 64);

        // Wrong token rejected
        assert_eq!(auth.try_pair("deadbeef", "iPhone Safari"), Err(PairError::InvalidOrExpired));

        // First device pairs and locks 1:1
        let cookie = auth.try_pair(&tok, "iPhone Safari").unwrap();
        assert_eq!(cookie.len(), 64);
        assert!(auth.verify_cookie(Some(&format!("foo=bar; {COOKIE_NAME}={cookie}"))));
        assert!(!auth.verify_cookie(Some(&format!("{COOKIE_NAME}=wrong"))));

        // Second device blocked with AlreadyPaired (403)
        assert_eq!(auth.try_pair(&tok, "Android Chrome"), Err(PairError::AlreadyPaired));
        assert_eq!(auth.blocked_attempts, 1);

        // Revoke invalidates active cookie immediately
        auth.revoke();
        assert!(!auth.verify_cookie(Some(&format!("{COOKIE_NAME}={cookie}"))));

        // Mint fresh pairing resets lock and works once
        let tok2 = auth.mint_new_pairing(120);
        assert_ne!(tok2, tok);
        assert_eq!(auth.blocked_attempts, 0);
        assert!(auth.try_pair(&tok2, "iPhone Safari").is_ok());
    }

    #[test]
    fn expired_token_rejected() {
        let mut auth = RemoteAuthState::new(0);
        auth.pairing_expires_at = Instant::now() - Duration::from_secs(1);
        let tok = auth.pairing_token.clone().unwrap();
        assert_eq!(auth.try_pair(&tok, "iPhone Safari"), Err(PairError::InvalidOrExpired));
    }
}
