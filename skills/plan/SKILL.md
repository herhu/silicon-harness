---
name: plan
description: Read-only architecture & implementation planning in Bionic. Recalls shared memory first, drafts a concrete plan, saves it live to Colo's Plans tab via sh_plan_save, and waits for explicit approval before editing.
---

# Read-Only Planning Protocol (`@plan`)

When invoked with a goal, **DO NOT edit files or run mutating shell commands** until the user explicitly approves the plan (`"go"` / `"approve"`).

1. **Recall shared memory first:**
   Call `sh_memory_recall(query="<goal keywords>", workspace_root="<project path>")` to catch prior constraints, architecture decisions, and dead-ends shared with LM Studio Desktop.
2. **Inspect read-only:**
   Use Bionic's read/search tools to inspect only the relevant files and understand exact existing signatures.
3. **Draft a crisp, concrete plan:**
   - **Goal** (1–2 sentences)
   - **Files & Exact Changes** (bullet list with real file paths)
   - **Risks / Edge Cases**
   - **Verification** (exact build/test commands)
4. **Save directly to Colo's `Plans` tab:**
   Call `sh_plan_save(title="<short title>", content="<full markdown plan>", status="draft", workspace_root="<project path>")`.
   *(If `workspace_root` is provided, this also mirrors into `<project>/.silicon/plans/`.)*
5. **Stop and ask for approval:**
   Tell the user the plan is saved and clickable in **Colo → `Plans`**. Wait for explicit approval before modifying any code. Once approved, call `sh_plan_save` with `status="approved"` before executing.
