use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use strsim::normalized_levenshtein;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditDialect {
    /// Claude Code / Mistral Vibe: strict unique substring replacement.
    ExactUnique,
    /// OpenCode / Hermes: 9-stage fuzzy cascade handling whitespace & indent drift.
    FuzzyCascade,
    /// Codex / Aider style: `*** Begin Patch` / unified diff hunk application.
    UnifiedPatchDsl,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditResult {
    pub updated_content: String,
    pub matched_stage: String,
}

/// Dialect A: Exact unique substring match (Claude Code / Mistral Vibe).
pub fn apply_exact_unique(content: &str, old: &str, new: &str) -> Result<EditResult> {
    if old.is_empty() {
        bail!("old_string must not be empty");
    }
    let count = content.matches(old).count();
    if count == 0 {
        bail!("exact match not found");
    }
    if count > 1 {
        bail!("exact match ambiguous ({count} occurrences)");
    }
    Ok(EditResult {
        updated_content: content.replacen(old, new, 1),
        matched_stage: "exact".to_string(),
    })
}

/// Dialect B: 9-stage fuzzy cascade inspired by OpenCode / Hermes (Recommendation 5).
pub fn apply_fuzzy_cascade(content: &str, old: &str, new: &str) -> Result<EditResult> {
    // Stage 1: Exact unique match
    if let Ok(r) = apply_exact_unique(content, old, new) {
        return Ok(r);
    }

    // Stage 2: CRLF / LF normalization
    let norm_content = content.replace("\r\n", "\n");
    let norm_old = old.replace("\r\n", "\n");
    let norm_new = new.replace("\r\n", "\n");
    if let Ok(r) = apply_exact_unique(&norm_content, &norm_old, &norm_new) {
        return Ok(EditResult {
            updated_content: r.updated_content,
            matched_stage: "crlf_normalized".to_string(),
        });
    }

    let c_lines: Vec<&str> = norm_content.lines().collect();
    let o_lines: Vec<&str> = norm_old.lines().collect();
    if o_lines.is_empty() || o_lines.len() > c_lines.len() {
        bail!("fuzzy cascade failed: search block empty or larger than file");
    }

    // Stage 3: Line-end trimmed exact block match
    if let Some(idx) = find_unique_window(&c_lines, &o_lines, |a, b| a.trim_end() == b.trim_end()) {
        return Ok(EditResult {
            updated_content: replace_line_window(&c_lines, idx, o_lines.len(), &norm_new, false),
            matched_stage: "line_rstrip".to_string(),
        });
    }

    // Stage 4: Fully trimmed line match (preserving original base indentation on replacement!)
    if let Some(idx) = find_unique_window(&c_lines, &o_lines, |a, b| a.trim() == b.trim()) {
        return Ok(EditResult {
            updated_content: replace_line_window(&c_lines, idx, o_lines.len(), &norm_new, true),
            matched_stage: "line_trimmed_reindent".to_string(),
        });
    }

    // Stage 5: Collapsed internal whitespace match
    if let Some(idx) = find_unique_window(&c_lines, &o_lines, |a, b| {
        collapse_ws(a) == collapse_ws(b)
    }) {
        return Ok(EditResult {
            updated_content: replace_line_window(&c_lines, idx, o_lines.len(), &norm_new, true),
            matched_stage: "whitespace_collapsed".to_string(),
        });
    }

    // Stage 6: Block-anchor match (first + last line trimmed match, middle Levenshtein >= 0.55)
    if o_lines.len() >= 3 {
        let mut candidates = Vec::new();
        for start in 0..=(c_lines.len() - o_lines.len()) {
            let win = &c_lines[start..start + o_lines.len()];
            if win[0].trim() == o_lines[0].trim()
                && win[o_lines.len() - 1].trim() == o_lines[o_lines.len() - 1].trim()
            {
                let mid_a = win[1..o_lines.len() - 1].join("\n");
                let mid_b = o_lines[1..o_lines.len() - 1].join("\n");
                let sim = normalized_levenshtein(&mid_a, &mid_b);
                if sim >= 0.55 {
                    candidates.push((start, sim));
                }
            }
        }
        if candidates.len() == 1 {
            return Ok(EditResult {
                updated_content: replace_line_window(
                    &c_lines,
                    candidates[0].0,
                    o_lines.len(),
                    &norm_new,
                    true,
                ),
                matched_stage: format!("block_anchor({:.2})", candidates[0].1),
            });
        }
    }

    // Stage 7: Context-aware Levenshtein >= 0.78 unique best window
    let old_joined = o_lines.iter().map(|l| l.trim()).collect::<Vec<_>>().join("\n");
    let mut best: Option<(usize, f64)> = None;
    let mut second_best = 0.0f64;
    for start in 0..=(c_lines.len() - o_lines.len()) {
        let win_joined = c_lines[start..start + o_lines.len()]
            .iter()
            .map(|l| l.trim())
            .collect::<Vec<_>>()
            .join("\n");
        let sim = normalized_levenshtein(&win_joined, &old_joined);
        if best.is_none_or(|(_, b)| sim > b) {
            if let Some((_, prev)) = best {
                second_best = prev;
            }
            best = Some((start, sim));
        } else if sim > second_best {
            second_best = sim;
        }
    }
    if let Some((idx, sim)) = best
        && sim >= 0.78
        && (sim - second_best) >= 0.05
    {
        return Ok(EditResult {
            updated_content: replace_line_window(&c_lines, idx, o_lines.len(), &norm_new, true),
            matched_stage: format!("fuzzy_levenshtein({sim:.2})"),
        });
    }

    bail!("fuzzy cascade found no unambiguous match")
}

/// Dialect C: Codex / Aider-style unified patch hunk applier (`-`/`+`/` ` lines).
pub fn apply_unified_patch_dsl(content: &str, patch: &str) -> Result<EditResult> {
    let mut current = content.replace("\r\n", "\n");
    let mut hunks: Vec<(Vec<String>, Vec<String>)> = Vec::new();
    let mut cur_old = Vec::new();
    let mut cur_new = Vec::new();
    let mut in_hunk = false;

    for raw_line in patch.replace("\r\n", "\n").lines() {
        if raw_line.starts_with("*** Begin Patch")
            || raw_line.starts_with("*** End Patch")
            || raw_line.starts_with("*** Update File:")
            || raw_line.starts_with("--- ")
            || raw_line.starts_with("+++ ")
        {
            continue;
        }
        if raw_line.starts_with("@@") {
            if in_hunk && (!cur_old.is_empty() || !cur_new.is_empty()) {
                hunks.push((std::mem::take(&mut cur_old), std::mem::take(&mut cur_new)));
            }
            in_hunk = true;
            continue;
        }
        if let Some(rest) = raw_line.strip_prefix('-') {
            in_hunk = true;
            cur_old.push(rest.to_string());
        } else if let Some(rest) = raw_line.strip_prefix('+') {
            in_hunk = true;
            cur_new.push(rest.to_string());
        } else if let Some(rest) = raw_line.strip_prefix(' ') {
            in_hunk = true;
            cur_old.push(rest.to_string());
            cur_new.push(rest.to_string());
        }
    }
    if !cur_old.is_empty() || !cur_new.is_empty() {
        hunks.push((cur_old, cur_new));
    }
    if hunks.is_empty() {
        bail!("no patch hunks found");
    }

    for (idx, (old_lines, new_lines)) in hunks.iter().enumerate() {
        let old_block = old_lines.join("\n");
        let new_block = new_lines.join("\n");
        let applied = apply_fuzzy_cascade(&current, &old_block, &new_block)
            .map_err(|e| anyhow::anyhow!("hunk #{} failed: {e}", idx + 1))?;
        current = applied.updated_content;
    }

    Ok(EditResult {
        updated_content: current,
        matched_stage: format!("patch_dsl({}_hunks)", hunks.len()),
    })
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_unique_window<F>(c_lines: &[&str], o_lines: &[&str], eq: F) -> Option<usize>
where
    F: Fn(&str, &str) -> bool,
{
    let mut found = None;
    for start in 0..=(c_lines.len() - o_lines.len()) {
        if c_lines[start..start + o_lines.len()]
            .iter()
            .zip(o_lines.iter())
            .all(|(a, b)| eq(a, b))
        {
            if found.is_some() {
                return None; // ambiguous
            }
            found = Some(start);
        }
    }
    found
}

fn leading_ws(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    &s[..i]
}

fn replace_line_window(
    c_lines: &[&str],
    start: usize,
    len: usize,
    new_block: &str,
    reindent: bool,
) -> String {
    let target_indent = c_lines
        .get(start)
        .map(|l| leading_ws(l))
        .unwrap_or("");
    let new_lines: Vec<&str> = new_block.lines().collect();
    let new_base_indent = new_lines
        .iter()
        .find(|l| !l.trim().is_empty())
        .map(|l| leading_ws(l))
        .unwrap_or("");

    let mut out: Vec<String> = Vec::with_capacity(c_lines.len());
    out.extend(c_lines[..start].iter().map(|s| (*s).to_string()));
    for nl in new_lines {
        if reindent && !nl.trim().is_empty() {
            let stripped = nl.strip_prefix(new_base_indent).unwrap_or(nl);
            out.push(format!("{target_indent}{stripped}"));
        } else {
            out.push(nl.to_string());
        }
    }
    out.extend(c_lines[start + len..].iter().map(|s| (*s).to_string()));
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_cascade_repairs_indentation_drift() {
        let src = "fn main() {\n    let x = 1;\n    let y = x + 2;\n    println!(\"{y}\");\n}";
        // Model forgot 4-space indentation:
        let old = "let x = 1;\nlet y = x + 2;";
        let new = "let x = 10;\nlet y = x * 2;";
        assert!(apply_exact_unique(src, old, new).is_err());
        let res = apply_fuzzy_cascade(src, old, new).unwrap();
        assert!(res.updated_content.contains("    let x = 10;\n    let y = x * 2;"));
    }

    #[test]
    fn patch_dsl_applies_multi_hunk_diff() {
        let src = "a = 1\nb = 2\nc = 3\nd = 4\n";
        let patch = "\
*** Begin Patch
*** Update File: demo.py
@@
 a = 1
-b = 2
+b = 20
 c = 3
-d = 4
+d = 40
*** End Patch";
        let res = apply_unified_patch_dsl(src, patch).unwrap();
        assert!(res.updated_content.contains("b = 20"));
        assert!(res.updated_content.contains("d = 40"));
    }
}
