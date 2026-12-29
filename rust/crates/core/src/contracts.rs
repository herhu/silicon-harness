use crate::kv::{canonical_json_string, sha256_hex};
use crate::types::{Message, Role, ToolSpec};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// The ONLY 3 user-facing compaction knobs (replacing 17 interdependent settings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactConfig {
    pub auto_compact: bool,
    /// Percentage of usable context that triggers proactive compaction (clamped to 40..=92).
    pub trigger_percent: u8,
    /// Recent tail preserved verbatim in tokens (clamped to 512..=32_000).
    pub keep_recent_tokens: usize,
}

impl Default for CompactConfig {
    fn default() -> Self {
        Self {
            auto_compact: true,
            trigger_percent: 75,
            keep_recent_tokens: 6_000,
        }
    }
}

impl CompactConfig {
    pub fn validated(auto_compact: bool, trigger_percent: u8, keep_recent_tokens: usize) -> Self {
        Self {
            auto_compact,
            trigger_percent: trigger_percent.clamp(40, 92),
            keep_recent_tokens: keep_recent_tokens.clamp(512, 32_000),
        }
    }
}

#[derive(Debug, Error)]
pub enum ContractError {
    #[error("invalid token budget: context_limit ({context_limit}) must exceed reserved_output ({reserved_output}) + tool_overhead ({tool_overhead})")]
    InvalidBudget {
        context_limit: usize,
        reserved_output: usize,
        tool_overhead: usize,
    },
    #[error("prompt exceeds usable context budget: {prompt_tokens} > {usable_limit} tokens")]
    OverBudget {
        prompt_tokens: usize,
        usable_limit: usize,
    },
    #[error("frozen static prefix violated: expected hash {expected}, got {actual}")]
    PrefixMutated { expected: String, actual: String },
}

/// Compile-time/construction-verified context budget (Rattle-inspired `requires` contract).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenBudget {
    context_limit: usize,
    reserved_output: usize,
    tool_overhead: usize,
    trigger_percent: u8,
}

impl TokenBudget {
    pub fn new(
        context_limit: usize,
        reserved_output: usize,
        tool_overhead: usize,
        trigger_percent: u8,
    ) -> Result<Self, ContractError> {
        let overhead = reserved_output.saturating_add(tool_overhead);
        if context_limit <= overhead {
            return Err(ContractError::InvalidBudget {
                context_limit,
                reserved_output,
                tool_overhead,
            });
        }
        Ok(Self {
            context_limit,
            reserved_output,
            tool_overhead,
            trigger_percent: trigger_percent.clamp(40, 92),
        })
    }

    /// Auto-scales reserved output from model context length so users never have to tune it.
    pub fn auto_from_context(
        context_limit: usize,
        tool_overhead: usize,
        cfg: CompactConfig,
    ) -> Result<Self, ContractError> {
        let reserved = (context_limit / 16).clamp(512, 4_096);
        Self::new(context_limit, reserved, tool_overhead, cfg.trigger_percent)
    }

    pub fn context_limit(&self) -> usize {
        self.context_limit
    }

    pub fn reserved_output(&self) -> usize {
        self.reserved_output
    }

    pub fn tool_overhead(&self) -> usize {
        self.tool_overhead
    }

    /// Maximum tokens allowed for conversation messages (excluding output reserve & tool schemas).
    pub fn usable_message_limit(&self) -> usize {
        self.context_limit - self.reserved_output - self.tool_overhead
    }

    /// Token threshold at which proactive compaction triggers.
    pub fn trigger_tokens(&self) -> usize {
        (self.usable_message_limit() * usize::from(self.trigger_percent)) / 100
    }

    /// Target token floor after compaction (leaves headroom so compaction does not thrash).
    pub fn target_floor_tokens(&self) -> usize {
        (self.usable_message_limit() * 55) / 100
    }
}

/// Immutable, bit-perfect static prefix for local llama.cpp / MLX KV-cache hits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenPrefix {
    system_prompt: String,
    canonical_tools_json: String,
    hash: String,
    estimated_tokens: usize,
}

impl FrozenPrefix {
    pub fn freeze(system_prompt: impl Into<String>, tools: &[ToolSpec]) -> Self {
        let system_prompt = system_prompt.into();
        let canonical_tools_json = canonical_json_string(
            &serde_json::to_value(tools).unwrap_or(serde_json::Value::Array(Vec::new())),
        );
        let combined = format!("{system_prompt}\n--TOOLS--\n{canonical_tools_json}");
        let hash = sha256_hex(combined.as_bytes());
        let estimated_tokens = (combined.len() * 10).div_ceil(36);
        Self {
            system_prompt,
            canonical_tools_json,
            hash,
            estimated_tokens,
        }
    }

