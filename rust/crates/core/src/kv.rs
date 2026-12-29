use crate::types::{Message, Role};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Bit-perfect canonical JSON serialization: recursively sorts all object keys
/// so local llama.cpp / MLX KV caches NEVER suffer spurious prefix misses
/// due to HashMap key ordering jitter (Hermes pattern).
pub fn canonical_json_value(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut sorted = BTreeMap::new();
            for (k, val) in map {
                sorted.insert(k.clone(), canonical_json_value(val));
            }
            let mut out = Map::new();
            for (k, val) in sorted {
                out.insert(k, val);
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonical_json_value).collect()),
        other => other.clone(),
    }
}

pub fn canonical_json_string(v: &Value) -> String {
    serde_json::to_string(&canonical_json_value(v)).unwrap_or_else(|_| "{}".to_string())
}

/// Strips `<think>...</think>`, `<reasoning>...</reasoning>`, `[THINK]...[/THINK]`,
/// Kimi `◁think▷...◁/think▷`, and gpt-oss Harmony analysis channels from persisted
/// assistant messages so thinking traces NEVER re-enter history or pollute KV cache
/// (Gemini CLI + context-compressor lesson).
pub fn strip_thinking_blocks(text: &str) -> (String, String) {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let pats = PATTERNS.get_or_init(|| {
        vec![
            Regex::new(r"(?s)<think>(.*?)</think>").unwrap(),
            Regex::new(r"(?s)<reasoning>(.*?)</reasoning>").unwrap(),
            Regex::new(r"(?s)\[THINK\](.*?)\[/THINK\]").unwrap(),
            Regex::new(r"(?s)◁think▷(.*?)◁/think▷").unwrap(),
            Regex::new(r"(?s)<\|channel\|>analysis<\|message\|>(.*?)<\|end\|>").unwrap(),
        ]
    });

    let mut clean = text.to_string();
    let mut extracted = Vec::new();

    // Strip LM Studio's internal synthetic reasoning span marker:
    // "<reasoning>__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_<hex>__<visible>"
    static LMS_SYNTH: OnceLock<Regex> = OnceLock::new();
    let synth_re = LMS_SYNTH.get_or_init(|| {
        Regex::new(r"__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_[0-9a-fA-F]+__").unwrap()
    });
    if let Some(last_match) = synth_re.find_iter(&clean).last() {
        let reasoning_part = clean[..last_match.start()].trim();
        if !reasoning_part.is_empty() {
            extracted.push(reasoning_part.to_string());
        }
        clean = clean[last_match.end()..].to_string();
    }

    for re in pats {
        for cap in re.captures_iter(&clean) {
            if let Some(m) = cap.get(1) {
                let s = m.as_str().trim();
                if !s.is_empty() {
                    extracted.push(s.to_string());
                }
            }
        }
        clean = re.replace_all(&clean, "").to_string();
    }

    // Handle truncated unclosed `<think>` at end of stream cleanly.
    for open in ["<think>", "<reasoning>", "[THINK]", "◁think▷"] {
        if let Some(idx) = clean.find(open) {
            let tail = clean[idx + open.len()..].trim();
            if !tail.is_empty() {
                extracted.push(tail.to_string());
            }
            clean.truncate(idx);
        }
    }

    (clean.trim().to_string(), extracted.join("\n"))
}

/// Normalizes a message list for maximum local KV-cache reuse:
/// - Strips thinking spans from assistant history
/// - Re-serializes tool call arguments with sorted canonical JSON keys
pub fn normalize_for_kv(messages: &[Message]) -> Vec<Message> {
    messages
        .iter()
        .map(|m| {
            let mut copy = m.clone();
            if copy.role == Role::Assistant {
                let (clean, _) = strip_thinking_blocks(&copy.content);
                copy.content = clean;
                for tc in &mut copy.tool_calls {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&tc.arguments) {
                        tc.arguments = canonical_json_string(&parsed);
                    }
                }
            }
            copy
        })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KvAuditEvent {
    pub turn: usize,
    pub total_prompt_tokens: usize,
    pub reused_prefix_tokens: usize,
    pub invalidated_tokens: usize,
    pub prefix_hit_ratio: f64,
}

