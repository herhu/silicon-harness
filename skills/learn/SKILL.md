---
name: learn
display-name: Learn (Shared Memory)
description: Save durable rules, decisions, or dead-ends to shared SQLite memory synced between Bionic and LM Studio Desktop.
disable-model-invocation: true
---

# Persistent Memory Capture (`@learn`)

Persist durable rules and takeaways into `~/.silicon-harness/memory.sqlite` via the `silicon-harness` MCP tools:

- **When given an explicit rule or fact** (e.g. `@learn always run cargo clippy -D warnings before committing`):
  1. Classify `kind` as `"decision"` (rules/preferences/architecture choices), `"dead_end"` (failed approaches to avoid), or `"fact"` (verified environment/codebase facts).
  2. Call `sh_memory_record(kind=..., content="<concise durable takeaway>", workspace_root="<project path if applicable>", file_path="<optional related file for automatic mtime invalidation>")`.
  3. Confirm concisely in 1 line what was saved (available in both **Bionic** and **LM Studio Desktop**).

- **When invoked bare (`@learn` with no rule):**
  1. Extract up to **3 highest-signal, durable lessons** from this conversation (skip trivial chatter).
  2. Show them numbered (`1`, `2`, `3`) with their `kind` (`decision` / `fact` / `dead_end`) and ask which ones to save via `sh_memory_record`.
