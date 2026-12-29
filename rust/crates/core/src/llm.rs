use crate::kv::{canonical_json_value, strip_thinking_blocks};
use crate::types::{
    CompletionOutput, Message, NoThinkStrategy, Role, StreamTelemetry, ToolCall, ToolSpec,
};
use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;

#[derive(Debug, Clone)]
pub enum StreamDelta {
    Content(String),
    Reasoning(String),
}

#[derive(Debug, Clone)]
pub struct LlmClient {
    base_url: String,
    api_key: Option<String>,
    http: Client,
}

#[derive(Debug, Clone)]
pub struct CompletionRequest<'a> {
    pub model: &'a str,
    pub messages: &'a [Message],
    pub tools: &'a [ToolSpec],
    pub max_tokens: Option<usize>,
    pub temperature: Option<f32>,
    pub no_think: NoThinkStrategy,
    pub tool_choice: Option<&'a str>,
}

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    data: Vec<ModelEntry>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct ModelEntry {
    pub id: String,
}

impl LlmClient {
    pub fn new(base_url: impl Into<String>) -> Result<Self> {
        let api_key = std::env::var("LM_API_TOKEN")
            .or_else(|_| std::env::var("OPENAI_API_KEY"))
            .ok()
            .filter(|s| !s.trim().is_empty());
        Self::with_api_key(base_url, api_key)
    }

