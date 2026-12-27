import * as fs from "node:fs";
import * as path from "node:path";
import type { WireMessage } from "./fallback";
import { writeFileAtomic } from "./rustBridge";
import { getStateRoot, loadScopePolicy, sanitizeScopeId } from "./scope";

export interface LearnedSkillSummary {
  slug: string;
  name: string;
  description: string;
  filePath: string;
  scope: "chat" | "global";
}

export interface PendingLearnProposal {
  proposedAt: string;
  rules: string[];
  skills: Array<{ name: string; description: string; body: string }>;
  rawMarkdown: string;
}

export interface MemoryInjectionResult {
  messages: WireMessage[];
  truncated: boolean;
  globalCount: number;
  scopedCount: number;
  skillCount: number;
  globalMuted: boolean;
}

const PINNED_GLOBAL_RULES_HEADER = "[LEARNED GLOBAL RULES — ALWAYS FOLLOW]";
const PINNED_SCOPED_RULES_HEADER = "[LEARNED PROJECT/CHAT RULES — ALWAYS FOLLOW]";
const MAX_INJECTED_RULES_CHARS = 6_000;
export const MAX_SKILL_BYTES = 16_384;

function getMemoryDir(): string {
  return path.join(getStateRoot(), "memory");
}

export function getSkillsDirPath(scopeId?: string, global = false): string {
  if (global) return path.join(getMemoryDir(), "skills");
  const sid = sanitizeScopeId(scopeId);
  return sid === "default"
    ? path.join(getMemoryDir(), "skills")
    : path.join(getStateRoot(), "scopes", sid, "skills");
}

export function getRulesFilePath(scopeId?: string, global = false): string {
  if (global) return path.join(getMemoryDir(), "rules.md");
  const sid = sanitizeScopeId(scopeId);
  return sid === "default"
    ? path.join(getMemoryDir(), "rules.md")
    : path.join(getStateRoot(), "scopes", sid, "rules.md");
}

function getPendingFilePath(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  return sid === "default"
    ? path.join(getMemoryDir(), "pending-learn.json")
    : path.join(getStateRoot(), "scopes", sid, "pending-learn.json");
}

function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "skill";
}

