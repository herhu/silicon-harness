import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";

import { callRustRpcSync, writeFileAtomic } from "./rustBridge";

export interface LearnedSkillSummary {
  slug: string;
  name: string;
  description: string;
  filePath: string;
}

export interface PendingLearnProposal {
  proposedAt: string;
  rules: string[];
  skills: Array<{
    name: string;
    description: string;
    body: string;
  }>;
  rawMarkdown: string;
}

const MEMORY_DIR = path.join(os.homedir(), ".silicon-harness", "memory");
const RULES_FILE = path.join(MEMORY_DIR, "rules.md");
const SKILLS_DIR = path.join(MEMORY_DIR, "skills");
const PENDING_FILE = path.join(MEMORY_DIR, "pending-learn.json");

const PINNED_RULES_HEADER = "[LEARNED PERMANENT RULES — ALWAYS FOLLOW]";
const MAX_INJECTED_RULES_CHARS = 6000;

function ensureMemoryDirs(): void {
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
  fs.mkdirSync(SKILLS_DIR, { recursive: true });
}

function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "skill";
}

export function getRulesFilePath(): string {
  return RULES_FILE;
}

export function getSkillsDirPath(): string {
  return SKILLS_DIR;
}

export function loadRules(): string[] {
  const rustRes = callRustRpcSync<{ rules: string[] }>({ op: "learn_list" });
  if (rustRes && Array.isArray(rustRes.rules)) return rustRes.rules;

  try {
    if (!fs.existsSync(RULES_FILE)) return [];
    const raw = fs.readFileSync(RULES_FILE, "utf8");
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function saveRules(rules: string[]): void {
  ensureMemoryDirs();
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const r of rules) {
    const clean = r.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(clean);
    }
  }
  const content =
    `# Silicon Harness — Learned Rules\n\n` +
    deduped.map((r) => `- ${r}`).join("\n") +
    (deduped.length > 0 ? "\n" : "");
  writeFileAtomic(RULES_FILE, content);
}

export function addRule(ruleText: string): { added: boolean; total: number; filePath: string } {
  const rustRes = callRustRpcSync<{ added: boolean; total: number; filePath: string }>({
    op: "learn_add_rule",
    rule: ruleText,
  });
  if (rustRes && typeof rustRes.total === "number") return rustRes;

  const clean = ruleText.replace(/\s+/g, " ").trim();
  const current = loadRules();
  const exists = current.some((r) => r.toLowerCase() === clean.toLowerCase());
  if (!exists && clean) {
    current.push(clean);
    saveRules(current);
  }
  return { added: !exists && Boolean(clean), total: current.length, filePath: RULES_FILE };
}

export function removeRuleByIndex(oneBasedIdx: number): { removed?: string; remaining: number } {
  const rustRes = callRustRpcSync<{ removed?: string | null; remaining: number }>({
    op: "learn_remove_rule",
    index: oneBasedIdx,
  });
  if (rustRes && typeof rustRes.remaining === "number") {
    return { removed: rustRes.removed ?? undefined, remaining: rustRes.remaining };
  }

  const current = loadRules();
  const idx = oneBasedIdx - 1;
  if (idx < 0 || idx >= current.length) {
    return { remaining: current.length };
  }
  const [removed] = current.splice(idx, 1);
  saveRules(current);
  return { removed, remaining: current.length };
}

export function clearAllRules(): number {
  const rustRes = callRustRpcSync<{ cleared: number }>({ op: "learn_clear_rules" });
  if (rustRes && typeof rustRes.cleared === "number") return rustRes.cleared;

  const count = loadRules().length;
  saveRules([]);
  return count;
}

export function saveLearnedSkill(name: string, description: string, body: string): string {
  ensureMemoryDirs();
  const slug = slugify(name);
  const filePath = path.join(SKILLS_DIR, `${slug}.md`);
  const cleanDesc = description.replace(/\r?\n/g, " ").trim();
  const md =
    `---\n` +
    `name: ${slug}\n` +
    `description: ${cleanDesc}\n` +
    `---\n\n` +
    `${body.trim()}\n`;
  writeFileAtomic(filePath, md);
  return filePath;
}

