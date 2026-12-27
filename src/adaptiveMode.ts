export type ExecutionPhase = "fast_exec" | "deep_reason";

export interface PhaseDecision {
  phase: ExecutionPhase;
  reason: string;
  thinkingCap: number;
}

const DEEP_INTENT_RE =
  /\b(why|analyze|analyse|explain|architect|design|plan|compare|trade-?off|debug|root\s*cause|reverse|decompile|security|audit|strategy|investigate|prove|theorem|race\s*condition|how\s+does)\b/i;

const CODE_AUTHORING_RE =
  /\b(write|implement|create|build|code|scaffold|fix|patch|refactor|function|class|component|script|endpoint|parser|regex)\b/i;

const EXPLORE_PUSHBACK_RE =
  /\b(too\s+basic|really\s+basic|generic|obvious|boring|out\s+of\s+(?:the\s+)?box|deeper|brainstorm|creative|unconventional|novel|non-?obvious|blow\s*my\s*mind|more\s+ideas)\b/i;

const FAST_EXEC_RE =
  /^(run\s+it|continue|go|next|retry|do\s+it|ok|yes|proceed|check\b|test\b|install\b|execute\b|show\b|list\b|find\b|grep\b|pull\b|push\b|commit\b|status\b)/i;

/**
 * KV-Zero-Mutation Adaptive 2-Phase Router:
 * Selects `FAST_EXEC` (tight 384-tok thinking cap) vs `DEEP_REASON` (full cap)
 * WITHOUT mutating user messages (zero KV cache invalidation between turns!)
 * and without overriding the user's LM Studio sampling preset.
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
    return { phase: "fast_exec", reason: "manual-/fast", thinkingCap: fastCap };
  }
  if (options.forcePhase === "deep_reason") {
    return { phase: "deep_reason", reason: "manual-/deep", thinkingCap: fullCap };
  }
  if (options.isPlanTurn) {
    return { phase: "deep_reason", reason: "planning", thinkingCap: fullCap };
  }
  if (options.isRecovery) {
    return { phase: "fast_exec", reason: "loop-recovery", thinkingCap: fastCap };
  }
  if (EXPLORE_PUSHBACK_RE.test(trimmed)) {
    return { phase: "deep_reason", reason: "explore-pushback", thinkingCap: fullCap };
  }
  if (
    FAST_EXEC_RE.test(trimmed) ||
    (options.hasActiveApprovedPlan &&
      trimmed.length < 140 &&
      !DEEP_INTENT_RE.test(trimmed) &&
      !CODE_AUTHORING_RE.test(trimmed)) ||
    (trimmed.length > 0 &&
      trimmed.length <= 48 &&
      !DEEP_INTENT_RE.test(trimmed) &&
      !CODE_AUTHORING_RE.test(trimmed))
  ) {
    return {
      phase: "fast_exec",
      reason: options.hasActiveApprovedPlan ? "approved-plan-step" : "direct-exec",
      thinkingCap: fastCap,
    };
  }
  if (CODE_AUTHORING_RE.test(trimmed)) {
    return { phase: "deep_reason", reason: "code-authoring", thinkingCap: fullCap };
  }
  if (DEEP_INTENT_RE.test(trimmed) || trimmed.length > 180) {
    return { phase: "deep_reason", reason: "deep-analysis", thinkingCap: fullCap };
  }
  const defaultFastCap = fullCap === 0 ? 0 : Math.min(fullCap, 768);
  return { phase: "fast_exec", reason: "default-fast", thinkingCap: defaultFastCap };
}