    pub fn system_prompt(&self) -> &str {
        &self.system_prompt
    }

    pub fn hash(&self) -> &str {
        &self.hash
    }

    pub fn estimated_tokens(&self) -> usize {
        self.estimated_tokens
    }

    pub fn verify_unchanged(&self, other: &FrozenPrefix) -> Result<(), ContractError> {
        if self.hash != other.hash {
            return Err(ContractError::PrefixMutated {
                expected: self.hash.clone(),
                actual: other.hash.clone(),
            });
        }
        Ok(())
    }
}

/// Type-state proof that a prompt fits inside `TokenBudget::usable_message_limit()`.
/// Only a `BoundedPrompt` should be dispatched to local inference in production loops.
#[derive(Debug, Clone)]
pub struct BoundedPrompt {
    messages: Vec<Message>,
    estimated_tokens: usize,
    budget: TokenBudget,
}

impl BoundedPrompt {
    /// Enforces `ensures: sum(m.estimated_tokens()) <= budget.usable_message_limit()`.
    pub fn try_seal(messages: Vec<Message>, budget: TokenBudget) -> Result<Self, ContractError> {
        let total = estimate_messages_tokens(&messages);
        let limit = budget.usable_message_limit();
        if total > limit {
            return Err(ContractError::OverBudget {
                prompt_tokens: total,
                usable_limit: limit,
            });
        }
        Ok(Self {
            messages,
            estimated_tokens: total,
            budget,
        })
    }

    /// Deterministic Tier-3 emergency rescue: guaranteed to produce a `BoundedPrompt`
    /// even when context is at 100%+ and the LLM cannot summarize.
    pub fn emergency_seal(mut messages: Vec<Message>, budget: TokenBudget) -> Self {
        let limit = budget.usable_message_limit();
        // Always retain index 0 if it's the static system prompt.
        let has_system = messages
            .first()
            .is_some_and(|m| m.role == Role::System);
        let start_drop_idx = usize::from(has_system);

        while estimate_messages_tokens(&messages) > limit && messages.len() > start_drop_idx + 1 {
            messages.remove(start_drop_idx);
        }

        // If even the single remaining non-system message exceeds limit, hard-truncate it cleanly.
        if estimate_messages_tokens(&messages) > limit {
            let sys_tokens = if has_system && messages.len() > 1 {
                messages[0].estimated_tokens()
            } else {
                0
            };
            if let Some(last) = messages.last_mut() {
                let allowed_tokens = limit.saturating_sub(sys_tokens).saturating_sub(32);
                let allowed_chars = (allowed_tokens * 3).max(64);
                if last.content.len() > allowed_chars {
                    let mut cut = allowed_chars;
                    while cut > 0 && !last.content.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    last.content.truncate(cut);
                    last.content.push_str("\n...[emergency-truncated to fit local KV limit]");
                }
            }
        }

        let estimated_tokens = estimate_messages_tokens(&messages);
        Self {
            messages,
            estimated_tokens,
            budget,
        }
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
    }

    pub fn into_messages(self) -> Vec<Message> {
        self.messages
    }

    pub fn estimated_tokens(&self) -> usize {
        self.estimated_tokens
    }

    pub fn budget(&self) -> TokenBudget {
        self.budget
    }
}

pub fn estimate_messages_tokens(messages: &[Message]) -> usize {
    messages.iter().map(Message::estimated_tokens).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn emergency_seal_never_exceeds_budget_for_any_history(
            msg_lens in prop::collection::vec(10usize..2000, 1..40),
            context_limit in 4000usize..64000,
        ) {
            let budget = TokenBudget::new(context_limit, 512, 256, 75).unwrap();
            let mut msgs = vec![Message::system("You are a concise local agent.")];
            for (i, len) in msg_lens.into_iter().enumerate() {
                let body = "x".repeat(len);
                if i % 2 == 0 {
                    msgs.push(Message::user(body));
                } else {
                    msgs.push(Message::assistant(body));
                }
            }
            let sealed = BoundedPrompt::emergency_seal(msgs, budget);
            prop_assert!(
                sealed.estimated_tokens() <= budget.usable_message_limit(),
                "sealed tokens {} exceeded usable limit {}",
                sealed.estimated_tokens(),
                budget.usable_message_limit()
            );
            prop_assert!(!sealed.messages().is_empty());
        }
    }
}
