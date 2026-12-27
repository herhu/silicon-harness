import * as fs from "node:fs";
import * as path from "node:path";
import type { WireMessage } from "./fallback";
import { callRustDaemon, writeFileAtomic } from "./rustBridge";
import { getStateRoot, sanitizeScopeId } from "./scope";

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
  skills: Array<{
    name: string;
    description: string;
    body: string;
  }>;
  rawMarkdown: string;
}

export interface MemoryInjectionResult {
  messages: WireMessage[];
  truncated: boolean;
  globalCount: number;
  scopedCount: number;
  skillCount: number;
}

const PINNED_GLOBAL_RULES_HEADER = "[LEARNED GLOBAL RULES — ALWAYS FOLLOW]";
const PINNED_SCOPED_RULES_HEADER = "[LEARNED PROJECT/CHAT RULES — ALWAYS FOLLOW]";
const MAX_INJECTED_RULES_CHARS = 6000;
export const MAX_SKILL_BYTES = 16_384;
const MAX_STATE_BYTES = 262_144;

function getMemoryDir(): string {
  return path.join(getStateRoot(), "memory");
}

export function getSkillsDirPath(scopeId?: string, global = false): string {
  if (global) return path.join(getMemoryDir(), "skills");
  const sid = sanitizeScopeId(scopeId);
  if (sid === "default") return path.join(getMemoryDir(), "skills");
  return path.join(getStateRoot(), "scopes", sid, "skills");
}

export function getRulesFilePath(scopeId?: string, global = false): string {
  if (global) return path.join(getMemoryDir(), "rules.md");
  const sid = sanitizeScopeId(scopeId);
  if (sid === "default") return path.join(getMemoryDir(), "rules.md");
  return path.join(getStateRoot(), "scopes", sid, "rules.md");
}

function getPendingFilePath(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  if (sid === "default") return path.join(getMemoryDir(), "pending-learn.json");
  return path.join(getStateRoot(), "scopes", sid, "pending-learn.json");
}

function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "skill";
}

/**
 * Resolves symlinks via `realpathSync` so a symlink inside `skills/` pointing outside is rejected.
 */
function isConfinedToDir(targetPath: string, baseDir: string): boolean {
  try {
    const canonBase = fs.realpathSync(baseDir);
    const canonTarget = fs.realpathSync(targetPath);
    return canonTarget.startsWith(canonBase + path.sep);
  } catch {
    return false;
  }
}

