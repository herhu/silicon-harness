use crate::types::Message;
use anyhow::{Context, Result, bail};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Pi-inspired append-only JSONL Session Tree node: every entry carries `id` and `parent_id`,
/// enabling `/tree`, `/fork`, and `/rewind` without ever destroying exploration history.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub message: Message,
}

#[derive(Debug, Clone)]
pub struct SessionTree {
    pub session_id: String,
    nodes: BTreeMap<String, SessionNode>,
    order: Vec<String>,
    pub active_leaf: Option<String>,
    storage_path: Option<PathBuf>,
}

impl SessionTree {
    pub fn in_memory() -> Self {
        Self {
            session_id: Uuid::new_v4().to_string()[..8].to_string(),
            nodes: BTreeMap::new(),
            order: Vec::new(),
            active_leaf: None,
            storage_path: None,
        }
    }

    pub fn open_or_create(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let session_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("session")
            .to_string();

        let mut tree = Self {
            session_id,
            nodes: BTreeMap::new(),
            order: Vec::new(),
            active_leaf: None,
            storage_path: Some(path.clone()),
        };

        if path.exists() {
            let file = File::open(&path)?;
            for line in BufReader::new(file).lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(node) = serde_json::from_str::<SessionNode>(&line) {
                    tree.active_leaf = Some(node.id.clone());
                    tree.order.push(node.id.clone());
                    tree.nodes.insert(node.id.clone(), node);
                }
            }
        }
        Ok(tree)
    }

    pub fn append(&mut self, message: Message, label: Option<String>) -> Result<String> {
        let id = Uuid::new_v4().to_string()[..8].to_string();
        let node = SessionNode {
            id: id.clone(),
            parent_id: self.active_leaf.clone(),
            created_at: Utc::now().to_rfc3339(),
            label,
            message,
        };
        if let Some(path) = &self.storage_path {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .with_context(|| format!("failed to append to session {}", path.display()))?;
            writeln!(file, "{}", serde_json::to_string(&node)?)?;
        }
        self.order.push(id.clone());
        self.nodes.insert(id.clone(), node);
        self.active_leaf = Some(id.clone());
        Ok(id)
    }

    /// Reconstructs the linear active branch from root -> `active_leaf`.
    pub fn active_messages(&self) -> Vec<Message> {
        let mut chain = Vec::new();
        let mut cursor = self.active_leaf.as_deref();
        while let Some(id) = cursor {
            if let Some(node) = self.nodes.get(id) {
                chain.push(node.message.clone());
                cursor = node.parent_id.as_deref();
            } else {
                break;
            }
        }
        chain.reverse();
        chain
    }

    /// Moves the active leaf pointer to any historical node ID (branching / `/fork`).
    pub fn checkout(&mut self, node_id_prefix: &str) -> Result<String> {
        let matches: Vec<&String> = self
            .order
            .iter()
            .filter(|id| id.starts_with(node_id_prefix))
            .collect();
        match matches.as_slice() {
            [] => bail!("no session node matches prefix '{node_id_prefix}'"),
            [only] => {
                self.active_leaf = Some((*only).clone());
                Ok((*only).clone())
            }
            many => bail!(
                "ambiguous node prefix '{node_id_prefix}' ({} matches)",
                many.len()
            ),
        }
    }

    /// Walks `steps` ancestors back from the active leaf (`/rewind`).
    pub fn rewind(&mut self, steps: usize) -> Result<Option<String>> {
        let mut cursor = self.active_leaf.clone();
        for _ in 0..steps {
            if let Some(id) = cursor.as_deref() {
                cursor = self.nodes.get(id).and_then(|n| n.parent_id.clone());
            } else {
                break;
            }
        }
        self.active_leaf = cursor.clone();
        Ok(cursor)
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    /// Renders a compact ASCII tree view for `/tree`.
    pub fn render_tree(&self) -> String {
        if self.order.is_empty() {
            return "(empty session tree)".to_string();
        }
        let mut children: BTreeMap<Option<String>, Vec<String>> = BTreeMap::new();
        for id in &self.order {
            if let Some(n) = self.nodes.get(id) {
                children.entry(n.parent_id.clone()).or_default().push(id.clone());
            }
        }

        let mut out = Vec::new();
        self.render_dfs(&None, &children, "", &mut out);
        out.join("\n")
    }

    fn render_dfs(
        &self,
        parent: &Option<String>,
        children: &BTreeMap<Option<String>, Vec<String>>,
        indent: &str,
        out: &mut Vec<String>,
    ) {
        let Some(kids) = children.get(parent) else {
            return;
        };
        for (i, id) in kids.iter().enumerate() {
            let is_last = i + 1 == kids.len();
            let branch = if parent.is_none() {
                ""
            } else if is_last {
                "└─ "
            } else {
                "├─ "
            };
            if let Some(node) = self.nodes.get(id) {
                let role = format!("{:?}", node.message.role).to_lowercase();
                let preview: String = node
                    .message
                    .content
                    .replace('\n', " ")
                    .chars()
                    .take(54)
                    .collect();
                let marker = if self.active_leaf.as_deref() == Some(id.as_str()) {
                    " ◀ ACTIVE"
                } else {
                    ""
                };
                let lbl = node
                    .label
                    .as_deref()
                    .map(|l| format!(" [{l}]"))
                    .unwrap_or_default();
                out.push(format!(
                    "{indent}{branch}{id} ({role}){lbl}: {preview}{marker}"
                ));
                let next_indent = if parent.is_none() {
                    indent.to_string()
                } else if is_last {
                    format!("{indent}   ")
                } else {
                    format!("{indent}│  ")
                };
                self.render_dfs(&Some(id.clone()), children, &next_indent, out);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_tree_supports_fork_and_rewind_non_destructively() {
        let mut tree = SessionTree::in_memory();
        let n1 = tree.append(Message::user("start"), None).unwrap();
        let _n2 = tree.append(Message::assistant("path A"), None).unwrap();
        tree.checkout(&n1).unwrap();
        let _n3 = tree.append(Message::assistant("path B"), Some("alt".into())).unwrap();

        assert_eq!(tree.node_count(), 3);
        let active = tree.active_messages();
        assert_eq!(active.len(), 2);
        assert_eq!(active[1].content, "path B");

        tree.rewind(1).unwrap();
        assert_eq!(tree.active_leaf.as_deref(), Some(n1.as_str()));
        assert!(tree.render_tree().contains("ACTIVE"));
    }
}