function readBounded(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes + 1, 0);
    const truncated = bytesRead > maxBytes;
    const text = buf.subarray(0, truncated ? maxBytes : bytesRead).toString("utf8").replace(/\0/g, "");
    return truncated ? `${text}\n...[truncated at ${maxBytes.toLocaleString()}-byte budget]` : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function loadRules(scopeId?: string, global = false): string[] {
  const file = getRulesFilePath(scopeId, global);
  try {
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function saveRules(rules: string[], scopeId?: string, global = false): void {
  const file = getRulesFilePath(scopeId, global);
  const header = global
    ? "# Silicon Harness — Global Learned Rules"
    : "# Silicon Harness — Scoped Project/Chat Rules";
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
  const content = `${header}\n\n${deduped.map((r) => `- ${r}`).join("\n")}${deduped.length > 0 ? "\n" : ""}`;
  writeFileAtomic(file, content);
}

export function addRule(
  ruleText: string,
  scopeId?: string,
  global = false,
): { added: boolean; total: number; filePath: string } {
  const clean = ruleText.replace(/\s+/g, " ").trim();
  const current = loadRules(scopeId, global);
  const filePath = getRulesFilePath(scopeId, global);
  const exists = current.some((r) => r.toLowerCase() === clean.toLowerCase());
  if (!exists && clean) {
    current.push(clean);
    saveRules(current, scopeId, global);
  }
  return { added: !exists && Boolean(clean), total: current.length, filePath };
}

export function removeRuleByIndex(
  oneBasedIdx: number,
  scopeId?: string,
  global = false,
): { removed?: string; remaining: number } {
  const current = loadRules(scopeId, global);
  const idx = oneBasedIdx - 1;
  if (idx < 0 || idx >= current.length) return { remaining: current.length };
  const [removed] = current.splice(idx, 1);
  saveRules(current, scopeId, global);
  return { removed, remaining: current.length };
}

export function clearAllRules(scopeId?: string, global = false): number {
  const count = loadRules(scopeId, global).length;
  saveRules([], scopeId, global);
  return count;
}

export function saveLearnedSkill(
  name: string,
  description: string,
  body: string,
  scopeId?: string,
  global = false,
): { filePath: string } {
  const skillsDir = getSkillsDirPath(scopeId, global);
  const slug = slugify(name);
  const filePath = path.join(skillsDir, `${slug}.md`);
  const cleanDesc = description.replace(/\r?\n/g, " ").trim().slice(0, 300);
  const md = `---\nname: ${slug}\ndescription: ${cleanDesc}\n---\n\n${body.trim()}\n`;
  writeFileAtomic(filePath, md);
  return { filePath };
}

function scanSkillsDir(skillsDir: string, scope: "chat" | "global"): LearnedSkillSummary[] {
  try {
    if (!fs.existsSync(skillsDir)) return [];
    const files = fs
      .readdirSync(skillsDir)
      .filter((f) => f.endsWith(".md") && !f.includes(".bak."))
      .sort();
    const out: LearnedSkillSummary[] = [];
    for (const f of files) {
      const full = path.join(skillsDir, f);
      const raw = readBounded(full, 2_048);
      const nameMatch = raw.match(/^name:\s*(.+)$/m);
      const descMatch = raw.match(/^description:\s*(.+)$/m);
      out.push({
        slug: f.replace(/\.md$/, ""),
        name: nameMatch ? nameMatch[1].trim() : f.replace(/\.md$/, ""),
        description: descMatch ? descMatch[1].trim() : "",
        filePath: full,
        scope,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function listLearnedSkills(scopeId?: string): LearnedSkillSummary[] {
  const seen = new Set<string>();
  const out: LearnedSkillSummary[] = [];
  const sid = sanitizeScopeId(scopeId);
  const policy = loadScopePolicy(sid);

  if (sid !== "default") {
    for (const s of scanSkillsDir(getSkillsDirPath(sid, false), "chat")) {
      if (!seen.has(s.slug)) {
        seen.add(s.slug);
        out.push(s);
      }
    }
  }
  if (!policy.muteGlobalSkills) {
    for (const s of scanSkillsDir(getSkillsDirPath(undefined, true), "global")) {
      if (!seen.has(s.slug)) {
        seen.add(s.slug);
        out.push(s);
      }
    }
  }
  return out;
}

export function readLearnedSkill(
  name: string,
  scopeId?: string,
): { ok: true; slug: string; body: string; scope: "chat" | "global" } | { ok: false; error: string } {
  const slug = slugify(name);
  const sid = sanitizeScopeId(scopeId);
  const policy = loadScopePolicy(sid);
  const dirs: Array<{ dir: string; scope: "chat" | "global" }> = [];
  if (sid !== "default") dirs.push({ dir: getSkillsDirPath(sid, false), scope: "chat" });
  if (!policy.muteGlobalSkills) dirs.push({ dir: getSkillsDirPath(undefined, true), scope: "global" });

  for (const { dir, scope } of dirs) {
    const target = path.join(dir, `${slug}.md`);
    if (fs.existsSync(target)) {
      return { ok: true, slug, body: readBounded(target, MAX_SKILL_BYTES), scope };
    }
  }
  return { ok: false, error: `Skill '${name}' not found.` };
}

export function savePendingProposal(proposal: PendingLearnProposal, scopeId?: string): void {
  writeFileAtomic(getPendingFilePath(scopeId), JSON.stringify(proposal, null, 2));
}

export function loadPendingProposal(scopeId?: string): PendingLearnProposal | undefined {
  const file = getPendingFilePath(scopeId);
  try {
    if (!fs.existsSync(file)) return undefined;
    return JSON.parse(fs.readFileSync(file, "utf8")) as PendingLearnProposal;
  } catch {
    return undefined;
  }
}

export function clearPendingProposal(scopeId?: string): void {
  const file = getPendingFilePath(scopeId);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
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
        if (cleaned && !/^none\.?$/i.test(cleaned)) rules.push(cleaned);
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

export function injectLearnedMemory(
  messages: WireMessage[],
  scopeId?: string,
): MemoryInjectionResult {
  const sid = sanitizeScopeId(scopeId);
  const policy = loadScopePolicy(sid);
  const globalRules = policy.muteGlobalRules ? [] : loadRules(undefined, true);
  const scopedRules = sid !== "default" ? loadRules(sid, false) : [];
  const skills = listLearnedSkills(sid);

  if (globalRules.length === 0 && scopedRules.length === 0 && skills.length === 0) {
    return {
      messages,
      truncated: false,
      globalCount: 0,
      scopedCount: 0,
      skillCount: 0,
      globalMuted: policy.muteGlobalRules,
    };
  }

  const parts: string[] = [];
  if (globalRules.length > 0) {
    parts.push(`${PINNED_GLOBAL_RULES_HEADER}\n${globalRules.map((r) => `- ${r}`).join("\n")}`);
  }
  if (scopedRules.length > 0) {
    parts.push(`${PINNED_SCOPED_RULES_HEADER}\n${scopedRules.map((r) => `- ${r}`).join("\n")}`);
  }
  if (skills.length > 0) {
    parts.push(
      `[AVAILABLE LEARNED SKILLS — call sh_skill(action="read", name="<slug>") to load procedure]\n` +
        skills.map((s) => `- ${s.slug}: ${s.description || s.name}`).join("\n"),
    );
  }

  let block = parts.join("\n\n");
  let truncated = false;
  if (block.length > MAX_INJECTED_RULES_CHARS) {
    truncated = true;
    const cut = block.lastIndexOf("\n", MAX_INJECTED_RULES_CHARS - 100);
    block = `${block.slice(0, cut > 0 ? cut : MAX_INJECTED_RULES_CHARS - 100)}\n...[truncated at 6K-char budget — run /learn list]`;
  }

  const out = messages.map((m) => ({ ...m }));
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    if (
      !out[sysIdx].content.includes(PINNED_GLOBAL_RULES_HEADER) &&
      !out[sysIdx].content.includes(PINNED_SCOPED_RULES_HEADER)
    ) {
      out[sysIdx].content = `${block}\n\n${out[sysIdx].content}`;
    }
  } else {
    out.unshift({ role: "system", content: block });
  }

  return {
    messages: out,
    truncated,
    globalCount: globalRules.length,
    scopedCount: scopedRules.length,
    skillCount: skills.length,
    globalMuted: policy.muteGlobalRules,
  };
}

export function buildLearnExtractionPrompt(): string {
  return (
    `[SILICON /LEARN — EXTRACT REUSABLE RULES & SKILLS — DO NOT CALL TOOLS]\n` +
    `Analyze the conversation above for:\n` +
    `1. Explicit user corrections, constraints, preferences, or "never/always" rules.\n` +
    `2. Root-cause fixes or multi-step workflows that solved a tricky problem.\n\n` +
    `Output ONLY these exact Markdown sections (max 5 rules, max 2 skills):\n` +
    `## Rules\n- <concise rule>\n\n## Skill: <short-kebab-name>\nDescription: <1-line trigger>\n<numbered steps>`
  );
}
