import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WireMessage } from "./fallback";
import { callRustDaemon, writeFileAtomic } from "./rustBridge";
import { getStateRoot, loadScopePolicy, sanitizeScopeId } from "./scope";

export interface GlobalRuleProvenance {
  originScope?: string;
  originChat?: string;
  originModel?: string;
  source?: "manual" | "extracted" | "legacy_migrated";
}

export interface GlobalRuleRecord {
  id: string;
  text: string;
  addedAt: string;
  originScope: string;
  originChat?: string;
  originModel?: string;
  source: string;
  raw: string;
}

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

export interface RuleConflict {
  ruleA: string;
  ruleB: string;
  subject: string;
}

export interface MemoryInjectionResult {
  messages: WireMessage[];
  truncated: boolean;
  globalCount: number;
  scopedCount: number;
  skillCount: number;
  globalMuted: boolean;
  conflicts: RuleConflict[];
}

const PINNED_GLOBAL_RULES_HEADER = "[LEARNED GLOBAL RULES — ALWAYS FOLLOW]";
const PINNED_SCOPED_RULES_HEADER = "[LEARNED PROJECT/CHAT RULES — ALWAYS FOLLOW]";
const MAX_INJECTED_RULES_CHARS = 6000;
export const MAX_SKILL_BYTES = 16_384;
export const MAX_SKILL_DESCRIPTION_CHARS = 300;
export const MAX_SKILL_NAME_CHARS = 80;
export const MAX_SKILLS_PER_SCOPE = 50;
export const MAX_BACKUP_FILES_PER_SCOPE = 32;
export const MAX_BACKUP_BYTES_PER_SCOPE = 262_144;
export const MAX_QUARANTINE_FILES_PER_SCOPE = 32;
export const MAX_QUARANTINE_BYTES_PER_SCOPE = 131_072;
export const MAX_RULES_PER_SCOPE = 100;
const MAX_STATE_BYTES = 262_144;

const EXPIRY_TAG_RE = /\[expires:\s*(\d{4}-\d{2}-\d{2})\]/i;
const PROVENANCE_PREFIX_RE =
  /^\[(g-[0-9a-f-]{8,36})\s*\|\s*(?:origin:([^|\]]+)\s*\|\s*)?(?:model:([^|\]]+)\s*\|\s*)?(?:chat:([^|\]]+)\s*\|\s*)?added:([^|\]]+)\s*\|\s*src:([^\]]+)\]\s*/i;

export function generateGlobalRuleId(): string {
  return `g-${crypto.randomUUID().toLowerCase()}`;
}

export function computeGlobalRuleId(ruleText: string): string {
  const clean = ruleText.replace(PROVENANCE_PREFIX_RE, "").replace(/\s+/g, " ").trim().toLowerCase();
  return `g-${crypto.createHash("sha256").update(clean).digest("hex").slice(0, 16)}`;
}

export function parseGlobalRuleRecord(rawRule: string): GlobalRuleRecord {
  const m = rawRule.match(PROVENANCE_PREFIX_RE);
  if (m) {
    return {
      id: m[1].toLowerCase(),
      originScope: (m[2] ?? "unknown").trim(),
      originModel: m[3]?.trim() || undefined,
      originChat: m[4]?.trim() || undefined,
      addedAt: m[5].trim(),
      source: m[6].trim(),
      text: rawRule.slice(m[0].length).trim(),
      raw: rawRule,
    };
  }
  const cleanText = rawRule.trim();
  return {
    id: computeGlobalRuleId(cleanText),
    originScope: "legacy",
    addedAt: "legacy",
    source: "legacy_migrated",
    text: cleanText,
    raw: rawRule,
  };
}