    pub fn with_api_key(base_url: impl Into<String>, api_key: Option<String>) -> Result<Self> {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(300))
            .build()?;
        Ok(Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            api_key: api_key.filter(|s| !s.trim().is_empty()),
            http,
        })
    }

    pub fn lm_studio_default() -> Result<Self> {
        let url = std::env::var("LMSTUDIO_BASE_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:1234/v1".to_string());
        Self::new(url)
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub async fn list_models(&self) -> Result<Vec<ModelEntry>> {
        let url = format!("{}/models", self.base_url);
        let mut req = self.http.get(&url);
        if let Some(key) = &self.api_key {
            req = req.bearer_auth(key);
        }
        let resp = req
            .send()
            .await
            .with_context(|| format!("failed to reach LM Studio at {url}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            bail!("GET {url} returned {status}: {body}");
        }
        let parsed: ModelsResponse = resp.json().await?;
        Ok(parsed.data)
    }

    /// Streams `/v1/chat/completions` over SSE, measuring exact TTFT (ms),
    /// stripping thinking spans cleanly, and applying Pi's truncation-poisoning guard.
    pub async fn stream_chat(&self, req: CompletionRequest<'_>) -> Result<CompletionOutput> {
        self.stream_chat_with_deltas(req, None).await
    }

    /// Streams `/v1/chat/completions` and forwards live token deltas to `delta_tx` as they arrive.
    pub async fn stream_chat_with_deltas(
        &self,
        req: CompletionRequest<'_>,
        delta_tx: Option<UnboundedSender<StreamDelta>>,
    ) -> Result<CompletionOutput> {
        let url = format!("{}/chat/completions", self.base_url);
        let mut wire_messages: Vec<Value> = req
            .messages
            .iter()
            .enumerate()
            .map(|(idx, m)| {
                let is_last = idx + 1 == req.messages.len();
                let mut content = m.content.clone();
                if is_last
                    && m.role == Role::User
                    && req.no_think == NoThinkStrategy::SoftNoThinkDirective
                    && !content.contains("/no_think")
                {
                    content.push_str("\n/no_think");
                }
                let mut obj = Map::new();
                obj.insert(
                    "role".to_string(),
                    Value::String(match m.role {
                        Role::System => "system".to_string(),
                        Role::User => "user".to_string(),
                        Role::Assistant => "assistant".to_string(),
                        Role::Tool => "tool".to_string(),
                    }),
                );
                obj.insert("content".to_string(), Value::String(content));
                if let Some(name) = &m.name {
                    obj.insert("name".to_string(), Value::String(name.clone()));
                }
                if let Some(id) = &m.tool_call_id {
                    obj.insert("tool_call_id".to_string(), Value::String(id.clone()));
                }
                if !m.tool_calls.is_empty() {
                    let tcs: Vec<Value> = m
                        .tool_calls
                        .iter()
                        .map(|tc| {
                            json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": tc.arguments,
                                }
                            })
                        })
                        .collect();
                    obj.insert("tool_calls".to_string(), Value::Array(tcs));
                }
                Value::Object(obj)
            })
            .collect();

        let mut payload = Map::new();
        payload.insert("model".to_string(), Value::String(req.model.to_string()));
        payload.insert("messages".to_string(), Value::Array(std::mem::take(&mut wire_messages)));
        payload.insert("stream".to_string(), Value::Bool(true));
        payload.insert(
            "stream_options".to_string(),
            json!({ "include_usage": true }),
        );
        if let Some(mt) = req.max_tokens {
            payload.insert("max_tokens".to_string(), Value::from(mt as u64));
        }
        if let Some(t) = req.temperature {
            payload.insert("temperature".to_string(), Value::from(t));
        }
        if !req.tools.is_empty() {
            let wire_tools: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": canonical_json_value(&t.parameters),
                        }
                    })
                })
                .collect();
            payload.insert("tools".to_string(), Value::Array(wire_tools));
            if let Some(tc) = req.tool_choice {
                payload.insert("tool_choice".to_string(), Value::String(tc.to_string()));
            }
        }

        // Apply model-safe no-think strategy (never combine conflicting flags!).
        match req.no_think {
            NoThinkStrategy::None | NoThinkStrategy::SoftNoThinkDirective => {}
            NoThinkStrategy::ReasoningEffortNone => {
                payload.insert(
                    "reasoning_effort".to_string(),
                    Value::String("none".to_string()),
                );
            }
            NoThinkStrategy::ChatTemplateDisableThinking => {
                payload.insert(
                    "chat_template_kwargs".to_string(),
                    json!({ "enable_thinking": false }),
                );
            }
        }

        let t0 = Instant::now();
        let mut http_req = self.http.post(&url).json(&Value::Object(payload));
        if let Some(key) = &self.api_key {
            http_req = http_req.bearer_auth(key);
        }
        let resp = http_req
            .send()
            .await
            .with_context(|| format!("POST {url} failed"))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            bail!("HTTP {status}: {body}");
        }

        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        let mut ttft_ms: Option<f64> = None;
        let mut content_acc = String::new();
        let mut reasoning_acc = String::new();
        let mut finish_reason: Option<String> = None;
        let mut prompt_tokens: Option<usize> = None;
        let mut completion_tokens: Option<usize> = None;

        // Index -> (id, name, arguments)
        let mut tc_map: BTreeMap<usize, (String, String, String)> = BTreeMap::new();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk?;
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = buf.find('\n') {
                let line = buf[..nl].trim().to_string();
                buf.drain(..=nl);
                if line.is_empty() || !line.starts_with("data:") {
                    continue;
                }
                let data = line.trim_start_matches("data:").trim();
                if data == "[DONE]" {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(data) else {
                    continue;
                };

                if let Some(u) = val.get("usage") {
                    if let Some(pt) = u.get("prompt_tokens").and_then(Value::as_u64) {
                        prompt_tokens = Some(pt as usize);
                    }
                    if let Some(ct) = u.get("completion_tokens").and_then(Value::as_u64) {
                        completion_tokens = Some(ct as usize);
                    }
                }

                if let Some(choice) = val.get("choices").and_then(|c| c.get(0)) {
                    if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
                        finish_reason = Some(fr.to_string());
                    }
                    if let Some(delta) = choice.get("delta") {
                        if let Some(c) = delta.get("content").and_then(Value::as_str) {
                            if !c.is_empty() && ttft_ms.is_none() {
                                ttft_ms = Some(t0.elapsed().as_secs_f64() * 1000.0);
                            }
                            if !c.is_empty()
                                && let Some(tx) = &delta_tx
                            {
                                let _ = tx.send(StreamDelta::Content(c.to_string()));
                            }
                            content_acc.push_str(c);
                        }
                        for rkey in ["reasoning_content", "reasoning"] {
                            if let Some(r) = delta.get(rkey).and_then(Value::as_str) {
                                if !r.is_empty() && ttft_ms.is_none() {
                                    ttft_ms = Some(t0.elapsed().as_secs_f64() * 1000.0);
                                }
                                if !r.is_empty()
                                    && let Some(tx) = &delta_tx
                                {
                                    let _ = tx.send(StreamDelta::Reasoning(r.to_string()));
                                }
                                reasoning_acc.push_str(r);
                            }
                        }
                        if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                            for tc in tcs {
                                if ttft_ms.is_none() {
                                    ttft_ms = Some(t0.elapsed().as_secs_f64() * 1000.0);
                                }
                                let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0)
                                    as usize;
                                let entry = tc_map.entry(idx).or_insert_with(|| {
                                    (format!("call_{idx}"), String::new(), String::new())
                                });
                                if let Some(id) = tc.get("id").and_then(Value::as_str)
                                    && !id.is_empty()
                                {
                                    entry.0 = id.to_string();
                                }
                                if let Some(func) = tc.get("function") {
                                    if let Some(name) = func.get("name").and_then(Value::as_str) {
                                        entry.1.push_str(name);
                                    }
                                    if let Some(args) =
                                        func.get("arguments").and_then(Value::as_str)
                                    {
                                        entry.2.push_str(args);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let ttft_ms = ttft_ms.unwrap_or(total_ms);

        let (clean_content, inline_reasoning) = strip_thinking_blocks(&content_acc);
        if !inline_reasoning.is_empty() {
            if !reasoning_acc.is_empty() {
                reasoning_acc.push('\n');
            }
            reasoning_acc.push_str(&inline_reasoning);
        }

        let mut tool_calls: Vec<ToolCall> = tc_map
            .into_values()
            .filter(|(_, name, _)| !name.is_empty())
            .map(|(id, name, arguments)| ToolCall {
                id,
                name,
                arguments,
            })
            .collect();

        // Pi's truncation-poisoning guard: if the completion was cut off at max_tokens,
        // NEVER execute partially-streamed tool calls.
        let mut truncated_tool_calls_discarded = 0usize;
        if finish_reason.as_deref() == Some("length") && !tool_calls.is_empty() {
            truncated_tool_calls_discarded = tool_calls.len();
            tool_calls.clear();
        }

        let gen_sec = ((total_ms - ttft_ms).max(1.0)) / 1000.0;
        let tokens_per_sec = completion_tokens.map(|ct| ct as f64 / gen_sec);

        Ok(CompletionOutput {
            content: clean_content,
            reasoning: reasoning_acc,
            tool_calls,
            telemetry: StreamTelemetry {
                ttft_ms,
                total_ms,
                prompt_tokens,
                completion_tokens,
                tokens_per_sec,
                finish_reason,
                truncated_tool_calls_discarded,
            },
        })
    }
}

/// Hermes-style schema coercion layer: repairs common local/open-model JSON drift
/// (e.g., `"42"` -> `42`, `"true"` -> `true`, stringified JSON objects/arrays).
pub fn coerce_arguments(args: &Value, schema: &Value) -> Value {
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return args.clone();
    };
    let Some(obj) = args.as_object() else {
        return args.clone();
    };

    let mut out = Map::new();
    for (k, v) in obj {
        let coerced = if let Some(prop_schema) = props.get(k) {
            coerce_value(v, prop_schema)
        } else {
            v.clone()
        };
        out.insert(k.clone(), coerced);
    }
    Value::Object(out)
}

fn coerce_value(v: &Value, schema: &Value) -> Value {
    let expected = schema.get("type").and_then(Value::as_str).unwrap_or("");
    match (expected, v) {
        ("integer", Value::String(s)) => s
            .trim()
            .parse::<i64>()
            .map(Value::from)
            .unwrap_or_else(|_| v.clone()),
        ("number", Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number)
            .unwrap_or_else(|| v.clone()),
        ("boolean", Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" => Value::Bool(true),
            "false" | "0" | "no" => Value::Bool(false),
            _ => v.clone(),
        },
        ("object" | "array", Value::String(s)) => {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| v.clone())
        }
        ("string", Value::Number(n)) => Value::String(n.to_string()),
        ("string", Value::Bool(b)) => Value::String(b.to_string()),
        _ => v.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coerces_local_model_schema_drift() {
        let schema = json!({
            "type": "object",
            "properties": {
                "limit": { "type": "integer" },
                "recursive": { "type": "boolean" },
                "filters": { "type": "array" }
            }
        });
        let raw = json!({
            "limit": "42",
            "recursive": "true",
            "filters": "[\"a\",\"b\"]"
        });
        let fixed = coerce_arguments(&raw, &schema);
        assert_eq!(fixed["limit"], json!(42));
        assert_eq!(fixed["recursive"], json!(true));
        assert_eq!(fixed["filters"], json!(["a", "b"]));
    }
}
