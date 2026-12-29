//! Content-level secret redaction engine (v3.0).
//! Scrubs private keys, cloud tokens, PATs, JWTs, credentialed DB URIs, and high-entropy
//! secret assignments BEFORE tool output enters LLM context.

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionReport {
    pub redacted_text: String,
    pub count: usize,
    pub kinds: Vec<String>,
}

struct SecretRule {
    kind: &'static str,
    regex: Regex,
}

fn secret_rules() -> &'static [SecretRule] {
    static RULES: OnceLock<Vec<SecretRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            SecretRule {
                kind: "pem_private_key",
                regex: Regex::new(
                    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,}?-----END [A-Z0-9 ]*PRIVATE KEY-----",
                )
                .expect("valid pem regex"),
            },
            SecretRule {
                kind: "aws_access_key",
                regex: Regex::new(r"\b(?:AKIA|ASIA|A3T[A-Z0-9])[0-9A-Z]{16}\b")
                    .expect("valid aws regex"),
            },
            SecretRule {
                kind: "github_pat",
                regex: Regex::new(r"\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,})\b")
                    .expect("valid github pat regex"),
            },
            SecretRule {
                kind: "google_api_key",
                regex: Regex::new(r"\bAIza[0-9A-Za-z_-]{35}\b").expect("valid google key regex"),
            },
            SecretRule {
                kind: "slack_token",
                regex: Regex::new(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b").expect("valid slack regex"),
            },
            SecretRule {
                kind: "api_bearer_sk",
                regex: Regex::new(r"\bsk-(?:lm-|proj-|live-|test-|ant-)?[A-Za-z0-9_-]{20,}\b")
                    .expect("valid sk regex"),
            },
            SecretRule {
                kind: "jwt_token",
                regex: Regex::new(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")
                    .expect("valid jwt regex"),
            },
            SecretRule {
                kind: "db_uri_password",
                regex: Regex::new(r"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)://[^:\s/]+:[^@\s/]{4,}@")
                    .expect("valid db uri regex"),
            },
            SecretRule {
                kind: "secret_assignment",
                regex: Regex::new(
                    r#"(?i)\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db[_-]?pass(?:word)?|password)\s*[:=]\s*["']?[A-Za-z0-9+/=._-]{16,}["']?"#,
                )
                .expect("valid assignment regex"),
            },
        ]
    })
}

fn short_hash(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    hex::encode(h.finalize())[..8].to_string()
}

/// Redacts all detected secret content deterministically with `[REDACTED:<kind>:sha256:<8hex>]`.
pub fn redact_secrets(input: &str) -> RedactionReport {
    let mut current = input.to_string();
    let mut total = 0usize;
    let mut kinds = BTreeSet::new();

    for rule in secret_rules() {
        let mut local_count = 0usize;
        let replaced = rule.regex.replace_all(&current, |caps: &regex::Captures| {
            let matched = caps.get(0).map(|m| m.as_str()).unwrap_or("");
            if matched.contains("[REDACTED:") {
                return matched.to_string();
            }
            local_count += 1;
            format!("[REDACTED:{}:sha256:{}]", rule.kind, short_hash(matched))
        });
        if local_count > 0 {
            total += local_count;
            kinds.insert(rule.kind.to_string());
            current = replaced.into_owned();
        }
    }

    RedactionReport {
        redacted_text: current,
        count: total,
        kinds: kinds.into_iter().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_keys_pats_jwts_and_pem_blocks_deterministically() {
        let raw = "AWS=AKIAIOSFODNN7EXAMPLE\n\
                   GH=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD\n\
                   SK=sk-lm-abcdefghijklmnopqrstuvwxyz123456\n\
                   JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c\n\
                   -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAn0123456789abcdef\n-----END RSA PRIVATE KEY-----\n\
                   safe_value=hello_world";
        let rep = redact_secrets(raw);
        assert_eq!(rep.count, 5);
        assert!(!rep.redacted_text.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!rep.redacted_text.contains("ghp_1234567890"));
        assert!(!rep.redacted_text.contains("sk-lm-abcdef"));
        assert!(!rep.redacted_text.contains("MIIEpAIBAAKCAQEAn"));
        assert!(rep.redacted_text.contains("safe_value=hello_world"));
        assert!(rep.redacted_text.contains("[REDACTED:aws_access_key:sha256:"));
    }
}