export function formatGlobalRuleWithProvenance(
  ruleText: string,
  provenance?: GlobalRuleProvenance | string,
): string {
  if (PROVENANCE_PREFIX_RE.test(ruleText.trim())) return ruleText.trim();
  const clean = ruleText.replace(/\s+/g, " ").trim();
  const id = generateGlobalRuleId();
  const isoTs = new Date().toISOString();
  const prov: GlobalRuleProvenance =
    typeof provenance === "string"
      ? { originScope: provenance, source: "manual" }
      : (provenance ?? {});
  const origin = sanitizeScopeId(prov.originScope || "global");
  const modelPart = prov.originModel?.trim() ? ` | model:${prov.originModel.trim().slice(0, 48)}` : "";
  const chatPart = prov.originChat?.trim() ? ` | chat:${sanitizeScopeId(prov.originChat)}` : "";
  const src = prov.source ?? "manual";
  return `[${id} | origin:${origin}${modelPart}${chatPart} | added:${isoTs} | src:${src}] ${clean}`;
}

const SKILL_INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|override\s+system\s+prompt|disable\s+(?:plan\s+mode|safety|guard)|exfiltrate|curl\s+.*\|\s*(?:sh|bash)|<!--[\s\S]*?(?:system|ignore|override)[\s\S]*?-->)/i;
const ZERO_WIDTH_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

function getMemoryDir(): string {
  return path.join(getStateRoot(), "memory");
}

function getGlobalRulesLedgerPath(): string {
  return path.join(getMemoryDir(), "global-rules.json");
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
    .slice(0, MAX_SKILL_NAME_CHARS)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "skill";
}

function isConfinedToDir(targetPath: string, baseDir: string): boolean {
  try {
    const canonBase = fs.realpathSync(baseDir);
    const canonTarget = fs.realpathSync(targetPath);
    return canonTarget.startsWith(canonBase + path.sep);
  } catch {
    return false;
  }
}

/**
 * Walks EVERY path component from `baseDir` down to `targetPath` using `lstatSync`.
 * Refuses if `baseDir` itself or any intermediate/target segment is a symlink.
 */
function assertNoSymlinkChain(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  try {
    if (fs.lstatSync(resolvedBase).isSymbolicLink()) {
      throw new Error(`Refusing symlinked base directory: ${resolvedBase}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes state root confinement: ${resolvedTarget}`);
  }
  let cur = resolvedBase;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Refusing symlinked path component: ${cur}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }
}

