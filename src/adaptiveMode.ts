export type ExecutionPhase = "fast_exec" | "deep_reason";

export interface PhaseDecision {
  phase: ExecutionPhase;
  reason: string;
  thinkingCap: number;
  tailDirective: string;
}

const DEEP_INTENT_RE =
  /\b(why|analyze|analyse|explain|architect|design|plan|compare|trade-?off|debug|root\s*cause|reverse|decompile|security|audit|strategy|investigate|prove|theorem|race\s*condition|how\s+does)\b/i;

const FAST_EXEC_RE =
  /^(run\s+it|continue|go|next|retry|do\s+it|ok|yes|proceed|check\b|test\b|install\b|execute\b|show\b|list\b|find\b|grep\b|pull\b|push\b|commit\b|status\b)/i;

/**
 * Adaptive 2-Phase Router:
 * Automatically selects `FAST_EXEC` (tight 384-tok thinking cap) vs `DEEP_REASON`
 * without overriding the user's LM Studio preset sampling (`temperature` / `repeatPenalty`)
 * and without mutating `messages[0]` (Frozen KV Prefix).
 * Supports explicit `/fast` and `/deep` overrides.
 */
export function selectAdaptivePhase(
  userText: string,
  configuredMaxThinking: number,
  options: {
    isPlanTurn?: boolean;
    hasActiveApprovedPlan?: boolean;
    isRecovery?: boolean;
    forcePhase?: ExecutionPhase;
  } = {},
): PhaseDecision {
  const fullCap = Math.max(0, configuredMaxThinking);
  const fastCap = fullCap === 0 ? 0 : Math.min(fullCap, 384);
  const trimmed = userText.trim();

  if (options.forcePhase === "fast_exec") {
    return {
      phase: "fast_exec",
      reason: "manual-/fast",
      thinkingCap: fastCap,
      tailDirective:
        "[MODE: FAST_EXEC — Think only briefly (<300 tok), then immediately call the tool or give the direct result.]",
    };
  }

  if (options.forcePhase === "deep_reason") {
    return {
      phase: "deep_reason",
      reason: "manual-/deep",
      thinkingCap: fullCap,
      tailDirective: "",
    };
  }

  if (options.isPlanTurn) {
    return {
      phase: "deep_reason",
      reason: "planning",
      thinkingCap: fullCap,
      tailDirective: "",
    };
  }

  if (options.isRecovery) {
    return {
      phase: "fast_exec",
      reason: "loop-recovery",
      thinkingCap: fastCap,
      tailDirective: "",
    };
  }

  if (
    FAST_EXEC_RE.test(trimmed) ||
    (options.hasActiveApprovedPlan && trimmed.length < 140 && !DEEP_INTENT_RE.test(trimmed)) ||
    (trimmed.length > 0 && trimmed.length <= 48 && !DEEP_INTENT_RE.test(trimmed))
  ) {
    return {
      phase: "fast_exec",
      reason: options.hasActiveApprovedPlan ? "approved-plan-step" : "direct-exec",
      thinkingCap: fastCap,
      tailDirective:
        "[MODE: FAST_EXEC — Think only briefly (<300 tok), then immediately call the tool or give the direct result.]",
    };
  }

  if (DEEP_INTENT_RE.test(trimmed) || trimmed.length > 180) {
    return {
      phase: "deep_reason",
      reason: "deep-analysis",
      thinkingCap: fullCap,
      tailDirective: "",
    };
  }

  return {
    phase: "fast_exec",
    reason: "default-fast",
    thinkingCap: fastCap,
    tailDirective: "[MODE: FAST_EXEC — Be concise; skip long deliberation and act directly.]",
  };
}
