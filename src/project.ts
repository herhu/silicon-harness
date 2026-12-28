import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WireMessage } from "./fallback";
import { writeFileAtomic } from "./rustBridge";
import { getStateRoot, sanitizeScopeId } from "./scope";

export interface ProjectEntry {
  name: string;
  rootPath: string;
  addedAtMs: number;
  lastUsedAtMs: number;
  sandboxed: boolean;
  boundScopeId?: string;
}

export interface ProjectSkillSummary {
  slug: string;
  name: string;
  description: string;
  filePath: string;
}

export interface ScaffoldResult {
  created: string[];
  gitInitialized: boolean;
}

export const PINNED_PROJECT_HEADER = "[PROJECT WORKSPACE — SANDBOXED]";
const MAX_AGENTS_BYTES = 4_096;
const MAX_SKILL_BYTES = 16_384;
const MAX_REGISTERED_PROJECTS = 40;

function getProjectsRegistryPath(): string {
  return path.join(getStateRoot(), "projects.json");
}

function getGlobalActiveProjectPath(): string {
  return path.join(getStateRoot(), "active-project.json");
}

function getScopeProjectPath(scopeId?: string): string {
  const sid = sanitizeScopeId(scopeId);
  return sid === "default"
    ? getGlobalActiveProjectPath()
    : path.join(getStateRoot(), "scopes", sid, "project.json");
}

function slugifyName(text: string): string {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || "project";
}

function readBounded(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes + 1, 0);
    const truncated = bytesRead > maxBytes;
    const text = buf
      .subarray(0, truncated ? maxBytes : bytesRead)
      .toString("utf8")
      .replace(/\0/g, "");
    return truncated
      ? `${text}\n...[truncated at ${maxBytes.toLocaleString()}-byte budget]`
      : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveProjectInputPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return path.join(os.homedir(), "projects");
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.resolve(os.homedir(), trimmed.slice(2));
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    return path.resolve(trimmed);
  }
  return path.join(os.homedir(), "projects", slugifyName(trimmed));
}

export function listRegisteredProjects(): ProjectEntry[] {
  const file = getProjectsRegistryPath();
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return (parsed as ProjectEntry[])
      .filter((e) => e && typeof e.rootPath === "string" && e.rootPath.trim())
      .map((e) => ({
        name: e.name || path.basename(e.rootPath),
        rootPath: path.resolve(e.rootPath),
        addedAtMs: typeof e.addedAtMs === "number" ? e.addedAtMs : Date.now(),
        lastUsedAtMs: typeof e.lastUsedAtMs === "number" ? e.lastUsedAtMs : Date.now(),
        sandboxed: e.sandboxed !== false,
      }))
      .sort((a, b) => b.lastUsedAtMs - a.lastUsedAtMs);
  } catch {
    return [];
  }
}

export function registerProject(rootPath: string): ProjectEntry {
  const resolved = path.resolve(rootPath);
  const now = Date.now();
  const existing = listRegisteredProjects();
  const prev = existing.find((e) => e.rootPath === resolved);
  const entry: ProjectEntry = {
    name: path.basename(resolved) || "project",
    rootPath: resolved,
    addedAtMs: prev?.addedAtMs ?? now,
    lastUsedAtMs: now,
    sandboxed: true,
  };
  const updated = [
    entry,
    ...existing.filter((e) => e.rootPath !== resolved),
  ]
    .sort((a, b) => b.lastUsedAtMs - a.lastUsedAtMs)
    .slice(0, MAX_REGISTERED_PROJECTS);
  writeFileAtomic(getProjectsRegistryPath(), JSON.stringify(updated, null, 2));
  return entry;
}