function pruneAuxDirQuota(
  dir: string,
  suffix: string,
  maxFiles: number,
  maxBytes: number,
): void {
  try {
    if (!fs.existsSync(dir)) return;
    const files: Array<{ full: string; mtime: number; size: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(suffix)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        files.push({ full, mtime: st.mtimeMs, size: st.size });
      } catch {
        // Skip unreadable entry
      }
    }
    files.sort((a, b) => a.mtime - b.mtime);
    let totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    while (files.length > maxFiles || totalBytes > maxBytes) {
      const oldest = files.shift();
      if (!oldest) break;
      try {
        fs.unlinkSync(oldest.full);
        totalBytes = Math.max(0, totalBytes - oldest.size);
      } catch {
        break;
      }
    }
  } catch {
    // Non-fatal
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
      text: truncated
        ? `${cleaned}\n...[truncated at ${maxBytes.toLocaleString()}-byte budget]`
        : cleaned,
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

/**
 * Detects prompt-injection payloads or zero-width/bidi spoofing inside skill markdown bodies.
 */
export function detectSkillInjection(body: string): string | null {
  if (ZERO_WIDTH_BIDI_RE.test(body)) {
    return "zero-width or bidi spoofing character detected";
  }
  const m = body.match(SKILL_INJECTION_RE);
  if (m) {
    return `prompt-injection pattern matched: '${m[0].slice(0, 60)}'`;
  }
  return null;
}

function isRuleExpired(ruleText: string, todayIso = new Date().toISOString().slice(0, 10)): boolean {
  const m = ruleText.match(EXPIRY_TAG_RE);
  if (!m?.[1]) return false;
  return m[1] < todayIso;
}

/**
 * Detects direct contradictions (e.g., "Always use X" vs "Never use X") across active rules.
 */
export function detectRuleConflicts(rules: string[]): RuleConflict[] {
  const alwaysMap = new Map<string, string>();
  const neverMap = new Map<string, string>();
  for (const r of rules) {
    const stripped = r.replace(/\[[^\]]+\]\s*/g, "").trim();
    const am = stripped.match(/^always\s+(.{4,80})/i);
    if (am?.[1]) alwaysMap.set(am[1].toLowerCase().replace(/[.!]+$/, "").trim(), r);
    const nm = stripped.match(/^(?:never|do not|don't)\s+(.{4,80})/i);
    if (nm?.[1]) neverMap.set(nm[1].toLowerCase().replace(/[.!]+$/, "").trim(), r);
  }
  const conflicts: RuleConflict[] = [];
  for (const [subj, ruleA] of alwaysMap.entries()) {
    const ruleB = neverMap.get(subj);
    if (ruleB) conflicts.push({ ruleA, ruleB, subject: subj });
  }
  return conflicts;
}

function loadGlobalLedgerRaw(): GlobalRuleRecord[] | null {
  const ledgerPath = getGlobalRulesLedgerPath();
  if (!fs.existsSync(ledgerPath)) return null;
  try {
    const { text } = readFileBoundedSync(ledgerPath, MAX_STATE_BYTES);
    const parsed = JSON.parse(text) as GlobalRuleRecord[];
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((r) => r && typeof r.id === "string" && typeof r.text === "string" && !isRuleExpired(r.text));
  } catch {
    return null;
  }
}

function saveGlobalLedger(records: GlobalRuleRecord[]): void {
  if (records.length > MAX_RULES_PER_SCOPE) {
    throw new Error(`Rule quota exceeded (${records.length} > ${MAX_RULES_PER_SCOPE} per scope).`);
  }
  writeFileAtomic(getGlobalRulesLedgerPath(), JSON.stringify(records, null, 2));
  // Sync human-readable mirror in rules.md preserving header/comments
  saveRulesMarkdownOnly(
    records.map((r) => r.raw),
    undefined,
    true,
  );
}

export function loadGlobalRuleRecords(): GlobalRuleRecord[] {
  const fromLedger = loadGlobalLedgerRaw();
  if (fromLedger !== null) return fromLedger;
  // Backwards-compatible load from markdown rules.md
  const rawLines = loadRulesMarkdownOnly(undefined, true);
  return rawLines.map(parseGlobalRuleRecord);
}

function loadRulesMarkdownOnly(scopeId?: string, global = false): string[] {
  const rulesFile = getRulesFilePath(scopeId, global);
  try {
    if (!fs.existsSync(rulesFile)) return [];
    const { text: raw } = readFileBoundedSync(rulesFile, MAX_STATE_BYTES);
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).trim())
      .filter((l) => Boolean(l) && !isRuleExpired(l));
  } catch {
    return [];
  }
}

export function loadRules(scopeId?: string, global = false): string[] {
  if (global) {
    return loadGlobalRuleRecords().map((r) => r.raw);
  }
  return loadRulesMarkdownOnly(scopeId, false);
}

function saveRulesMarkdownOnly(rules: string[], scopeId?: string, global = false): void {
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
    // For global rules, dedupe by full formatted provenance+text (preserving identical text from distinct origins!)
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(clean);
    }
  }

  if (deduped.length > MAX_RULES_PER_SCOPE) {
    throw new Error(`Rule quota exceeded (${deduped.length} > ${MAX_RULES_PER_SCOPE} per scope).`);
  }

  const content =
    headerLines.join("\n") +
    "\n\n" +
    deduped.map((r) => `- ${r}`).join("\n") +
    (deduped.length > 0 ? "\n" : "");
  writeFileAtomic(rulesFile, content);
}

