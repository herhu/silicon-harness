export type ExecutionPhase = "fast_exec" | "deep_reason";

export interface PhaseDecision {
  phase: ExecutionPhase;
  reason: string;
  thinkingCap: number;
  temperature: number;
  repeatPenalty: number;
  tailDirective: string;
}

const DEEP_INTENT_RE =
  /\b(why|analyze|analyse|explain|architect|design|plan|compare|trade-?off|debug|root\s*cause|reverse|decompile|security|audit|strategy|investigate|how\s+does)\b/i;

const FAST_EXEC_RE =
  /^(run\s+it|continue|go|next|retry|do\s+it|ok|yes|proceed|check\b|test\b|install\b|execute\b|show\b|list\b|find\b|grep\b|pull\b|push\b|commit\b|status\b)/i;

/**
 * Adaptive 2-Phase Router:
 * Automatically switches between `FAST_EXEC` (tight 384-tok thinking cap for tool/continuation turns)
 * and `DEEP_REASON` (full mastered loop budget for complex analysis/planning) WITHOUT mutating the
 * Frozen KV Prefix (`messages[0]`), so `f_keep` KV reuse stays near 100%.
 */
export function selectAdaptivePhase(
  userText: string,
  configuredMaxThinking: number,
  options: {
    isPlanTurn?: boolean;
    hasActiveApprovedPlan?: boolean;
    isRecovery?: boolean;
  } = {},
): PhaseDecision {
  const fullCap = Math.max(0, configuredMaxThinking);
  const fastCap = fullCap === 0 ? 0 : Math.min(fullCap, 384);
  const trimmed = userText.trim();

  if (options.isPlanTurn) {
    return {
      phase: "deep_reason",
      reason: "planning",
      thinkingCap: fullCap,
      temperature: 0.55,
      repeatPenalty: 1.12,
      tailDirective: "",
    };
  }

  if (options.isRecovery) {
    return {
      phase: "fast_exec",
      reason: "loop-recovery",
      thinkingCap: fastCap,
      temperature: 0.5,
      repeatPenalty: 1.15,
      tailDirective: "",
    };
  }

  // Short continuation / execution prompts -> FAST_EXEC (saves 75-90% of thinking latency)
  if (
    FAST_EXEC_RE.test(trimmed) ||
    (options.hasActiveApprovedPlan && trimmed.length < 140 && !DEEP_INTENT_RE.test(trimmed)) ||
    (trimmed.length > 0 && trimmed.length <= 48 && !DEEP_INTENT_RE.test(trimmed))
  ) {
    return {
      phase: "fast_exec",
      reason: options.hasActiveApprovedPlan ? "approved-plan-step" : "direct-exec",
      thinkingCap: fastCap,
      temperature: 0.45,
      repeatPenalty: 1.12,
      tailDirective:
        "[MODE: FAST_EXEC — Think only briefly (<300 tok), then immediately call the tool or give the direct result.]",
    };
  }

  if (DEEP_INTENT_RE.test(trimmed) || trimmed.length > 180) {
    return {
      phase: "deep_reason",
      reason: "deep-analysis",
      thinkingCap: fullCap,
      temperature: 0.6,
      repeatPenalty: 1.12,
      tailDirective: "",
    };
  }

  return {
    phase: "fast_exec",
    reason: "default-fast",
    thinkingCap: fastCap,
    temperature: 0.5,
    repeatPenalty: 1.12,
    tailDirective:
      "[MODE: FAST_EXEC — Be concise; skip long deliberation and act directly.]",
  };
}
