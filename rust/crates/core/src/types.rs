use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// Canonical JSON string of arguments.
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCall>,
}

impl Message {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: Role::System,
            content: content.into(),
            name: None,
            tool_call_id: None,
            tool_calls: Vec::new(),
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
            name: None,
            tool_call_id: None,
            tool_calls: Vec::new(),
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            name: None,
            tool_call_id: None,
            tool_calls: Vec::new(),
        }
    }

    pub fn assistant_with_tools(content: impl Into<String>, tool_calls: Vec<ToolCall>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            name: None,
            tool_call_id: None,
            tool_calls,
        }
    }

    pub fn tool(
        tool_call_id: impl Into<String>,
        name: impl Into<String>,
        content: impl Into<String>,
    ) -> Self {
        Self {
            role: Role::Tool,
            content: content.into(),
            name: Some(name.into()),
            tool_call_id: Some(tool_call_id.into()),
            tool_calls: Vec::new(),
        }
    }

    /// Fast, conservative token estimator (~3.6 chars/token + message framing overhead).
    /// Slightly overestimates so we stay safely inside local KV limits.
    pub fn estimated_tokens(&self) -> usize {
        let mut chars = self.content.len() + 16;
        if let Some(n) = &self.name {
            chars += n.len();
        }
        for tc in &self.tool_calls {
            chars += tc.name.len() + tc.arguments.len() + 24;
        }
        (chars * 10).div_ceil(36)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

impl ToolSpec {
    pub fn estimated_tokens(&self) -> usize {
        let raw = serde_json::to_string(self).unwrap_or_default();
        (raw.len() * 10).div_ceil(36)
    }
}

/// How to request non-thinking (fast auxiliary) responses from a local model
/// without triggering Jinja template conflicts (e.g. enable_thinking=false + reasoning_effort=high).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoThinkStrategy {
    /// Do not inject extra reasoning flags.
    None,
    /// `reasoning_effort: "none"` (OpenAI / llama.cpp harmonized flag).
    ReasoningEffortNone,
    /// `chat_template_kwargs: { enable_thinking: false }` (Qwen3/Qwen4 Jinja templates).
    ChatTemplateDisableThinking,
    /// Append `/no_think` directive to user message (soft Qwen directive).
    SoftNoThinkDirective,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelProfile {
    pub model_id: String,
    pub context_length: usize,
    pub safe_no_think: NoThinkStrategy,
    pub supports_native_tools: bool,
    pub strips_think_tags: bool,
    pub needs_schema_coercion: bool,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamTelemetry {
    pub ttft_ms: f64,
    pub total_ms: f64,
    pub prompt_tokens: Option<usize>,
    pub completion_tokens: Option<usize>,
    pub tokens_per_sec: Option<f64>,
    pub finish_reason: Option<String>,
    pub truncated_tool_calls_discarded: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletionOutput {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCall>,
    pub telemetry: StreamTelemetry,
}
