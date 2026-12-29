export interface ProactiveTipContext {
  userText: string;
  isSlash: boolean;
  hasActivePlan: boolean;
  hasBoundProject?: boolean;
  mutatingToolUsed?: boolean;
  contextPct: number;
  compacted: boolean;
  loopTripped: boolean;
  ringDriftShown: boolean;
}

const KNOWN_COMMANDS: Array<{ cmd: string; desc: string }> = [
  {
    cmd: "/plan",
    desc: "Read-only planning mode (/plan <goal>, /plan approve, /plan clear)",
  },
  {
    cmd: "/project",
    desc: "Bind or scaffold a sandboxed coding project (/project <path|new name|init|undo|clear>)",
  },
  {
    cmd: "/colo",
    desc: "Manage macOS Colo Dynamic Island HUD (/colo [open|install|quit|status])",
  },
  {
    cmd: "/remote",
    desc: "Inspect or stop 1:1 Remote Control (/remote [status|stop])",
  },
  {
    cmd: "/explore",
    desc: "Latent synthesis (/explore [--deep] <topic> or /explore fuse 1+2)",
  },
  {
    cmd: "/sleep",
    desc: "Consolidate pending episodes into durable facts, decisions & dead-ends now",
  },
  {
    cmd: "/memory",
    desc: "Inspect or manage consolidated memory (/memory [list|sleep|forget <id>|clear])",
  },
  { cmd: "/approve", desc: "Unlock execution tools for the active draft plan" },
  { cmd: "/learn", desc: "Save a rule (/learn <rule>) or auto-extract (/learn -> /learn save)" },
  { cmd: "/skill", desc: "List or load a learned skill (/skill <name|list>)" },
  { cmd: "/compact", desc: "Shrink context (/compact or /compact --deep)" },
  { cmd: "/rescue", desc: "Open a fresh low-context LM Studio session (/rescue [--deep])" },
  { cmd: "/fast", desc: "Cap thinking at 384 tokens for this turn (/fast <prompt>)" },
  { cmd: "/deep", desc: "Use full thinking budget for this turn (/deep <prompt>)" },
  { cmd: "/scope", desc: "Inspect or pin chat/project scope (/scope <name|unpin>)" },
  { cmd: "/status", desc: "Show live Rust daemon, context %, plan & memory status" },
  { cmd: "/help", desc: "Show all Silicon Harness slash commands" },
];

const KNOWN_SET = new Set([
  ...KNOWN_COMMANDS.map((c) => c.cmd),
  "/notch",
  "/remote",
  "/diverge",
  "/compress",
  "/usage",
]);

function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] =
        a[i - 1] === b[j - 1]
          ? prev
          : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

/**
 * If the user types a slash command typo (e.g. `/plna`, `/compac`, `/resuce`),
 * returns a concise correction suggestion instead of sending the typo to the LLM.
 * Ignores filesystem paths like `/Users/...` or `/etc/hosts`.
 */
export function matchSlashTypo(rawInput: string): string | null {
  const firstToken = rawInput.trim().split(/\s+/)[0] ?? "";
  if (!/^\/[a-z_-]{2,20}$/i.test(firstToken)) return null;
  const cmd = firstToken.toLowerCase();
  if (KNOWN_SET.has(cmd)) return null;

  const ranked = KNOWN_COMMANDS
    .map((entry) => ({
      ...entry,
      dist: editDistance(cmd, entry.cmd),
      prefix: entry.cmd.startsWith(cmd.slice(0, 3)),
    }))
    .filter((e) => e.dist <= 2 || e.prefix)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 3);

  if (ranked.length === 0) return null;
  return (
    `Unknown command \`${firstToken}\`. Did you mean:\n` +
    ranked.map((r) => `• \`${r.cmd}\` — ${r.desc}`).join("\n") +
    `\n• Type \`/help\` for all commands.`
  );
}

const CORRECTION_RE =
  /\b(?:never\s+do|don't\s+(?:ever\s+)?|do\s+not\s+(?:ever\s+)?|always\s+use|remember\s+to|from\s+now\s+on|stop\s+using)\b/i;

const COMPLEX_TASK_RE =
  /\b(?:refactor|migrate|redesign|architect|rewrite\s+(?:the|all)|entire\s+(?:repo|codebase|app)|security\s+audit)\b/i;

const PUSHBACK_EXPLORE_RE =
  /\b(?:too\s+basic|really\s+basic|generic|obvious|boring|out\s+of\s+(?:the\s+)?box|brainstorm|unconventional|non-?obvious|blow\s*my\s*mind)\b/i;

const CODING_APP_INTENT_RE =
  /\b(?:create|build|scaffold|make|write|start|code|init(?:ialize)?)\s+(?:(?:a|an|the)\s+)?(?:new\s+)?(?:app|project|repo|cli|script|website|web\s+app|server|api|plugin|extension|package|service|bot|dashboard|tizen\s+app|component|module)\b/i;

/**
 * Predicts at most ONE high-signal, non-intrusive command tip (< 0.05 ms, 0 LLM calls)
 * based on what is happening right now in the conversation.
 */
export function predictProactiveTip(ctx: ProactiveTipContext): string | null {
  if (ctx.loopTripped) {
    return "💡 Thinking loop caught — tip: prefix your next prompt with `/fast` to cap reasoning at 384 tok.";
  }
  if (!ctx.ringDriftShown && (ctx.contextPct >= 75 || ctx.compacted)) {
    return `💡 Context at ${ctx.contextPct}% — tip: \`/compact --deep\` (1-call summary) or \`/rescue\` (fresh session).`;
  }
  if (ctx.hasBoundProject === false && ctx.mutatingToolUsed) {
    return "💡 Files edited with no project bound (saved in LM Studio temp dir) — click + Add Project in Colo or run `/project new <name>` to sandbox & enable git undo.";
  }
  if (!ctx.isSlash) {
    const trimmed = ctx.userText.trim();
    if (PUSHBACK_EXPLORE_RE.test(trimmed)) {
      return "💡 Want non-obvious breakthroughs? Try `/explore <topic>` (auto XTC + Min-P, no preset switch) or `/explore --deep <topic>` (2-pass Diverge → Converge).";
    }
    if (trimmed.length > 10 && trimmed.length < 280 && CORRECTION_RE.test(trimmed)) {
      return "💡 Correction detected — tip: save it permanently with `/learn <rule>` (0 LLM calls).";
    }
    if (ctx.hasBoundProject === false && CODING_APP_INTENT_RE.test(trimmed)) {
      return "💡 No project bound yet — click + Add Project in Colo or run `/project new <name>` so code stays sandboxed in your folder with AGENTS.md & git undo.";
    }
    if (!ctx.hasActivePlan && COMPLEX_TASK_RE.test(trimmed)) {
      return "💡 Multi-step task — tip: `/plan <goal>` inspects read-only first before editing files.";
    }
  }
  return null;
}
