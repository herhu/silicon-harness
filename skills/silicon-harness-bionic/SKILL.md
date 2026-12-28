---
name: silicon-harness
description: Shared cross-session Hippocampal SQLite memory (sh_memory_recall / sh_memory_record / sh_memory_list) shared between LM Studio Bionic and LM Studio Desktop.
---

Use the `silicon-harness` MCP memory tools to keep decisions, constraints, and dead-ends synced between **LM Studio Bionic** and **LM Studio Desktop** (~0.8 ms SQLite WAL + FTS5):

1. **Session Start — Recall shared memory first:**
   Call `sh_memory_recall(query="<current task/repo keywords>", workspace_root="<project path>")` to load prior architecture decisions, constraints, and failed dead-ends saved from earlier Bionic or LM Studio sessions.

2. **Use Bionic's native workspace tools normally:**
   Bionic runs with `--mcp --memory-only` by default so there are zero duplicate shell/file tools fighting Bionic's built-in harness.

3. **Persist durable learnings:**
   Whenever you uncover a non-obvious constraint, working fix, or failed dead-end, call:
   `sh_memory_record(kind="fact"|"decision"|"dead_end", content="<concise takeaway>", workspace_root="<project path>", file_path="<optional related file>")`.
   Passing `file_path` enables automatic `mtime` invalidation if that file changes later.

4. **Companion Bionic Skills:**
   Use **`@explore`** (4-stage Latent Synthesis + `fuse 1+2`), **`@plan`** (read-only planning saved live to Colo's `Plans` tab via `sh_plan_save`), **`@learn`** (permanent rule capture), and **`@sleep`** (Hippocampal consolidation via `sh_memory_sleep`).
