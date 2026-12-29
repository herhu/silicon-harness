use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Discovered `agentskills.io` skill metadata (progressive disclosure: only name + description
/// enter the static prompt; body is loaded on demand via `skill_read`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillMeta {
    pub name: String,
    pub description: String,
    pub path: PathBuf,
    pub source: String,
}

#[derive(Debug, Clone, Default)]
pub struct SkillRegistry {
    skills: BTreeMap<String, SkillMeta>,
}

impl SkillRegistry {
    /// Auto-discovers `SKILL.md` bundles across project + user conventions
    /// (`.agents/skills`, `~/.agents/skills`, `~/.claude/skills`, `~/.gemini/skills`).
    pub fn discover(cwd: &Path) -> Self {
        let mut roots: Vec<(String, PathBuf)> = Vec::new();
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            roots.push(("claude".into(), h.join(".claude/skills")));
            roots.push(("gemini".into(), h.join(".gemini/skills")));
            roots.push(("agents-user".into(), h.join(".agents/skills")));
        }
        roots.push(("project".into(), cwd.join(".agents/skills")));
        roots.push(("project-claude".into(), cwd.join(".claude/skills")));

        let mut skills = BTreeMap::new();
        for (source, root) in roots {
            if !root.is_dir() {
                continue;
            }
            if let Ok(entries) = std::fs::read_dir(&root) {
                for entry in entries.flatten() {
                    let skill_md = entry.path().join("SKILL.md");
                    if skill_md.is_file()
                        && let Ok(content) = std::fs::read_to_string(&skill_md)
                        && let Some((name, description)) = parse_skill_frontmatter(&content)
                    {
                        skills.insert(
                            name.clone(),
                            SkillMeta {
                                name,
                                description,
                                path: skill_md,
                                source: source.clone(),
                            },
                        );
                    }
                }
            }
        }
        Self { skills }
    }

    pub fn list(&self) -> Vec<&SkillMeta> {
        self.skills.values().collect()
    }

    pub fn len(&self) -> usize {
        self.skills.len()
    }

    pub fn is_empty(&self) -> bool {
        self.skills.is_empty()
    }

    pub fn read_body(&self, name: &str) -> Option<String> {
        let meta = self.skills.get(name)?;
        std::fs::read_to_string(&meta.path).ok()
    }

    /// Compact XML index for the frozen static prompt (Pi / Hermes progressive disclosure).
    pub fn render_xml_index(&self) -> String {
        if self.skills.is_empty() {
            return String::new();
        }
        let mut out = String::from("<available_skills>\n");
        for s in self.skills.values() {
            let short_desc: String = s.description.chars().take(140).collect();
            out.push_str(&format!(
                "  <skill name=\"{}\">{}</skill>\n",
                s.name, short_desc
            ));
        }
        out.push_str("</available_skills>");
        out
    }
}

/// Auto-discovers hierarchical Markdown context files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`)
/// walking root-to-cwd (Recommendation 6 — reads neighbor filenames too).
pub fn discover_repo_context_files(cwd: &Path) -> String {
    let mut ancestors: Vec<&Path> = cwd.ancestors().take(6).collect();
    ancestors.reverse();

    let mut sections = Vec::new();
    for dir in ancestors {
        for filename in ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] {
            let candidate = dir.join(filename);
            if candidate.is_file()
                && let Ok(text) = std::fs::read_to_string(&candidate)
            {
                let capped: String = text.chars().take(4_000).collect();
                sections.push(format!(
                    "<project_context path=\"{}\">\n{}\n</project_context>",
                    candidate.display(),
                    capped.trim()
                ));
                break; // first-found-wins per directory
            }
        }
    }
    sections.join("\n")
}

fn parse_skill_frontmatter(content: &str) -> Option<(String, String)> {
    let trimmed = content.trim_start();
    let rest = trimmed.strip_prefix("---")?;
    let end = rest.find("\n---")?;
    let fm = &rest[..end];
    let mut name = None;
    let mut desc = None;
    for line in fm.lines() {
        let l = line.trim();
        if let Some(v) = l.strip_prefix("name:") {
            name = Some(v.trim().trim_matches('"').trim_matches('\'').to_string());
        } else if let Some(v) = l.strip_prefix("description:") {
            desc = Some(v.trim().trim_matches('"').trim_matches('\'').to_string());
        }
    }
    Some((name?, desc.unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_yaml_skill_frontmatter() {
        let raw = "---\nname: rust-audit\ndescription: \"Audit Rust crates\"\n---\n# Body";
        let (n, d) = parse_skill_frontmatter(raw).unwrap();
        assert_eq!(n, "rust-audit");
        assert_eq!(d, "Audit Rust crates");
    }
}