/// Pi-inspired per-turn KV-cache prefix auditor: computes exact longest common
/// message prefix across turns so cache-breaking bugs are visible immediately.
#[derive(Debug, Default, Clone)]
pub struct KvPrefixAuditor {
    last_message_hashes: Vec<(String, usize)>,
    turn: usize,
    pub events: Vec<KvAuditEvent>,
}

impl KvPrefixAuditor {
    pub fn record_turn(&mut self, messages: &[Message]) -> KvAuditEvent {
        self.turn += 1;
        let current: Vec<(String, usize)> = messages
            .iter()
            .map(|m| {
                let bytes = canonical_json_string(
                    &serde_json::to_value(m).unwrap_or(Value::Null),
                );
                (sha256_hex(bytes.as_bytes()), m.estimated_tokens())
            })
            .collect();

        let total_prompt_tokens: usize = current.iter().map(|(_, t)| *t).sum();
        let mut reused_prefix_tokens = 0usize;
        for (prev, cur) in self.last_message_hashes.iter().zip(current.iter()) {
            if prev.0 == cur.0 {
                reused_prefix_tokens += cur.1;
            } else {
                break;
            }
        }
        let prev_total: usize = self.last_message_hashes.iter().map(|(_, t)| *t).sum();
        let invalidated_tokens = prev_total.saturating_sub(reused_prefix_tokens);
        let prefix_hit_ratio = if total_prompt_tokens == 0 {
            1.0
        } else {
            reused_prefix_tokens as f64 / total_prompt_tokens as f64
        };

        let ev = KvAuditEvent {
            turn: self.turn,
            total_prompt_tokens,
            reused_prefix_tokens,
            invalidated_tokens,
            prefix_hit_ratio,
        };
        self.last_message_hashes = current;
        self.events.push(ev.clone());
        ev
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ToolCall;

    #[test]
    fn canonical_json_is_key_order_independent() {
        let a: Value = serde_json::json!({"z": 1, "a": {"d": 4, "b": 2}});
        let b: Value = serde_json::json!({"a": {"b": 2, "d": 4}, "z": 1});
        assert_eq!(canonical_json_string(&a), canonical_json_string(&b));
    }

    #[test]
    fn strip_thinking_handles_closed_and_truncated_tags() {
        let (clean, think) = strip_thinking_blocks("<think>secret plan</think>\nFinal answer.");
        assert_eq!(clean, "Final answer.");
        assert_eq!(think, "secret plan");

        let (clean2, think2) = strip_thinking_blocks("Prefix<think>unclosed runaway reasoning");
        assert_eq!(clean2, "Prefix");
        assert_eq!(think2, "unclosed runaway reasoning");
    }

    #[test]
    fn kv_auditor_detects_prefix_hit_and_invalidation() {
        let mut auditor = KvPrefixAuditor::default();
        let m1 = vec![Message::system("sys"), Message::user("hi")];
        let e1 = auditor.record_turn(&m1);
        assert_eq!(e1.reused_prefix_tokens, 0);

        let m2 = vec![
            Message::system("sys"),
            Message::user("hi"),
            Message::assistant_with_tools(
                "ok",
                vec![ToolCall {
                    id: "1".into(),
                    name: "read".into(),
                    arguments: r#"{"a":1}"#.into(),
                }],
            ),
        ];
        let e2 = auditor.record_turn(&m2);
        assert_eq!(e2.invalidated_tokens, 0);
        assert!(e2.prefix_hit_ratio > 0.3);

        // Mutating system prompt breaks entire prefix.
        let m3 = vec![Message::system("sys-mutated"), Message::user("hi")];
        let e3 = auditor.record_turn(&m3);
        assert_eq!(e3.reused_prefix_tokens, 0);
        assert!(e3.invalidated_tokens > 0);
    }
}
