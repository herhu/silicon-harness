import { createConfigSchematics } from "@lmstudio/sdk";

/**
 * Minimal, non-overlapping configuration (4 clean knobs total).
 */
export const configSchematics = createConfigSchematics()
  .field(
    "autoCompact",
    "boolean",
    {
      displayName: "Auto-compact (HybridThreeTier)",
      subtitle:
        "Automatically run 1ms Tier-1 tool pruning & KV-safe compaction when context crosses threshold (uses Rust silicon-harness if installed, pure-TS fallback otherwise).",
    },
    true,
  )
  .field(
    "triggerPercent",
    "numeric",
    {
      displayName: "Trigger threshold (% of context)",
      subtitle: "Compact when prompt tokens cross this share of the model window.",
      min: 40,
      max: 92,
      int: true,
      slider: { step: 5, min: 40, max: 92 },
    },
    75,
  )
  .field(
    "keepRecentTokens",
    "numeric",
    {
      displayName: "Keep recent verbatim (tokens)",
      subtitle: "Most recent turns preserved untouched at full fidelity.",
      min: 512,
      max: 32000,
      int: true,
    },
    6000,
  )
  .field(
    "maxThinkingTokens",
    "numeric",
    {
      displayName: "Thinking-loop breaker ceiling (tokens, 0 = off)",
      subtitle:
        "Auto-detects <think> loops and breaks runaway reasoning past this cap, then recovers with a clean final answer.",
      min: 0,
      max: 16000,
      int: true,
    },
    3000,
  )
  .field(
    "nativeWorkspaceTools",
    "boolean",
    {
      displayName: "Native Rust Workspace Tools",
      subtitle:
        "Provides sh_exec (auto-backgrounding past 20s), sh_job, sh_read, sh_grep, sh_edit, sh_fs, and sh_skill backed by Pure Rust.",
    },
    true,
  )
  .field(
    "enableWebTools",
    "boolean",
    {
      displayName: "Web Search & Fetch (Pure Rust)",
      subtitle:
        "Provides sh_web_search (DDG/Brave/Tavily/SearXNG + BM25 rerank) and sh_web_fetch (Readability + focused extraction + SSRF shield).",
    },
    true,
  )
  .field(
    "webSearchProvider",
    "string",
    {
      displayName: "Web search provider",
      subtitle: "auto (default), duckduckgo, brave, tavily, or searxng",
    },
    "auto",
  )
  .field(
    "webSearchApiKey",
    "string",
    {
      displayName: "Web search API key (optional)",
      subtitle:
        "Optional API key for Brave Search or Tavily (or set BRAVE_API_KEY / TAVILY_API_KEY env var).",
    },
    "",
  )
  .field(
    "searxngUrl",
    "string",
    {
      displayName: "SearXNG URL (optional)",
      subtitle:
        "Optional self-hosted SearXNG base URL (e.g., http://127.0.0.1:8888).",
    },
    "",
  )
  .field(
    "lazyMcpTools",
    "boolean",
    {
      displayName: "Lazy MCP Tool Search (>12 tools)",
      subtitle:
        "Defers large MCP toolsets behind sh_tool_search + sh_tool_call (~350 tok vs ~15k tok) to keep Metal KV prefill fast.",
    },
    true,
  )
  .field(
    "persistLargeToolOutputs",
    "boolean",
    {
      displayName: "Lossless Disk-Persisted Tool Outputs (>4 KB)",
      subtitle:
        "Saves large tool outputs to ~/.silicon-harness/tool-results/ and returns a 2 KB preview + path instead of truncating.",
    },
    true,
  )
  .field(
    "planAllowedMcpTools",
    "string",
    {
      displayName: "Extra read-only MCP tools allowed in /plan (optional)",
      subtitle:
        "Comma-separated MCP tool names allowed during /plan mode (e.g., r2_cmd, analyze_function, inspect_android_class).",
    },
    "",
  )
  .field(
    "sleepConsolidation",
    "boolean",
    {
      displayName: "Sleep-Phase Memory Consolidation",
      subtitle:
        "Records compact episode deltas (0 ms hot-path) and distills durable facts, decisions & failed dead-ends into local SQLite FTS5 when idle (or on /sleep).",
    },
    true,
  )
  .field(
    "sleepIdleMinutes",
    "numeric",
    {
      displayName: "Sleep idle delay (minutes, 0 = manual /sleep only)",
      subtitle:
        "Quiet minutes before background consolidation runs on the loaded model (10 min protects warm KV cache during active work; set 0 for manual /sleep only).",
      min: 0,
      max: 60,
      int: true,
      slider: { step: 5, min: 0, max: 60 },
    },
    10,
  )
  .field(
    "showBottomHudCard",
    "boolean",
    {
      displayName: "Bottom HUD Footer Card",
      subtitle:
        "Displays a compact 2-line Context / KV / Memory card at the bottom of each reply (0 context tokens; complements Colo on macOS).",
    },
    true,
  )
  .field(
    "autoLaunchNotch",
    "boolean",
    {
      displayName: "Auto-launch Colo (macOS)",
      subtitle:
        "Automatically opens Colo.app when installed (and auto-quits when LM Studio & Bionic close). Never installs silently — run /colo install on macOS to set up.",
    },
    true,
  )
  .field(
    "autoDownloadRustEngine",
    "boolean",
    {
      displayName: "Auto-install Rust engine (macOS/Linux)",
      subtitle:
        "Downloads the SHA-256 verified prebuilt Rust binary from GitHub Releases into ~/.silicon-harness/bin/ if missing (zero Cargo needed).",
    },
    true,
  )
  .field(
    "proactiveCommandTips",
    "boolean",
    {
      displayName: "Proactive command suggestions",
      subtitle:
        "Suggests /plan, /explore, /sleep, /learn, /compact, /rescue, or /fast when needed. Commands: /plan, /project, /colo, /explore, /sleep, /memory, /approve, /learn, /skill, /compact, /rescue, /fast, /deep, /scope, /status, /help.",
    },
    true,
  )
  .build();
