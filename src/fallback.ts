import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./rustBridge";

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
}

export interface CompactBridgePayload {
  messages: WireMessage[];
  context_length: number;
  auto_compact: boolean;
  trigger_percent: number;
  keep_recent_tokens: number;
  force: boolean;
  force_deep?: boolean;
  prebuilt_summary?: string;
  rescue_title?: string;
  rescue_to_dir?: string;
  model?: string;
}

export interface CompactBridgeResponse {
  compacted: boolean;
  messages: WireMessage[];
  tokens_before: number;
  tokens_after: number;
  engine: "rust" | "ts-fallback";
  report?: {
    strategy: string;
    latency_ms: number;
    llm_calls: number;
    used_emergency_rescue: boolean;
    pruned_messages?: number;
    summarized_messages?: number;
    dropped_messages?: number;
  };
  rescued_conversation_path?: string;
}

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const SYNTHETIC_REASONING_RE = /__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_[0-9a-fA-F]+__/g;
const SLASH_CMD_RE =
  /^\/(?:status|usage|compact|compress|rescue|plan|approve|learn|help|fast|deep|skill|scope)\b/i;

export function stripReasoningMarkers(text: string): string {
  let cleaned = text.replace(THINK_BLOCK_RE, "");
  const matches = [...cleaned.matchAll(SYNTHETIC_REASONING_RE)];
  if (matches.length > 0) {
    const last = matches[matches.length - 1];
    const endIdx = (last.index ?? 0) + last[0].length;
    cleaned = cleaned.slice(endIdx);
  }
  return cleaned.trim();
}

export function estimateTokens(messages: WireMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += Math.ceil((m.content?.length ?? 0) / 4) + 4;
  }
  return total;
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function pruneToolContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const head = content.slice(0, Math.floor(maxChars * 0.65));
  const tail = content.slice(-Math.floor(maxChars * 0.25));
  const omitted = content.length - head.length - tail.length;
  return `${head}\n...[pruned ${omitted.toLocaleString()} chars | sha256:${sha256Short(content)}]...\n${tail}`;
}

function findProtectedTailStart(messages: WireMessage[], keepRecentTokens: number): number {
  let acc = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "system") continue;
    const cost = Math.ceil(messages[i].content.length / 4) + 4;
    if (acc + cost > keepRecentTokens && start < messages.length) {
      break;
    }
    acc += cost;
    start = i;
  }
  return start;
}

function extractFirstUserSnippet(messages: WireMessage[]): string | undefined {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const t = m.content.trim();
    if (!t || SLASH_CMD_RE.test(t)) continue;
    return t.replace(/\s+/g, " ").slice(0, 120);
  }
  return undefined;
}

function conversationJsonMatchesSnippet(rawObj: Record<string, unknown>, snippet: string): boolean {
  const msgs = rawObj.messages;
  if (!Array.isArray(msgs)) return false;
  const target = snippet.toLowerCase();
  for (const entry of msgs.slice(0, 8)) {
    const serialized = JSON.stringify(entry ?? "").replace(/\s+/g, " ").toLowerCase();
    if (serialized.includes(target)) return true;
  }
  return false;
}

