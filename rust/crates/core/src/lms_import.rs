use crate::contracts::estimate_messages_tokens;
use crate::kv::strip_thinking_blocks;
use crate::session::SessionTree;
use crate::types::{Message, Role, ToolCall};
use anyhow::{Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LmsImportResult {
    pub title: String,
    pub original_token_count: Option<usize>,
    pub model_hint: Option<String>,
    pub thinking_steps_stripped: usize,
    pub tool_calls_extracted: usize,
    pub tool_results_extracted: usize,
    pub messages: Vec<Message>,
    pub imported_estimated_tokens: usize,
}

/// Parses an LM Studio `.conversation.json` file (supporting both `singleStep` and `multiStep`
/// assistant turns, stripping `style.type == "thinking"` steps while keeping tool calls & results).
pub fn parse_lms_conversation_str(raw: &str) -> Result<LmsImportResult> {
    let root: Value = serde_json::from_str(raw).context("invalid LM Studio conversation JSON")?;
    let title = root
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Imported LM Studio Chat")
        .to_string();
    let original_token_count = root
        .get("tokenCount")
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    let model_hint = root
        .get("lastUsedModel")
        .and_then(|m| {
            m.as_str()
                .map(ToString::to_string)
                .or_else(|| m.get("identifier").and_then(Value::as_str).map(ToString::to_string))
                .or_else(|| m.get("path").and_then(Value::as_str).map(ToString::to_string))
        });

    let mut messages = Vec::new();
    let mut thinking_steps_stripped = 0usize;
    let mut tool_calls_extracted = 0usize;
    let mut tool_results_extracted = 0usize;

    let raw_msgs = root
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    for entry in raw_msgs {
        let versions = match entry.get("versions").and_then(Value::as_array) {
            Some(v) if !v.is_empty() => v,
            _ => continue,
        };
        let sel = entry
            .get("currentlySelected")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let ver = versions.get(sel).unwrap_or(&versions[0]);
        let role_str = ver.get("role").and_then(Value::as_str).unwrap_or("user");
        let vtype = ver.get("type").and_then(Value::as_str).unwrap_or("singleStep");

        if vtype == "singleStep" {
            let text = extract_content_text(ver.get("content"));
            let (clean, _) = strip_thinking_blocks(&text);
            if !clean.is_empty() {
                match role_str {
                    "assistant" => messages.push(Message::assistant(clean)),
                    "system" => {}
                    _ => messages.push(Message::user(clean)),
                }
            }
            continue;
        }

        // multiStep assistant turn: walk steps in chronological order
        if let Some(steps) = ver.get("steps").and_then(Value::as_array) {
            for step in steps {
                let stype = step.get("type").and_then(Value::as_str).unwrap_or("");
                if stype != "contentBlock" {
                    continue;
                }
                let style_type = step
                    .get("style")
                    .and_then(|s| s.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if style_type == "thinking" {
                    thinking_steps_stripped += 1;
                    continue;
                }

                let Some(items) = step.get("content").and_then(Value::as_array) else {
                    continue;
                };

                let mut step_text = Vec::new();
                let mut step_tool_calls = Vec::new();
                let mut step_tool_results: Vec<(String, String, String)> = Vec::new();

                for item in items {
                    let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                    match itype {
                        "text" => {
                            if let Some(t) = item.get("text").and_then(Value::as_str) {
                                let (clean, _) = strip_thinking_blocks(t);
                                if !clean.is_empty() {
                                    step_text.push(clean);
                                }
                            }
                        }
                        "toolCallRequest" => {
                            let req = item.get("toolCallRequest").unwrap_or(item);
                            let id = req
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("lms_call")
                                .to_string();
                            let name = req
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let args_val = req
                                .get("arguments")
                                .cloned()
                                .unwrap_or_else(|| json!({}));
                            let args_str = if let Some(s) = args_val.as_str() {
                                s.to_string()
                            } else {
                                serde_json::to_string(&args_val).unwrap_or_else(|_| "{}".into())
                            };
                            step_tool_calls.push(ToolCall {
                                id,
                                name,
                                arguments: args_str,
                            });
                            tool_calls_extracted += 1;
                        }
                        "toolCallResult" => {
                            let call_id = item
                                .get("toolCallId")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("lms_call")
                                .to_string();
                            let name = item
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("mcp_tool")
                                .to_string();
                            let content_str = item
                                .get("content")
                                .map(|c| {
                                    if let Some(s) = c.as_str() {
                                        s.to_string()
                                    } else {
                                        serde_json::to_string(c).unwrap_or_default()
                                    }
                                })
                                .unwrap_or_default();
                            step_tool_results.push((call_id, name, content_str));
                            tool_results_extracted += 1;
                        }
                        _ => {}
                    }
                }

                if !step_tool_calls.is_empty() {
                    messages.push(Message::assistant_with_tools(
                        step_text.join("\n"),
                        step_tool_calls,
                    ));
                } else if !step_text.is_empty() {
                    messages.push(Message::assistant(step_text.join("\n")));
                }

                for (cid, name, body) in step_tool_results {
                    messages.push(Message::tool(cid, name, body));
                }
            }
        }
    }

    let imported_estimated_tokens = estimate_messages_tokens(&messages);
    Ok(LmsImportResult {
        title,
        original_token_count,
        model_hint,
        thinking_steps_stripped,
        tool_calls_extracted,
        tool_results_extracted,
        messages,
        imported_estimated_tokens,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteMessage {
    pub index: usize,
    pub role: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<RemoteToolCall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteConversationView {
    pub title: String,
    pub model_hint: Option<String>,
    pub original_token_count: Option<usize>,
    pub messages: Vec<RemoteMessage>,
}

/// Lossless read-only parser for the 1:1 Remote Control phone UI.
/// Preserves collapsible `style.type == "thinking"` text, clean assistant text,
/// `toolCallRequest` entries, and bounded `toolCallResult` previews.
pub fn parse_lms_conversation_for_remote(raw: &str) -> Result<RemoteConversationView> {
    let root: Value = serde_json::from_str(raw).context("invalid LM Studio conversation JSON")?;
    let title = root
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("LM Studio Chat")
        .to_string();
    let original_token_count = root
        .get("tokenCount")
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    let model_hint = root.get("lastUsedModel").and_then(|m| {
        m.as_str()
            .map(ToString::to_string)
            .or_else(|| m.get("identifier").and_then(Value::as_str).map(ToString::to_string))
            .or_else(|| m.get("path").and_then(Value::as_str).map(ToString::to_string))
    });

    let mut messages: Vec<RemoteMessage> = Vec::new();
    let raw_msgs = root
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    for entry in raw_msgs {
        let versions = match entry.get("versions").and_then(Value::as_array) {
            Some(v) if !v.is_empty() => v,
            _ => continue,
        };
        let sel = entry
            .get("currentlySelected")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let ver = versions.get(sel).unwrap_or(&versions[0]);
        let role_str = ver.get("role").and_then(Value::as_str).unwrap_or("user");
        let vtype = ver.get("type").and_then(Value::as_str).unwrap_or("singleStep");

        if vtype == "singleStep" {
            if role_str == "system" {
                continue;
            }
            let text = extract_content_text(ver.get("content"));
            let (clean, extracted_think) = strip_thinking_blocks(&text);
            let thinking = if extracted_think.is_empty() {
                None
            } else {
                Some(extracted_think)
            };
            if !clean.is_empty() || thinking.is_some() {
                messages.push(RemoteMessage {
                    index: messages.len(),
                    role: if role_str == "assistant" {
                        "assistant".into()
                    } else {
                        "user".into()
                    },
                    text: clean,
                    thinking,
                    tool_calls: Vec::new(),
                    tool_name: None,
                });
            }
            continue;
        }

        let Some(steps) = ver.get("steps").and_then(Value::as_array) else {
            continue;
        };

        let mut think_parts: Vec<String> = Vec::new();
        let mut text_parts: Vec<String> = Vec::new();
        let mut tool_calls: Vec<RemoteToolCall> = Vec::new();
        let mut tool_results: Vec<(String, String)> = Vec::new();

        for step in steps {
            if step.get("type").and_then(Value::as_str).unwrap_or("") != "contentBlock" {
                continue;
            }
            let style_type = step
                .get("style")
                .and_then(|s| s.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if style_type == "customLabel"
                && step
                    .get("style")
                    .and_then(|s| s.get("label"))
                    .and_then(Value::as_str)
                    == Some("silicon-hud")
            {
                continue;
            }
            let Some(items) = step.get("content").and_then(Value::as_array) else {
                continue;
            };
            if style_type == "thinking" {
                for item in items {
                    if let Some(t) = item.get("text").and_then(Value::as_str)
                        && !t.trim().is_empty()
                    {
                        think_parts.push(t.trim().to_string());
                    }
                }
                continue;
            }

            for item in items {
                let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                match itype {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            let (clean, embedded_think) = strip_thinking_blocks(t);
                            if !embedded_think.is_empty() {
                                think_parts.push(embedded_think);
                            }
                            if !clean.is_empty() {
                                text_parts.push(clean);
                            }
                        }
                    }
                    "toolCallRequest" => {
                        let req = item.get("toolCallRequest").unwrap_or(item);
                        let id = req
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("lms_call")
                            .to_string();
                        let name = req
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let args_val = req.get("arguments").cloned().unwrap_or_else(|| json!({}));
                        let arguments = if let Some(s) = args_val.as_str() {
                            s.to_string()
                        } else {
                            serde_json::to_string(&args_val).unwrap_or_else(|_| "{}".into())
                        };
                        tool_calls.push(RemoteToolCall {
                            id,
                            name,
                            arguments,
                        });
                    }
                    "toolCallResult" => {
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let content_str = item
                            .get("content")
                            .map(|c| {
                                if let Some(s) = c.as_str() {
                                    s.to_string()
                                } else {
                                    serde_json::to_string(c).unwrap_or_default()
                                }
                            })
                            .unwrap_or_default();
                        let bounded = if content_str.len() > 2_000 {
                            format!("{}…", &content_str[..2_000])
                        } else {
                            content_str
                        };
                        tool_results.push((name, bounded));
                    }
                    _ => {}
                }
            }
        }

        if !text_parts.is_empty() || !think_parts.is_empty() || !tool_calls.is_empty() {
            let thinking = if think_parts.is_empty() {
                None
            } else {
                Some(think_parts.join("\n\n"))
            };
            messages.push(RemoteMessage {
                index: messages.len(),
                role: "assistant".into(),
                text: text_parts.join("\n\n"),
                thinking,
                tool_calls,
                tool_name: None,
            });
        }
        for (name, body) in tool_results {
            messages.push(RemoteMessage {
                index: messages.len(),
                role: "tool".into(),
                text: body,
                thinking: None,
                tool_calls: Vec::new(),
                tool_name: Some(name),
            });
        }
    }

    Ok(RemoteConversationView {
        title,
        model_hint,
        original_token_count,
        messages,
    })
}

/// Reads an LM Studio `.conversation.json` safely with one 40 ms retry on mid-flush EOF.
pub fn load_lms_conversation_for_remote(path: &Path) -> Result<RemoteConversationView> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read LM Studio chat at {}", path.display()))?;
    match parse_lms_conversation_for_remote(&raw) {
        Ok(v) => Ok(v),
        Err(first_err) => {
            std::thread::sleep(std::time::Duration::from_millis(40));
            let retry_raw = std::fs::read_to_string(path).map_err(|_| first_err)?;
            parse_lms_conversation_for_remote(&retry_raw)
        }
    }
}

/// Atomically writes a companion LM Studio `.conversation.json` file (`.tmp-<pid>` + `rename`)
/// preserving model/plugin metadata from `source_path` without ever overwriting LM Studio's
/// open live file in place.
pub fn write_lms_companion_conversation(
    source_path: Option<&Path>,
    title: &str,
    messages: &[Message],
    out_path: &Path,
) -> Result<()> {
    let now_ms = Utc::now().timestamp_millis();
    let mut inherited_model: Option<Value> = None;
    let mut inherited_plugins: Value = json!(["hernanhumana/silicon-harness"]);
    let mut inherited_plugin_configs: Value = json!({});
    let mut inherited_system_prompt: String = String::new();
    let mut inherited_working_dir: Option<Value> = None;

    if let Some(src) = source_path
        && let Ok(raw) = std::fs::read_to_string(src)
        && let Ok(v) = serde_json::from_str::<Value>(&raw)
    {
        if let Some(m) = v.get("lastUsedModel") {
            inherited_model = Some(m.clone());
        }
        if let Some(p) = v.get("plugins") {
            inherited_plugins = p.clone();
        }
        if let Some(pc) = v.get("pluginConfigs") {
            inherited_plugin_configs = pc.clone();
        }
        if let Some(sp) = v.get("systemPrompt").and_then(Value::as_str) {
            inherited_system_prompt = sp.to_string();
        }
        if let Some(wd) = v.get("workingDirectoryName") {
            inherited_working_dir = Some(wd.clone());
        }
    }

    let mut lms_msgs = Vec::new();
    for m in messages {
        if m.role == Role::System {
            continue;
        }
        let role = match m.role {
            Role::User => "user",
            _ => "assistant",
        };
        if m.role == Role::Assistant && !m.tool_calls.is_empty() {
            let mut steps = Vec::new();
            if !m.content.trim().is_empty() {
                steps.push(json!({
                    "type": "contentBlock",
                    "content": [{ "type": "text", "text": m.content }]
                }));
            }
            for tc in &m.tool_calls {
                let args_val: Value =
                    serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({}));
                steps.push(json!({
                    "type": "contentBlock",
                    "content": [{
                        "type": "toolCallRequest",
                        "toolCallRequest": {
                            "id": tc.id,
                            "name": tc.name,
                            "arguments": args_val
                        }
                    }]
                }));
            }
            lms_msgs.push(json!({
                "versions": [{
                    "type": "multiStep",
                    "role": "assistant",
                    "steps": steps
                }],
                "currentlySelected": 0
            }));
            continue;
        }

        let text = if m.role == Role::Tool {
            format!(
                "[Tool {} result]\n{}",
                m.name.as_deref().unwrap_or("tool"),
                m.content
            )
        } else {
            m.content.clone()
        };
        if text.trim().is_empty() {
            continue;
        }
        lms_msgs.push(json!({
            "versions": [{
                "type": "singleStep",
                "role": role,
                "content": [{ "type": "text", "text": text }]
            }],
            "currentlySelected": 0
        }));
    }

    let final_title = if title.contains("(Remote)") {
        title.to_string()
    } else {
        format!("{title} (Remote)")
    };

    let mut doc = json!({
        "name": final_title,
        "pinned": false,
        "createdAt": now_ms,
        "preset": "",
        "tokenCount": estimate_messages_tokens(messages),
        "userLastMessagedAt": now_ms,
        "assistantLastMessagedAt": now_ms,
        "systemPrompt": inherited_system_prompt,
        "messages": lms_msgs,
        "usePerChatPredictionConfig": false,
        "perChatPredictionConfig": { "fields": [] },
        "clientInput": "",
        "clientInputDocument": null,
        "clientInputFiles": [],
        "userFilesSizeBytes": 0,
        "notes": [],
        "plugins": inherited_plugins,
        "pluginConfigs": inherited_plugin_configs,
        "disabledPluginTools": [],
        "looseFiles": []
    });
    if let Some(model_obj) = inherited_model {
        doc["lastUsedModel"] = model_obj;
    }
    if let Some(wd) = inherited_working_dir {
        doc["workingDirectoryName"] = wd;
    }

    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_path = out_path.with_file_name(format!(
        ".tmp-{}-{}.json",
        std::process::id(),
        out_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("remote")
    ));
    std::fs::write(&tmp_path, serde_json::to_string_pretty(&doc)?)?;
    std::fs::rename(&tmp_path, out_path)?;
    Ok(())
}

pub fn load_lms_conversation_file(path: &Path) -> Result<LmsImportResult> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read LM Studio chat at {}", path.display()))?;
    parse_lms_conversation_str(&raw)
}

fn extract_content_text(content: Option<&Value>) -> String {
    let Some(c) = content else {
        return String::new();
    };
    if let Some(s) = c.as_str() {
        return s.to_string();
    }
    if let Some(arr) = c.as_array() {
        return arr
            .iter()
            .filter_map(|item| {
                if item.get("type").and_then(Value::as_str) == Some("text") {
                    item.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
    }
    String::new()
}

/// Exports the active SessionTree branch to an Obsidian-friendly Markdown note with YAML frontmatter.
pub fn export_session_markdown(
    session: &SessionTree,
    model_id: &str,
    out_path: &Path,
) -> Result<usize> {
    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let msgs = session.active_messages();
    let now = Utc::now().to_rfc3339();
    let mut md = format!(
        "---\n\
         session_id: \"{}\"\n\
         model: \"{}\"\n\
         exported_at: \"{}\"\n\
         messages: {}\n\
         tags: [silicon-harness, local-llm]\n\
         ---\n\n\
         # Silicon Harness Session `{}`\n\n",
        session.session_id,
        model_id,
        now,
        msgs.len(),
        session.session_id
    );

    for (idx, m) in msgs.iter().enumerate() {
        let heading = match m.role {
            Role::System => "System",
            Role::User => "User",
            Role::Assistant => "Assistant",
            Role::Tool => "Tool Result",
        };
        let extra = m
            .name
            .as_deref()
            .map(|n| format!(" (`{n}`)"))
            .unwrap_or_default();
        md.push_str(&format!("## {}. {heading}{extra}\n\n", idx + 1));
        if !m.content.is_empty() {
            md.push_str(&m.content);
            md.push_str("\n\n");
        }
        for tc in &m.tool_calls {
            md.push_str(&format!(
                "```json\n// tool_call: {}\n{}\n```\n\n",
                tc.name, tc.arguments
            ));
        }
    }

    std::fs::write(out_path, &md)?;
    Ok(md.len())
}

/// Writes a clean, compacted LM Studio `.conversation.json` file so a 100%-stuck chat can be
/// resumed immediately inside LM Studio Desktop with a fresh low-percentage context ring,
/// automatically inheriting the active model + enabled plugins from the most recent chat!
pub fn export_lms_rescued_conversation(
    title: &str,
    messages: &[Message],
    out_path: &Path,
) -> Result<()> {
    let now_ms = Utc::now().timestamp_millis();
    let hm = chrono::Local::now().format("%H:%M");

    // Inherit `lastUsedModel`, `plugins`, `pluginConfigs`, and original title from the
    // most recently modified conversation in the target folder (if available).
    let mut inherited_title: Option<String> = None;
    let mut inherited_model: Option<Value> = None;
    let mut inherited_plugins: Value = json!(["herhu/silicon-compact"]);
    let mut inherited_plugin_configs: Value = json!({});

    if let Some(dir) = out_path.parent()
        && let Ok(entries) = std::fs::read_dir(dir)
    {
        let mut latest: Option<(std::time::SystemTime, std::path::PathBuf)> = None;
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|s| s.to_str()) == Some("json")
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with(".conversation.json"))
                && let Ok(meta) = e.metadata()
                && let Ok(mtime) = meta.modified()
                && latest.as_ref().is_none_or(|(t, _)| mtime > *t)
            {
                latest = Some((mtime, p));
            }
        }
        if let Some((_, src_path)) = latest
            && let Ok(raw) = std::fs::read_to_string(src_path)
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
        {
            if let Some(n) = v.get("name").and_then(Value::as_str)
                && !n.is_empty()
                && !n.contains("(Rescued")
            {
                inherited_title = Some(n.to_string());
            }
            if let Some(m) = v.get("lastUsedModel") {
                inherited_model = Some(m.clone());
            }
            if let Some(p) = v.get("plugins") {
                inherited_plugins = p.clone();
            }
            if let Some(pc) = v.get("pluginConfigs") {
                inherited_plugin_configs = pc.clone();
            }
        }
    }

    let mut lms_msgs = Vec::new();
    for m in messages {
        if m.role == Role::System {
            continue;
        }
        // Strip slash-command bookkeeping messages (/status, /compact, /rescue) from rescued chat
        if m.role == Role::User && m.content.trim().starts_with('/') {
            continue;
        }
        let role = match m.role {
            Role::User => "user",
            _ => "assistant",
        };
        let text = if m.role == Role::Tool {
            format!(
                "[Tool {} result]\n{}",
                m.name.as_deref().unwrap_or("tool"),
                m.content
            )
        } else {
            m.content.clone()
        };
        if text.trim().is_empty() {
            continue;
        }
        lms_msgs.push(json!({
            "versions": [{
                "type": "singleStep",
                "role": role,
                "content": [{ "type": "text", "text": text }]
            }],
            "currentlySelected": 0
        }));
    }

    let base_title = inherited_title.as_deref().unwrap_or(title);
    let final_title = format!("{base_title} (Rescued {hm})");

    let mut doc = json!({
        "name": final_title,
        "pinned": false,
        "createdAt": now_ms,
        "preset": "",
        "tokenCount": estimate_messages_tokens(messages),
        "userLastMessagedAt": now_ms,
        "assistantLastMessagedAt": now_ms,
        "systemPrompt": "",
        "messages": lms_msgs,
        "usePerChatPredictionConfig": false,
        "perChatPredictionConfig": { "fields": [] },
        "clientInput": "",
        "clientInputDocument": null,
        "clientInputFiles": [],
        "userFilesSizeBytes": 0,
        "notes": [],
        "plugins": inherited_plugins,
        "pluginConfigs": inherited_plugin_configs,
        "disabledPluginTools": [],
        "looseFiles": []
    });
    if let Some(model_obj) = inherited_model {
        doc["lastUsedModel"] = model_obj;
    }

    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(out_path, serde_json::to_string_pretty(&doc)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lms_multistep_and_strips_thinking_steps() {
        let sample = json!({
            "name": "APK Analysis",
            "tokenCount": 145920,
            "messages": [
                {
                    "currentlySelected": 0,
                    "versions": [{
                        "type": "singleStep",
                        "role": "user",
                        "content": [{ "type": "text", "text": "Inspect target.apk" }]
                    }]
                },
                {
                    "currentlySelected": 0,
                    "versions": [{
                        "type": "multiStep",
                        "role": "assistant",
                        "steps": [
                            {
                                "type": "contentBlock",
                                "style": { "type": "thinking" },
                                "content": [{ "type": "text", "text": "huge hidden reasoning..." }]
                            },
                            {
                                "type": "contentBlock",
                                "content": [{
                                    "type": "toolCallRequest",
                                    "toolCallRequest": {
                                        "id": "c1",
                                        "name": "open_binary",
                                        "arguments": { "path": "target.apk" }
                                    }
                                }]
                            },
                            {
                                "type": "contentBlock",
                                "content": [{
                                    "type": "toolCallResult",
                                    "toolCallId": "c1",
                                    "name": "open_binary",
                                    "content": "SHA256: abc123"
                                }]
                            },
                            {
                                "type": "contentBlock",
                                "content": [{ "type": "text", "text": "Opened cleanly." }]
                            }
                        ]
                    }]
                }
            ]
        });

        let parsed = parse_lms_conversation_str(&sample.to_string()).unwrap();
        assert_eq!(parsed.title, "APK Analysis");
        assert_eq!(parsed.thinking_steps_stripped, 1);
        assert_eq!(parsed.tool_calls_extracted, 1);
        assert_eq!(parsed.tool_results_extracted, 1);
        assert_eq!(parsed.messages.len(), 4);
        assert!(parsed.messages.iter().all(|m| !m.content.contains("huge hidden reasoning")));
    }

    #[test]
    fn real_stuck_lms_conversation_imports_and_prunes_cleanly_if_present() {
        let path = Path::new("/Users/hernan/.lmstudio/conversations/1797981392685.conversation.json");
        if !path.exists() {
            return;
        }
        let parsed = load_lms_conversation_file(path).unwrap();
        assert!(!parsed.messages.is_empty());
        assert!(parsed.thinking_steps_stripped > 0);
        let pruned = crate::memory::soft_prune_tool_outputs(&parsed.messages, 6_000, 500);
        let after = estimate_messages_tokens(&pruned);
        assert!(
            after < 145_920,
            "expected rescued tokens ({after}) to be far below 145,920"
        );
    }

    #[test]
    fn remote_parser_preserves_thinking_and_companion_write_is_atomic() {
        let sample = json!({
            "name": "Remote Test",
            "tokenCount": 512,
            "lastUsedModel": { "identifier": "qwen4-35b" },
            "plugins": ["hernanhumana/silicon-harness"],
            "messages": [
                {
                    "currentlySelected": 0,
                    "versions": [{
                        "type": "singleStep",
                        "role": "user",
                        "content": [{ "type": "text", "text": "Read Cargo.toml" }]
                    }]
                },
                {
                    "currentlySelected": 0,
                    "versions": [{
                        "type": "multiStep",
                        "role": "assistant",
                        "steps": [
                            {
                                "type": "contentBlock",
                                "style": { "type": "thinking" },
                                "content": [{ "type": "text", "text": "checking workspace version" }]
                            },
                            {
                                "type": "contentBlock",
                                "content": [{
                                    "type": "toolCallRequest",
                                    "toolCallRequest": {
                                        "id": "call_1",
                                        "name": "sh_read",
                                        "arguments": { "path": "Cargo.toml" }
                                    }
                                }]
                            },
                            {
                                "type": "contentBlock",
                                "content": [{
                                    "type": "toolCallResult",
                                    "toolCallId": "call_1",
                                    "name": "sh_read",
                                    "content": "version = \"4.4.0\""
                                }]
                            },
                            {
                                "type": "contentBlock",
                                "content": [{ "type": "text", "text": "It is 4.4.0." }]
                            }
                        ]
                    }]
                }
            ]
        });

        let view = parse_lms_conversation_for_remote(&sample.to_string()).unwrap();
        assert_eq!(view.title, "Remote Test");
        assert_eq!(view.messages.len(), 3);
        assert_eq!(view.messages[1].thinking.as_deref(), Some("checking workspace version"));
        assert_eq!(view.messages[1].text, "It is 4.4.0.");
        assert_eq!(view.messages[1].tool_calls.len(), 1);
        assert_eq!(view.messages[2].role, "tool");

        let tmp = std::env::temp_dir().join(format!("sh-remote-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let src_path = tmp.join("orig.conversation.json");
        let out_path = tmp.join("orig-remote.conversation.json");
        std::fs::write(&src_path, sample.to_string()).unwrap();

        let msgs = vec![
            Message::user("hello"),
            Message::assistant_with_tools(
                "Checking",
                vec![ToolCall {
                    id: "tc1".into(),
                    name: "sh_read".into(),
                    arguments: "{\"path\":\"a.rs\"}".into(),
                }],
            ),
            Message::tool("tc1", "sh_read", "ok"),
            Message::assistant("Done."),
        ];
        write_lms_companion_conversation(Some(&src_path), "Remote Test", &msgs, &out_path).unwrap();
        let written: Value = serde_json::from_str(&std::fs::read_to_string(&out_path).unwrap()).unwrap();
        assert_eq!(written["name"], "Remote Test (Remote)");
        assert_eq!(written["lastUsedModel"]["identifier"], "qwen4-35b");
        assert_eq!(written["messages"].as_array().unwrap().len(), 4);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