function readFileBoundedSync(
  filePath: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes + 1, 0);
    const truncated = bytesRead > maxBytes;
    const slice = buf.subarray(0, truncated ? maxBytes : bytesRead);
    const cleaned = slice.toString("utf8").replace(/\0/g, "");
    return {
      text: truncated ? `${cleaned}\n...[truncated at ${maxBytes.toLocaleString()}-byte budget]` : cleaned,
      truncated,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function boundExternalBody(raw: string): string {
  const cleaned = raw.replace(/\0/g, "");
  if (Buffer.byteLength(cleaned, "utf8") <= MAX_SKILL_BYTES) return cleaned;
  return `${cleaned.slice(0, MAX_SKILL_BYTES)}\n...[truncated at ${MAX_SKILL_BYTES.toLocaleString()}-byte budget]`;
}

export function loadRules(scopeId?: string, global = false): string[] {
  const rulesFile = getRulesFilePath(scopeId, global);
  try {
    if (!fs.existsSync(rulesFile)) return [];
    const { text: raw } = readFileBoundedSync(rulesFile, MAX_STATE_BYTES);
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

/**
 * Preserves manual comments/notes (all non-`- ` lines) in `rules.md` while atomically updating rules.
 */
export function saveRules(rules: string[], scopeId?: string, global = false): void {
  const rulesFile = getRulesFilePath(scopeId, global);
  fs.mkdirSync(path.dirname(rulesFile), { recursive: true });

  const headerLines: string[] = [];
  if (fs.existsSync(rulesFile)) {
    try {
      const { text: existing } = readFileBoundedSync(rulesFile, MAX_STATE_BYTES);
      for (const line of existing.split(/\r?\n/)) {
        if (!line.trimStart().startsWith("- ")) {
          headerLines.push(line);
        }
      }
    } catch {
      // Ignore
    }
  }
  while (headerLines.length > 0 && headerLines[headerLines.length - 1].trim() === "") {
    headerLines.pop();
  }
  if (headerLines.length === 0) {
    headerLines.push(
      global
        ? "# Silicon Harness — Global Learned Rules"
        : "# Silicon Harness — Scoped Project/Chat Rules",
    );
  }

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
    headerLines.join("\n") +
    "\n\n" +
    deduped.map((r) => `- ${r}`).join("\n") +
    (deduped.length > 0 ? "\n" : "");
  writeFileAtomic(rulesFile, content);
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

export async function addRuleAsync(
  ruleText: string,
  scopeId?: string,
  global = false,
): Promise<{ added: boolean; total: number; filePath: string }> {
  const rustRes = await callRustDaemon<{ added: boolean; total: number; filePath: string }>({
    op: "learn_add_rule",
    rule: ruleText,
    scope_id: sanitizeScopeId(scopeId),
    global,
  });
  if (rustRes && typeof rustRes.total === "number") return rustRes;
  return addRule(ruleText, scopeId, global);
}

export function removeRuleByIndex(
  oneBasedIdx: number,
  scopeId?: string,
  global = false,
): { removed?: string; remaining: number } {
  const current = loadRules(scopeId, global);
  const idx = oneBasedIdx - 1;
  if (idx < 0 || idx >= current.length) {
    return { remaining: current.length };
  }
  const [removed] = current.splice(idx, 1);
  saveRules(current, scopeId, global);
  return { removed, remaining: current.length };
}

export async function removeRuleByIndexAsync(
  oneBasedIdx: number,
  scopeId?: string,
  global = false,
): Promise<{ removed?: string; remaining: number }> {
  const rustRes = await callRustDaemon<{ removed?: string | null; remaining: number }>({
    op: "learn_remove_rule",
    index: oneBasedIdx,
    scope_id: sanitizeScopeId(scopeId),
    global,
  });
  if (rustRes && typeof rustRes.remaining === "number") {
    return { removed: rustRes.removed ?? undefined, remaining: rustRes.remaining };
  }
  return removeRuleByIndex(oneBasedIdx, scopeId, global);
}

export function clearAllRules(scopeId?: string, global = false): number {
  const count = loadRules(scopeId, global).length;
  saveRules([], scopeId, global);
  return count;
}

export async function clearAllRulesAsync(scopeId?: string, global = false): Promise<number> {
  const rustRes = await callRustDaemon<{ cleared: number }>({
    op: "learn_clear_rules",
    scope_id: sanitizeScopeId(scopeId),
    global,
  });
  if (rustRes && typeof rustRes.cleared === "number") return rustRes.cleared;
  return clearAllRules(scopeId, global);
}

/**
 * Persists a learned skill into scoped `scopes/<scopeId>/skills/<slug>.md` by default
 * (or `memory/skills/<slug>.md` when `global === true`), creating a `.bak.md` backup on overwrite.
 */
export function saveLearnedSkill(
  name: string,
  description: string,
  body: string,
  scopeId?: string,
  global = false,
): { filePath: string; backupPath?: string } {
  const skillsDir = getSkillsDirPath(scopeId, global);
  fs.mkdirSync(skillsDir, { recursive: true });
  const slug = slugify(name);
  const filePath = path.join(skillsDir, `${slug}.md`);
  let backupPath: string | undefined;
  if (fs.existsSync(filePath)) {
    backupPath = path.join(skillsDir, `${slug}.${Math.floor(Date.now() / 1000)}.bak.md`);
    fs.copyFileSync(filePath, backupPath);
  }
  const cleanDesc = description.replace(/\r?\n/g, " ").trim();
  const md = `---\nname: ${slug}\ndescription: ${cleanDesc}\n---\n\n${body.trim()}\n`;
  writeFileAtomic(filePath, md);
  return { filePath, backupPath };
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
      if (!isConfinedToDir(full, skillsDir)) continue;
      const { text: raw } = readFileBoundedSync(full, 4_096);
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
  if (sid !== "default") {
    for (const s of scanSkillsDir(getSkillsDirPath(sid, false), "chat")) {
      if (!seen.has(s.slug)) {
        seen.add(s.slug);
        out.push(s);
      }
    }
  }
  for (const s of scanSkillsDir(getSkillsDirPath(undefined, true), "global")) {
    if (!seen.has(s.slug)) {
      seen.add(s.slug);
      out.push(s);
    }
  }
  return out;
}

/**
 * Loads the full Markdown body of a learned skill:
 * - Resolves scoped chat skill first, then global skill fallback
 * - Enforces `realpathSync` symlink confinement inside the skills directory
 * - Enforces a strict `MAX_SKILL_BYTES` (16 KB) read budget
 */
export function readLearnedSkill(
  name: string,
  scopeId?: string,
): { ok: true; slug: string; body: string; scope: "chat" | "global" } | { ok: false; error: string } {
  const slug = slugify(name);
  const dirs: Array<{ dir: string; scope: "chat" | "global" }> = [];
  const sid = sanitizeScopeId(scopeId);
  if (sid !== "default") {
    dirs.push({ dir: getSkillsDirPath(sid, false), scope: "chat" });
  }
  dirs.push({ dir: getSkillsDirPath(undefined, true), scope: "global" });

  for (const { dir, scope } of dirs) {
    const target = path.join(dir, `${slug}.md`);
    if (fs.existsSync(target) && isConfinedToDir(target, dir)) {
      const { text } = readFileBoundedSync(target, MAX_SKILL_BYTES);
      return { ok: true, slug, body: text, scope };
    }
  }
  return { ok: false, error: `Skill '${name}' not found (or blocked by symlink confinement).` };
}

export async function readLearnedSkillAsync(
  name: string,
  scopeId?: string,
): Promise<
  { ok: true; slug: string; body: string; scope: "chat" | "global" } | { ok: false; error: string }
> {
  const sid = sanitizeScopeId(scopeId);
  const rustRes = await callRustDaemon<{ name?: string; body?: string }>({
    op: "skill_read",
    name,
    scope_id: sid,
  });
  if (rustRes?.body) {
    return {
      ok: true,
      slug: slugify(name),
      body: boundExternalBody(rustRes.body),
      scope: sid !== "default" ? "chat" : "global",
    };
  }
  return readLearnedSkill(name, scopeId);
}

export function savePendingProposal(proposal: PendingLearnProposal, scopeId?: string): void {
  writeFileAtomic(getPendingFilePath(scopeId), JSON.stringify(proposal, null, 2));
}

export function loadPendingProposal(scopeId?: string): PendingLearnProposal | undefined {
  const file = getPendingFilePath(scopeId);
  try {
    if (!fs.existsSync(file)) return undefined;
    const { text } = readFileBoundedSync(file, MAX_STATE_BYTES);
    return JSON.parse(text) as PendingLearnProposal;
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

/**
 * Injects Global Rules -> Scoped Project/Chat Rules -> Available Skills Index into `messages[0]`.
 * Truncates cleanly on line boundaries and returns `truncated: true` so the UI warns the user.
 */
export function injectLearnedMemory(
  messages: WireMessage[],
  scopeId?: string,
): MemoryInjectionResult {
  const sid = sanitizeScopeId(scopeId);
  const globalRules = loadRules(undefined, true);
  const scopedRules = sid !== "default" ? loadRules(sid, false) : [];
  const skills = listLearnedSkills(sid);

  if (globalRules.length === 0 && scopedRules.length === 0 && skills.length === 0) {
    return { messages, truncated: false, globalCount: 0, scopedCount: 0, skillCount: 0 };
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
      `[AVAILABLE LEARNED SKILLS — call sh_skill(action="read", name="...") to load full procedure]\n` +
        skills.map((s) => `- ${s.name} [${s.scope}]: ${s.description || s.filePath}`).join("\n"),
    );
  }

  let block = parts.join("\n\n");
  let truncated = false;
  if (block.length > MAX_INJECTED_RULES_CHARS) {
    truncated = true;
    const cut = block.lastIndexOf("\n", MAX_INJECTED_RULES_CHARS);
    const safeEnd = cut > 0 ? cut : MAX_INJECTED_RULES_CHARS;
    block =
      block.slice(0, safeEnd) +
      "\n...[omitted trailing entries beyond 6,000-char KV budget — prune via /learn remove <N>]";
  }

  if (
    messages.some(
      (m) =>
        m.role === "system" &&
        (m.content.includes(PINNED_GLOBAL_RULES_HEADER) ||
          m.content.includes(PINNED_SCOPED_RULES_HEADER)),
    )
  ) {
    return {
      messages,
      truncated,
      globalCount: globalRules.length,
      scopedCount: scopedRules.length,
      skillCount: skills.length,
    };
  }

  const nextMessages: WireMessage[] =
    messages.length > 0 && messages[0].role === "system"
      ? [
          {
            ...messages[0],
            content: `${messages[0].content.trimEnd()}\n\n${block}`,
          },
          ...messages.slice(1),
        ]
      : [{ role: "system", content: block }, ...messages];

  return {
    messages: nextMessages,
    truncated,
    globalCount: globalRules.length,
    scopedCount: scopedRules.length,
    skillCount: skills.length,
  };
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