export function scaffoldProjectKit(projectRoot: string): ScaffoldResult {
  const resolved = path.resolve(projectRoot);
  fs.mkdirSync(resolved, { recursive: true });
  const created: string[] = [];

  const agentsPath = path.join(resolved, "AGENTS.md");
  if (!fs.existsSync(agentsPath)) {
    const name = path.basename(resolved) || "Project";
    writeFileAtomic(
      agentsPath,
      `# ${name} — Agent Guidelines\n\n` +
        `## Stack & Build\n- Add build & test commands here.\n\n` +
        `## Rules\n- Keep edits focused and run tests after changes.\n`,
    );
    created.push("AGENTS.md");
  }

  for (const rel of [path.join(".silicon", "skills"), path.join(".silicon", "plans")]) {
    const dir = path.join(resolved, rel);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      created.push(`${rel}/`);
    }
  }

  let gitInitialized = false;
  if (!fs.existsSync(path.join(resolved, ".git"))) {
    try {
      execFileSync("git", ["init"], {
        cwd: resolved,
        stdio: "ignore",
        timeout: 5_000,
      });
      gitInitialized = true;
      created.push(".git/");
    } catch {
      // git binary optional
    }
  }

  return { created, gitInitialized };
}

export function bindProject(
  scopeId: string | undefined,
  pathOrName: string,
  initScaffold = false,
): { project: ProjectEntry; scaffold?: ScaffoldResult } {
  const resolved = resolveProjectInputPath(pathOrName);
  fs.mkdirSync(resolved, { recursive: true });
  const scaffold = initScaffold ? scaffoldProjectKit(resolved) : undefined;
  const sid = sanitizeScopeId(scopeId);
  const project: ProjectEntry = {
    ...registerProject(resolved),
    boundScopeId: sid,
  };
  writeFileAtomic(getScopeProjectPath(sid), JSON.stringify(project, null, 2));
  writeFileAtomic(getGlobalActiveProjectPath(), JSON.stringify(project, null, 2));
  return { project, scaffold };
}

export function loadBoundProject(scopeId?: string): ProjectEntry | undefined {
  const sid = sanitizeScopeId(scopeId);
  const scopePath = getScopeProjectPath(sid);
  const globalPath = getGlobalActiveProjectPath();

  const normalize = (parsed: ProjectEntry): ProjectEntry => ({
    name: parsed.name || path.basename(parsed.rootPath),
    rootPath: path.resolve(parsed.rootPath),
    addedAtMs: parsed.addedAtMs ?? Date.now(),
    lastUsedAtMs: parsed.lastUsedAtMs ?? Date.now(),
    sandboxed: parsed.sandboxed !== false,
    ...(parsed.boundScopeId ? { boundScopeId: parsed.boundScopeId } : {}),
  });

  // 1. Check exact per-chat scoped binding first
  try {
    if (fs.existsSync(scopePath)) {
      const parsed = JSON.parse(fs.readFileSync(scopePath, "utf8")) as ProjectEntry;
      if (parsed?.rootPath && fs.existsSync(parsed.rootPath)) {
        return normalize(parsed);
      }
    }
  } catch {
    // Ignore corrupt file
  }

  // 2. Global active-project.json is only eligible if:
  //    - scope is "default", OR
  //    - it is explicitly bound to this exact scopeId, OR
  //    - it is a fresh (<= 120s) one-shot "pending" handoff from Colo "+ Add Project" before turn 1
  if (scopePath === globalPath) return undefined;
  try {
    if (!fs.existsSync(globalPath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(globalPath, "utf8")) as ProjectEntry;
    if (!parsed?.rootPath || !fs.existsSync(parsed.rootPath)) return undefined;

    if (parsed.boundScopeId === sid) {
      return normalize(parsed);
    }

    const isFreshPending =
      parsed.boundScopeId === "pending" &&
      Date.now() - (parsed.lastUsedAtMs ?? 0) <= 120_000;
    if (isFreshPending) {
      const claimed: ProjectEntry = { ...normalize(parsed), boundScopeId: sid };
      writeFileAtomic(scopePath, JSON.stringify(claimed, null, 2));
      writeFileAtomic(globalPath, JSON.stringify(claimed, null, 2));
      return claimed;
    }
  } catch {
    // Ignore corrupt file
  }
  return undefined;
}

export function clearBoundProject(scopeId?: string): boolean {
  let cleared = false;
  const scopePath = getScopeProjectPath(scopeId);
  const globalPath = getGlobalActiveProjectPath();
  for (const file of [scopePath, ...(scopePath === globalPath ? [] : [globalPath])]) {
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        cleared = true;
      }
    } catch {
      // Ignore
    }
  }
  return cleared;
}

function getProjectSkillsDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".silicon", "skills");
}

function parseSkillSummary(fullPath: string, slug: string): ProjectSkillSummary {
  const raw = readBounded(fullPath, 2_048);
  const nameMatch = raw.match(/^name:\s*(.+)$/m);
  const descMatch = raw.match(/^description:\s*(.+)$/m);
  return {
    slug,
    name: nameMatch ? nameMatch[1].trim() : slug,
    description: descMatch ? descMatch[1].trim() : "",
    filePath: fullPath,
  };
}

export function listProjectSkills(projectRoot?: string): ProjectSkillSummary[] {
  if (!projectRoot?.trim()) return [];
  const resolvedRoot = path.resolve(projectRoot);
  const out: ProjectSkillSummary[] = [];
  const seenSlugs = new Set<string>();

  // 1. Native Silicon Harness skills: .silicon/skills/<slug>.md
  const siliconDir = getProjectSkillsDir(resolvedRoot);
  try {
    if (fs.existsSync(siliconDir)) {
      for (const f of fs.readdirSync(siliconDir).sort()) {
        if (!f.endsWith(".md") || f.includes(".bak.")) continue;
        const slug = f.replace(/\.md$/, "");
        if (seenSlugs.has(slug)) continue;
        seenSlugs.add(slug);
        out.push(parseSkillSummary(path.join(siliconDir, f), slug));
      }
    }
  } catch {
    // Ignore unreadable dir
  }

  // 2. Universal Agent Skills (Bionic / Claude Code / Codex): .agents/skills/<slug>/SKILL.md or <slug>.md
  const agentsDir = path.join(resolvedRoot, ".agents", "skills");
  try {
    if (fs.existsSync(agentsDir)) {
      for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory()) {
          const skillMd = path.join(agentsDir, entry.name, "SKILL.md");
          if (!fs.existsSync(skillMd)) continue;
          const slug = entry.name;
          if (seenSlugs.has(slug)) continue;
          seenSlugs.add(slug);
          out.push(parseSkillSummary(skillMd, slug));
        } else if (entry.isFile() && entry.name.endsWith(".md") && !entry.name.includes(".bak.")) {
          const slug = entry.name.replace(/\.md$/, "");
          if (seenSlugs.has(slug)) continue;
          seenSlugs.add(slug);
          out.push(parseSkillSummary(path.join(agentsDir, entry.name), slug));
        }
      }
    }
  } catch {
    // Ignore unreadable dir
  }

  return out;
}

export function readProjectSkill(
  name: string,
  projectRoot?: string,
): { ok: true; slug: string; body: string; scope: "project" } | { ok: false; error: string } {
  if (!projectRoot?.trim()) {
    return { ok: false, error: "No project root bound." };
  }
  const slug = slugifyName(name);
  const resolvedRoot = path.resolve(projectRoot);
  const candidates = [
    path.join(getProjectSkillsDir(resolvedRoot), `${slug}.md`),
    path.join(resolvedRoot, ".agents", "skills", slug, "SKILL.md"),
    path.join(resolvedRoot, ".agents", "skills", `${slug}.md`),
  ];
  for (const target of candidates) {
    const check = assertPathInSandbox(target, resolvedRoot);
    if (check.ok && fs.existsSync(check.resolved)) {
      return {
        ok: true,
        slug,
        body: readBounded(check.resolved, MAX_SKILL_BYTES),
        scope: "project",
      };
    }
  }
  return { ok: false, error: `Project skill '${name}' not found.` };
}