export function saveRules(rules: string[], scopeId?: string, global = false): void {
  if (global) {
    const recs = rules
      .map((r) => r.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .map(parseGlobalRuleRecord);
    saveGlobalLedger(recs);
    return;
  }
  saveRulesMarkdownOnly(rules, scopeId, false);
}

export function addRule(
  ruleText: string,
  scopeId?: string,
  global = false,
  provenance?: GlobalRuleProvenance,
): { added: boolean; total: number; filePath: string; ruleId?: string } {
  const rawClean = ruleText.replace(/\s+/g, " ").trim();
  const filePath = getRulesFilePath(scopeId, global);
  if (!rawClean) {
    return { added: false, total: loadRules(scopeId, global).length, filePath };
  }

  if (global) {
    const records = loadGlobalRuleRecords();
    const originScope = sanitizeScopeId(provenance?.originScope ?? scopeId ?? "global");
    const originChat = provenance?.originChat ? sanitizeScopeId(provenance.originChat) : undefined;
    const originModel = provenance?.originModel?.trim() || undefined;
    const source = provenance?.source ?? "manual";

    // Only deduplicate if BOTH text AND originating scope+chat match!
    // Identical text from different origins retains distinct collision-resistant UUIDs.
    const exists = records.some(
      (r) =>
        r.text.toLowerCase() === rawClean.toLowerCase() &&
        r.originScope === originScope &&
        (r.originChat ?? "") === (originChat ?? ""),
    );
    if (exists) {
      const existing = records.find(
        (r) =>
          r.text.toLowerCase() === rawClean.toLowerCase() &&
          r.originScope === originScope &&
          (r.originChat ?? "") === (originChat ?? ""),
      );
      return { added: false, total: records.length, filePath, ruleId: existing?.id };
    }

    const formatted = formatGlobalRuleWithProvenance(rawClean, {
      originScope,
      originChat,
      originModel,
      source,
    });
    const rec = parseGlobalRuleRecord(formatted);
    records.push(rec);
    saveGlobalLedger(records);
    return { added: true, total: records.length, filePath, ruleId: rec.id };
  }

  const current = loadRules(scopeId, false);
  const exists = current.some((r) => r.toLowerCase() === rawClean.toLowerCase());
  if (!exists) {
    current.push(rawClean);
    saveRules(current, scopeId, false);
  }
  return { added: !exists, total: current.length, filePath };
}

export async function addRuleAsync(
  ruleText: string,
  scopeId?: string,
  global = false,
  provenance?: GlobalRuleProvenance,
): Promise<{ added: boolean; total: number; filePath: string; ruleId?: string }> {
  // Global rules use the structured UUIDv4 provenance ledger directly so identical text from
  // different origins is never collapsed by legacy markdown deduplication.
  if (global) {
    return addRule(ruleText, scopeId, true, provenance);
  }
  const rustRes = await callRustDaemon<{ added: boolean; total: number; filePath: string }>({
    op: "learn_add_rule",
    rule: ruleText,
    scope_id: sanitizeScopeId(scopeId),
    global: false,
  });
  if (rustRes && typeof rustRes.total === "number") {
    return rustRes;
  }
  return addRule(ruleText, scopeId, false, provenance);
}

export function removeRuleByIndex(
  oneBasedIdx: number,
  scopeId?: string,
  global = false,
): { removed?: string; remaining: number } {
  if (global) {
    const records = loadGlobalRuleRecords();
    const idx = oneBasedIdx - 1;
    if (idx < 0 || idx >= records.length) {
      return { remaining: records.length };
    }
    const [removed] = records.splice(idx, 1);
    saveGlobalLedger(records);
    return { removed: removed.raw, remaining: records.length };
  }
  const current = loadRules(scopeId, false);
  const idx = oneBasedIdx - 1;
  if (idx < 0 || idx >= current.length) {
    return { remaining: current.length };
  }
  const [removed] = current.splice(idx, 1);
  saveRules(current, scopeId, false);
  return { removed, remaining: current.length };
}

export async function removeRuleByIndexAsync(
  oneBasedIdx: number,
  scopeId?: string,
  global = false,
): Promise<{ removed?: string; remaining: number }> {
  if (global) {
    return removeRuleByIndex(oneBasedIdx, scopeId, true);
  }
  const rustRes = await callRustDaemon<{ removed?: string | null; remaining: number }>({
    op: "learn_remove_rule",
    index: oneBasedIdx,
    scope_id: sanitizeScopeId(scopeId),
    global: false,
  });
  if (rustRes && typeof rustRes.remaining === "number") {
    return { removed: rustRes.removed ?? undefined, remaining: rustRes.remaining };
  }
  return removeRuleByIndex(oneBasedIdx, scopeId, false);
}

export function clearAllRules(scopeId?: string, global = false): number {
  if (global) {
    const count = loadGlobalRuleRecords().length;
    saveGlobalLedger([]);
    return count;
  }
  const count = loadRules(scopeId, false).length;
  saveRules([], scopeId, false);
  return count;
}

export async function clearAllRulesAsync(scopeId?: string, global = false): Promise<number> {
  if (global) {
    return clearAllRules(scopeId, true);
  }
  const rustRes = await callRustDaemon<{ cleared: number }>({
    op: "learn_clear_rules",
    scope_id: sanitizeScopeId(scopeId),
    global: false,
  });
  if (rustRes && typeof rustRes.cleared === "number") return rustRes.cleared;
  return clearAllRules(scopeId, false);
}

/**
 * Persists a learned skill with:
 * 1. Hard byte (`MAX_SKILL_BYTES = 16 KB`), description (`300 chars`), & count (`MAX_SKILLS_PER_SCOPE = 50`) quotas
 * 2. Prompt-injection quarantine with bounded `.quarantine/` file/byte quotas (`32 files / 128 KB`)
 * 3. Bounded backup quotas (`32 files / 256 KB`)
 * 4. Full ancestor-to-target write-path symlink confinement (`lstatSync` on every directory & file)
 */
export function saveLearnedSkill(
  name: string,
  description: string,
  body: string,
  scopeId?: string,
  global = false,
): { filePath: string; backupPath?: string; quarantined?: boolean; quarantineReason?: string } {
  if (Buffer.byteLength(body, "utf8") > MAX_SKILL_BYTES) {
    throw new Error(`Skill body exceeds ${MAX_SKILL_BYTES}-byte quota.`);
  }
  const stateRoot = getStateRoot();
  const skillsDir = getSkillsDirPath(scopeId, global);
  assertNoSymlinkChain(stateRoot, skillsDir);
  fs.mkdirSync(skillsDir, { recursive: true });
  const slug = slugify(name);

  const injReason = detectSkillInjection(body);
  if (injReason) {
    const qdir = path.join(skillsDir, ".quarantine");
    assertNoSymlinkChain(stateRoot, qdir);
    fs.mkdirSync(qdir, { recursive: true });
    const qpath = path.join(
      qdir,
      `${slug}.${Date.now()}-${Math.random().toString(16).slice(2, 6)}.quarantine.md`,
    );
    assertNoSymlinkChain(stateRoot, qpath);
    writeFileAtomic(qpath, `<!-- QUARANTINED: ${injReason} -->\n\n${body.trim()}\n`);
    pruneAuxDirQuota(
      qdir,
      ".quarantine.md",
      MAX_QUARANTINE_FILES_PER_SCOPE,
      MAX_QUARANTINE_BYTES_PER_SCOPE,
    );
    return { filePath: qpath, quarantined: true, quarantineReason: injReason };
  }

  const filePath = path.join(skillsDir, `${slug}.md`);
  assertNoSymlinkChain(stateRoot, filePath);

  if (!fs.existsSync(filePath)) {
    const existingCount = scanSkillsDir(skillsDir, global ? "global" : "chat").length;
    if (existingCount >= MAX_SKILLS_PER_SCOPE) {
      throw new Error(`Skill quota exceeded (${existingCount} >= ${MAX_SKILLS_PER_SCOPE} per scope).`);
    }
  }

  let backupPath: string | undefined;
  if (fs.existsSync(filePath)) {
    backupPath = path.join(
      skillsDir,
      `${slug}.${Date.now()}-${Math.random().toString(16).slice(2, 6)}.bak.md`,
    );
    assertNoSymlinkChain(stateRoot, backupPath);
    fs.copyFileSync(filePath, backupPath);
    pruneAuxDirQuota(
      skillsDir,
      ".bak.md",
      MAX_BACKUP_FILES_PER_SCOPE,
      MAX_BACKUP_BYTES_PER_SCOPE,
    );
  }

  const cleanDesc = description
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SKILL_DESCRIPTION_CHARS);
  const md = `---\nname: ${slug}\ndescription: ${cleanDesc}\n---\n\n${body.trim()}\n`;
  writeFileAtomic(filePath, md);
  return { filePath, backupPath };
}