export function listLearnedSkills(): LearnedSkillSummary[] {
  const rustRes = callRustRpcSync<{ skills: LearnedSkillSummary[] }>({ op: "learn_list" });
  if (rustRes && Array.isArray(rustRes.skills)) return rustRes.skills;

  try {
    if (!fs.existsSync(SKILLS_DIR)) return [];
    const files = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md")).sort();
    const out: LearnedSkillSummary[] = [];
    for (const f of files) {
      const full = path.join(SKILLS_DIR, f);
      const raw = fs.readFileSync(full, "utf8");
      const nameMatch = raw.match(/^name:\s*(.+)$/m);
      const descMatch = raw.match(/^description:\s*(.+)$/m);
      out.push({
        slug: f.replace(/\.md$/, ""),
        name: nameMatch ? nameMatch[1].trim() : f.replace(/\.md$/, ""),
        description: descMatch ? descMatch[1].trim() : "",
        filePath: full,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function savePendingProposal(proposal: PendingLearnProposal): void {
  ensureMemoryDirs();
  writeFileAtomic(PENDING_FILE, JSON.stringify(proposal, null, 2));
}

export function loadPendingProposal(): PendingLearnProposal | undefined {
  try {
    if (!fs.existsSync(PENDING_FILE)) return undefined;
    return JSON.parse(fs.readFileSync(PENDING_FILE, "utf8")) as PendingLearnProposal;
  } catch {
    return undefined;
  }
}

export function clearPendingProposal(): void {
  try {
    if (fs.existsSync(PENDING_FILE)) fs.unlinkSync(PENDING_FILE);
  } catch {
    // Ignore
  }
}

export function parseLearnExtraction(rawMarkdown: string): PendingLearnProposal {
  const rules: string[] = [];
  const skills: Array<{ name: string; description: string; body: string }> = [];

  const rulesSection = rawMarkdown.match(/##\s*Rules\b([\s\S]*?)(?=\n##\s|$)/i);
  if (rulesSection) {
    for (const line of rulesSection[1].split(/\r?\n/)) {
      const m = line.trim().match(/^[-*]\s+(.+)$/);
      if (m) {
        const cleaned = m[1].trim();
        if (cleaned && !/^none\.?$/i.test(cleaned)) {
          rules.push(cleaned);
        }
      }
    }
  }

  const skillRe = /##\s*Skill:\s*([^\n]+)\n([\s\S]*?)(?=\n##\s|$)/gi;
  for (const match of rawMarkdown.matchAll(skillRe)) {
    const name = match[1].trim();
    const block = match[2].trim();
    if (!name || !block || /^none\.?$/i.test(name)) continue;
    const descMatch = block.match(/^(?:Description|When to use):\s*(.+)$/im);
    const description = descMatch ? descMatch[1].trim() : `Reusable workflow for ${name}`;
    skills.push({ name, description, body: block });
  }

  return {
    proposedAt: new Date().toISOString(),
    rules,
    skills,
    rawMarkdown: rawMarkdown.trim(),
  };
}

export function injectLearnedMemory(messages: WireMessage[]): WireMessage[] {
  const rules = loadRules();
  const skills = listLearnedSkills();
  if (rules.length === 0 && skills.length === 0) return messages;

  let block = PINNED_RULES_HEADER;
  if (rules.length > 0) {
    block += "\n" + rules.map((r) => `- ${r}`).join("\n");
  }
  if (skills.length > 0) {
    block +=
      "\n\n[AVAILABLE LEARNED SKILLS (~/.silicon-harness/memory/skills/)]\n" +
      skills.map((s) => `- ${s.name}: ${s.description || s.filePath}`).join("\n");
  }
  if (block.length > MAX_INJECTED_RULES_CHARS) {
    const cut = block.lastIndexOf("\n", MAX_INJECTED_RULES_CHARS);
    const safeEnd = cut > 0 ? cut : MAX_INJECTED_RULES_CHARS;
    block =
      block.slice(0, safeEnd) +
      "\n...[omitted older/extra learned entries to protect 6,000-char KV budget — prune via /learn remove <N>]";
  }

  if (messages.some((m) => m.role === "system" && m.content.includes(PINNED_RULES_HEADER))) {
    return messages;
  }

  if (messages.length > 0 && messages[0].role === "system") {
    return [
      {
        ...messages[0],
        content: `${messages[0].content.trimEnd()}\n\n${block}`,
      },
      ...messages.slice(1),
    ];
  }
  return [{ role: "system", content: block }, ...messages];
}

export function buildLearnExtractionPrompt(): string {
  return (
    `[SILICON /LEARN — EXTRACT REUSABLE RULES & SKILLS — DO NOT CALL TOOLS]\n` +
    `Analyze the conversation above for:\n` +
    `1. Explicit user corrections, constraints, preferences, or "never/always" rules.\n` +
    `2. Root-cause fixes or multi-step workflows that solved a tricky problem.\n\n` +
    `Classify strictly into:\n` +
    `- **Rules**: short, 1-line universal guardrails or preferences.\n` +
    `- **Skills**: reusable multi-step procedures/commands (only if genuinely reusable; omit if none).\n\n` +
    `Output ONLY these exact Markdown sections (keep it concise, max 5 rules and max 2 skills):\n` +
    `## Rules\n` +
    `- <concise rule 1>\n` +
    `- <concise rule 2>\n\n` +
    `## Skill: <short-kebab-name>\n` +
    `Description: <1-line trigger condition>\n` +
    `<concise numbered steps>`
  );
}
