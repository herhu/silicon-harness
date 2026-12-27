---
name: silicon-harness
description: Shared cross-session Hippocampal SQLite memory & 16 KB KV-safe Rust workspace tools for LM Studio Bionic and Silicon Harness.
---

Use the `silicon-harness` MCP tools to keep local open-weight models fast, accurate, and grounded across sessions:

1. **Session Start — Recall shared memory first:**
   Call `sh_memory_recall(query="<current task/repo keywords>", workspace_root="<project path>")` to load prior architecture decisions, constraints, and failed dead-ends saved from earlier Bionic or LM Studio runs (~1.4 ms SQLite FTS5).

2. **Protect your KV cache during repo work:**
   Prefer `sh_grep`, `sh_read` (bounded line ranges), `sh_edit` (9-stage FuzzyCascade), and `sh_exec` (20s auto-backgrounding + 12-pattern safety floor). Outputs are automatically capped at 16 KB (head + tail preserved) so giant logs never blow up local prefill latency.

3. **Persist durable learnings:**
   Whenever you uncover a non-obvious constraint, working fix, or failed dead-end, call:
   `sh_memory_record(kind="fact"|"decision"|"dead_end", content="<concise takeaway>", workspace_root="<project path>", file_path="<optional related file>")`.
   Passing `file_path` enables automatic `mtime` invalidation if that file changes later.