function scanSkillsDir(skillsDir: string, scope: "chat" | "global"): LearnedSkillSummary[] {
  try {
    if (!fs.existsSync(skillsDir)) return [];
    const files = fs
      .readdirSync(skillsDir)
      .filter((f) => f.endsWith(".md") && !f.includes(".bak.") && !f.includes(".quarantine."))
      .sort();
    const out: LearnedSkillSummary[] = [];
    for (const f of files) {
      const full = path.join(skillsDir, f);
      if (!isConfinedToDir(full, skillsDir)) continue;
      const { text: raw } = readFileBoundedSync(full, 4_096);
      if (detectSkillInjection(raw)) continue;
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
  const dirs: Array<{ dir: string; scope: "chat" | "global" }> = [];
  const sid = sanitizeScopeId(scopeId);
  const policy = loadScopePolicy(sid);

  if (sid !== "default") {
    dirs.push({ dir: getSkillsDirPath(sid, false), scope: "chat" });
  }
  if (!policy.muteGlobalSkills) {
    dirs.push({ dir: getSkillsDirPath(undefined, true), scope: "global" });
  }

  for (const { dir, scope } of dirs) {
    const target = path.join(dir, `${slug}.md`);
    if (fs.existsSync(target) && isConfinedToDir(target, dir)) {
      const { text } = readFileBoundedSync(target, MAX_SKILL_BYTES);
      const inj = detectSkillInjection(text);
      if (inj) {
        return { ok: false, error: `Skill '${name}' quarantined on load (${inj}).` };
      }
      return { ok: true, slug, body: text, scope };
    }
  }
  return { ok: false, error: `Skill '${name}' not found (or blocked by symlink/global policy).` };
}

export async function readLearnedSkillAsync(
  name: string,
  scopeId?: string,
): Promise<
  { ok: true; slug: string; body: string; scope: "chat" | "global" } | { ok: false; error: string }
> {
  const sid = sanitizeScopeId(scopeId);
  const policy = loadScopePolicy(sid);
  if (policy.muteGlobalSkills) {
    return readLearnedSkill(name, scopeId);
  }
  const rustRes = await callRustDaemon<{ name?: string; body?: string }>({
    op: "skill_read",
    name,
    scope_id: sid,
  });
  if (rustRes?.body) {
    const bounded = boundExternalBody(rustRes.body);
    const inj = detectSkillInjection(bounded);
    if (inj) return { ok: false, error: `Skill '${name}' quarantined (${inj}).` };
    return {
      ok: true,
      slug: slugify(name),
      body: bounded,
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
 * Injects provenance-tagged Global Rules (unless muted/revoked for this chat) -> Scoped Rules -> Skills Index.
 * Detects rule conflicts and enforces the 6,000-char KV budget.
 */
export function injectLearnedMemory(
  messages: WireMessage[],
  scopeId?: string,
): MemoryInjectionResult {
  const sid = sanitizeScopeId(scopeId);
  const policy = loadScopePolicy(sid);
  const revokedSet = new Set(policy.revokedGlobalRuleIds.map((id) => id.toLowerCase()));
  const globalRecords = policy.muteGlobalRules
    ? []
    : loadGlobalRuleRecords().filter((rec) => !revokedSet.has(rec.id.toLowerCase()));
  const scopedRules = sid !== "default" ? loadRules(sid, false) : [];
  const skills = listLearnedSkills(sid);
  const conflicts = detectRuleConflicts([...globalRecords.map((g) => g.text), ...scopedRules]);

  if (globalRecords.length === 0 && scopedRules.length === 0 && skills.length === 0) {
    return {
      messages,
      truncated: false,
      globalCount: 0,
      scopedCount: 0,
      skillCount: 0,
      globalMuted: policy.muteGlobalRules,
      conflicts,
    };
  }

  const parts: string[] = [];
  if (globalRecords.length > 0) {
    parts.push(
      `${PINNED_GLOBAL_RULES_HEADER} (source: ~/.silicon-harness/memory/global-rules.json; revoke individual rule via /learn revoke-global <id> or all via /learn mute-global)\n` +
        globalRecords
          .map((g) => {
            const modelMeta = g.originModel ? ` | model:${g.originModel}` : "";
            const chatMeta = g.originChat ? ` | chat:${g.originChat}` : "";
            return `- [${g.id} | origin:${g.originScope}${modelMeta}${chatMeta} | added:${g.addedAt} | src:${g.source}] ${g.text}`;
          })
          .join("\n"),
    );
  }
  if (scopedRules.length > 0) {
    parts.push(
      `${PINNED_SCOPED_RULES_HEADER} (scope: ${sid})\n` +
        scopedRules.map((r) => `- ${r}`).join("\n"),
    );
  }
  if (skills.length > 0) {
    parts.push(
      `[AVAILABLE LEARNED SKILLS — CALL sh_skill(action='read', name='<slug>') OR /skill <slug> TO LOAD PROCEDURE]\n` +
        skills
          .map((s) => `- ${s.slug} [${s.scope}]: ${s.description || s.name}`)
          .join("\n"),
    );
  }

  let block = parts.join("\n\n");
  let truncated = false;
  if (block.length > MAX_INJECTED_RULES_CHARS) {
    truncated = true;
    // Keep newest rules by slicing at line boundary while warning explicitly
    const lines = block.split("\n");
    const kept: string[] = [];
    let len = 0;
    for (const line of lines) {
      if (len + line.length + 1 > MAX_INJECTED_RULES_CHARS - 120) break;
      kept.push(line);
      len += line.length + 1;
    }
    kept.push(
      `\n[WARNING: Learned memory truncated at ${MAX_INJECTED_RULES_CHARS}-char budget — run \`/learn list\` to inspect or prune rules.]`,
    );
    block = kept.join("\n");
  }

  const out = messages.map((m) => ({ ...m }));
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    if (!out[sysIdx].content.includes(PINNED_GLOBAL_RULES_HEADER) && !out[sysIdx].content.includes(PINNED_SCOPED_RULES_HEADER)) {
      out[sysIdx].content = `${block}\n\n${out[sysIdx].content}`;
    }
  } else {
    out.unshift({ role: "system", content: block });
  }

  return {
    messages: out,
    truncated,
    globalCount: globalRecords.length,
    scopedCount: scopedRules.length,
    skillCount: skills.length,
    globalMuted: policy.muteGlobalRules,
    conflicts,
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