export function findProjectAgentsFile(projectRoot?: string): string | undefined {
  if (!projectRoot?.trim()) return undefined;
  const resolved = path.resolve(projectRoot);
  for (const rel of ["AGENTS.md", path.join(".silicon", "AGENTS.md"), "CLAUDE.md"]) {
    const candidate = path.join(resolved, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function injectProjectContext(
  messages: WireMessage[],
  projectRoot?: string,
): { messages: WireMessage[]; hasAgentsMd: boolean; skillCount: number } {
  if (!projectRoot?.trim() || !fs.existsSync(projectRoot)) {
    return { messages, hasAgentsMd: false, skillCount: 0 };
  }
  const resolved = path.resolve(projectRoot);
  const agentsFile = findProjectAgentsFile(resolved);
  const skills = listProjectSkills(resolved);
  if (!agentsFile && skills.length === 0) {
    return { messages, hasAgentsMd: false, skillCount: 0 };
  }

  const sections: string[] = [
    `${PINNED_PROJECT_HEADER}\nProject Root: ${resolved} (edits confined to this directory)`,
  ];
  if (agentsFile) {
    const body = readBounded(agentsFile, MAX_AGENTS_BYTES).trim();
    if (body) {
      sections.push(`## ${path.relative(resolved, agentsFile)}\n${body}`);
    }
  }
  if (skills.length > 0) {
    sections.push(
      `## Project Skills (call sh_skill(action="read", name="<slug>") to load)\n` +
        skills.map((s) => `- ${s.slug}: ${s.description || s.name}`).join("\n"),
    );
  }
  const block = sections.join("\n\n");

  const out = messages.map((m) => ({ ...m }));
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    if (!out[sysIdx].content.includes(PINNED_PROJECT_HEADER)) {
      out[sysIdx].content = `${out[sysIdx].content.trimEnd()}\n\n${block}`;
    }
  } else {
    out.unshift({ role: "system", content: block });
  }
  return { messages: out, hasAgentsMd: Boolean(agentsFile), skillCount: skills.length };
}

function resolveRealPathBestEffort(target: string): string {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk up to nearest existing parent so symlinks on ancestor dirs still cannot escape
    let cur = abs;
    const suffix: string[] = [];
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...suffix);
      } catch {
        // Keep walking up
      }
    }
  }
}

export function assertPathInSandbox(
  rawPath: string,
  sandboxRoot: string,
  baseCwd?: string,
): { ok: true; resolved: string } | { ok: false; error: string } {
  const expanded =
    rawPath === "~"
      ? os.homedir()
      : rawPath.startsWith("~/")
        ? path.join(os.homedir(), rawPath.slice(2))
        : rawPath;
  const candidate = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseCwd?.trim() || sandboxRoot, expanded);

  const realRoot = resolveRealPathBestEffort(sandboxRoot);
  const realTarget = resolveRealPathBestEffort(candidate);

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    return {
      ok: false,
      error: `SANDBOX BLOCK: '${rawPath}' resolves outside bound project (${realRoot}).`,
    };
  }
  return { ok: true, resolved: realTarget };
}

export function undoProjectEdits(projectRoot: string): { ok: boolean; message: string } {
  const resolved = path.resolve(projectRoot);
  if (!fs.existsSync(path.join(resolved, ".git"))) {
    return {
      ok: false,
      message: `No git repository in ${resolved}. Run \`/project init\` to enable checkpoints.`,
    };
  }
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: resolved,
      encoding: "utf8",
      timeout: 5_000,
    }).trim();
    if (!status) {
      return { ok: true, message: `Working tree in ${path.basename(resolved)} is already clean.` };
    }
    const lines = status.split(/\r?\n/);
    const trackedCount = lines.filter((l) => !l.startsWith("??")).length;
    if (trackedCount > 0) {
      execFileSync("git", ["checkout", "--", "."], {
        cwd: resolved,
        stdio: "ignore",
        timeout: 5_000,
      });
    }
    const untrackedCount = lines.length - trackedCount;
    return {
      ok: true,
      message:
        `Restored ${trackedCount} tracked file(s) in ${path.basename(resolved)}.` +
        (untrackedCount > 0
          ? ` (${untrackedCount} untracked file(s) kept safely on disk.)`
          : ""),
    };
  } catch (err) {
    return {
      ok: false,
      message: `Undo failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