function writeRescuedLmsConversation(
  messages: WireMessage[],
  rescueDir: string,
  fallbackTitle: string,
  modelId?: string,
): string | undefined {
  try {
    fs.mkdirSync(rescueDir, { recursive: true });

    let inheritedTitle = fallbackTitle;
    let lastUsedModel: unknown = modelId ? { identifier: modelId } : undefined;
    const firstUserSnippet = extractFirstUserSnippet(messages);

    // Content-match the active chat before inheriting title/model (never borrow an unrelated chat's metadata)
    if (firstUserSnippet && firstUserSnippet.length >= 12) {
      try {
        const files = fs
          .readdirSync(rescueDir)
          .filter((f) => f.endsWith(".conversation.json"))
          .map((f) => {
            const full = path.join(rescueDir, f);
            return { full, mtime: fs.statSync(full).mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, 15);

        for (const candidate of files) {
          try {
            const parsed = JSON.parse(fs.readFileSync(candidate.full, "utf8")) as Record<
              string,
              unknown
            >;
            if (!conversationJsonMatchesSnippet(parsed, firstUserSnippet)) continue;
            if (typeof parsed.name === "string" && parsed.name.trim()) {
              const cleanName = parsed.name.replace(/\s*\(Rescued[^)]*\)\s*$/i, "").trim();
              inheritedTitle = `${cleanName} (Rescued)`;
            }
            if (!lastUsedModel && parsed.lastUsedModel) {
              lastUsedModel = parsed.lastUsedModel;
            }
            break;
          } catch {
            // Skip unreadable candidate
          }
        }
      } catch {
        // Proceed cleanly with fallback metadata
      }
    }

    const nowMs = Date.now();
    const cleanedMsgs = messages.filter(
      (m) => !(m.role === "user" && SLASH_CMD_RE.test(m.content.trim())),
    );

    const lmsMessages = cleanedMsgs
      .filter((m) => m.role !== "system")
      .map((m) => {
        const role = m.role === "tool" ? "assistant" : m.role;
        const text =
          m.role === "tool" ? `[Tool ${m.name ?? "output"} result]\n${m.content}` : m.content;
        const tokenEst = Math.ceil(text.length / 4);
        if (role === "user") {
          return {
            versions: [
              {
                type: "singleStep",
                role: "user",
                content: [{ type: "text", text }],
              },
            ],
            currentlySelected: 0,
          };
        }
        return {
          versions: [
            {
              type: "multiStep",
              role: "assistant",
              steps: [
                {
                  type: "contentBlock",
                  stepIdentifier: `${nowMs}-${Math.random().toString(16).slice(2, 10)}`,
                  content: [{ type: "text", text, tokensCount: tokenEst }],
                  defaultShouldIncludeInContext: true,
                  shouldIncludeInContext: true,
                },
              ],
            },
          ],
          currentlySelected: 0,
        };
      });

    const totalTok = estimateTokens(cleanedMsgs.filter((m) => m.role !== "system"));
    const uniqueSuffix = Math.random().toString(16).slice(2, 6);
    const outPath = path.join(rescueDir, `${nowMs}-${uniqueSuffix}.conversation.json`);
    const payload = {
      name: inheritedTitle,
      pinned: false,
      createdAt: nowMs,
      preset: "",
      tokenCount: totalTok,
      systemPrompt: "",
      messages: lmsMessages,
      usePerChatPredictionConfig: true,
      perChatPredictionConfig: { fields: [] },
      clientInput: "",
      clientInputFiles: [],
      userLastMessagedAt: nowMs,
      assistantLastMessagedAt: nowMs,
      lastUsedModel,
      plugins: [],
      pluginConfigs: {},
      disabledPluginTools: [],
      looseFiles: [],
      notes: [],
    };
    writeFileAtomic(outPath, JSON.stringify(payload, null, 2));
    return outPath;
  } catch {
    return undefined;
  }
}

export function runTsFallbackCompact(payload: CompactBridgePayload): CompactBridgeResponse {
  const t0 = Date.now();
  const contextLength = Math.max(2048, payload.context_length || 32768);
  const keepRecent = Math.max(512, payload.keep_recent_tokens || 6000);
  const triggerRatio = Math.max(0.4, Math.min(0.95, (payload.trigger_percent || 75) / 100));

  const tokensBefore = estimateTokens(payload.messages);
  let prunedMessages = 0;
  let summarizedMessages = 0;
  let droppedMessages = 0;

  const normalized: WireMessage[] = [];
  for (const m of payload.messages) {
    if (m.role === "assistant") {
      const stripped = stripReasoningMarkers(m.content);
      if (stripped.length === 0) {
        droppedMessages++;
        continue;
      }
      if (stripped.length < m.content.length) {
        prunedMessages++;
      }
      normalized.push({ ...m, content: stripped });
    } else if (m.content.trim().length > 0) {
      normalized.push({ ...m });
    } else {
      droppedMessages++;
    }
  }

  let working = normalized;
  let compacted = droppedMessages > 0 || prunedMessages > 0;
  let strategy = "ts_hybrid_three_tier";
  let usedEmergency = false;

  const afterStripTokens = estimateTokens(working);
  const shouldCompact =
    payload.force ||
    Boolean(payload.prebuilt_summary) ||
    (payload.auto_compact && afterStripTokens >= contextLength * triggerRatio);

  if (payload.prebuilt_summary && payload.prebuilt_summary.trim()) {
    const tailStart = findProtectedTailStart(working, keepRecent);
    const systems = working.filter((m) => m.role === "system");
    const middleReplaced = working
      .slice(0, tailStart)
      .filter((m) => m.role !== "system");
    const tail = working.slice(tailStart).filter((m) => m.role !== "system");
    summarizedMessages = middleReplaced.length;
    droppedMessages += middleReplaced.length;
    working = [
      ...systems,
      {
        role: "assistant",
        content: `[COMPACTED CONTEXT SUMMARY]\n${payload.prebuilt_summary.trim()}`,
      },
      ...tail,
    ];
    compacted = true;
    strategy = "ts_summarize_by_append";
  } else if (shouldCompact) {
    const tailStart = findProtectedTailStart(working, keepRecent);
    const maxOldToolChars = payload.force ? 480 : 1200;
    const maxOldAssistantChars = payload.force ? 1400 : 4000;

    working = working.map((m, idx) => {
      if (idx >= tailStart || m.role === "system") return m;
      if (m.role === "tool" && m.content.length > maxOldToolChars) {
        compacted = true;
        prunedMessages++;
        return { ...m, content: pruneToolContent(m.content, maxOldToolChars) };
      }
      if (m.role === "assistant" && m.content.length > maxOldAssistantChars) {
        compacted = true;
        prunedMessages++;
        return { ...m, content: pruneToolContent(m.content, maxOldAssistantChars) };
      }
      return m;
    });

    const hardCap = Math.floor(contextLength * 0.85);
    if (estimateTokens(working) > hardCap) {
      usedEmergency = true;
      compacted = true;
      const systems = working.filter((m) => m.role === "system");
      const rest = working.filter((m) => m.role !== "system");

      // Always preserve the original non-slash user objective so compaction never silently drops the goal
      const objectiveIdx = rest.findIndex(
        (m) => m.role === "user" && !SLASH_CMD_RE.test(m.content.trim()),
      );
      const pinnedObjective =
        objectiveIdx >= 0
          ? {
              ...rest[objectiveIdx],
              content: pruneToolContent(rest[objectiveIdx].content, 1600),
            }
          : undefined;
      const objectiveCost = pinnedObjective
        ? Math.ceil(pinnedObjective.content.length / 4) + 4
        : 0;

      const kept: WireMessage[] = [];
      let budget = Math.max(1024, hardCap - estimateTokens(systems) - objectiveCost - 32);
      const singleTailMaxChars = Math.max(1024, Math.min(keepRecent, budget) * 3);

      for (let i = rest.length - 1; i >= 0; i--) {
        if (i === objectiveIdx) continue;
        let msg = rest[i];
        if (msg.content.length > singleTailMaxChars) {
          msg = { ...msg, content: pruneToolContent(msg.content, singleTailMaxChars) };
          prunedMessages++;
        }
        const cost = Math.ceil(msg.content.length / 4) + 4;
        if (cost <= budget) {
          kept.unshift(msg);
          budget -= cost;
        } else if (kept.length === 0) {
          kept.unshift({
            ...msg,
            content: pruneToolContent(msg.content, Math.max(512, budget * 3)),
          });
          prunedMessages++;
          break;
        } else {
          break;
        }
      }
      const keptCount = kept.length + (pinnedObjective ? 1 : 0);
      const emergencyDropped = Math.max(0, rest.length - keptCount);
      droppedMessages += emergencyDropped;
      const marker: WireMessage[] =
        emergencyDropped > 0
          ? [
              {
                role: "assistant",
                content: `[EMERGENCY COMPACTION: ${emergencyDropped} older middle message(s) omitted to stay within context budget; original user objective preserved above.]`,
              },
            ]
          : [];
      working = [...systems, ...(pinnedObjective ? [pinnedObjective] : []), ...marker, ...kept];
    }
  }

  let rescuedPath: string | undefined;
  if (payload.rescue_to_dir) {
    rescuedPath = writeRescuedLmsConversation(
      working,
      payload.rescue_to_dir,
      payload.rescue_title ?? "Rescued Chat",
      payload.model,
    );
  }

  const tokensAfter = estimateTokens(working);
  return {
    compacted: compacted || tokensAfter < tokensBefore,
    messages: working,
    tokens_before: tokensBefore,
    tokens_after: tokensAfter,
    engine: "ts-fallback",
    report: {
      strategy,
      latency_ms: Math.max(1, Date.now() - t0),
      llm_calls: 0,
      used_emergency_rescue: usedEmergency,
      pruned_messages: prunedMessages,
      summarized_messages: summarizedMessages,
      dropped_messages: droppedMessages,
    },
    rescued_conversation_path: rescuedPath,
  };
}
