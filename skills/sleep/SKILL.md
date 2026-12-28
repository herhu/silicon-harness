---
name: sleep
display-name: Sleep (Memory Consolidation)
description: Consolidate pending Bionic chat episodes into durable shared SQLite memories using the loaded model.
disable-model-invocation: true
---

# Hippocampal Sleep Consolidation (`@sleep`)

Consolidate pending Bionic episodes into compact, high-salience long-term memories shared with LM Studio Desktop:

1. **Fetch pending episodes:**
   Call `sh_memory_sleep(action="pending", scope_id="bionic")`.
   - If `episodes` is empty, call `sh_memory_list(limit=10)` and report that memory is already clean (showing active memory count). Stop here.
2. **Distill ONLY durable takeaways:**
   Read the returned episodes and extract only durable, reusable items (`max 220 chars` each):
   - `kind: "decision"` — architecture choices, user preferences, coding rules
   - `kind: "dead_end"` — failed approaches / root causes worth never repeating
   - `kind: "fact"` — verified repo paths, commands, schemas, or measurements
   - Skip greetings, transient chatter, and anything obvious. Include `file_path` whenever an item describes a specific file so `mtime` invalidation stays automatic.
3. **Commit consolidation:**
   Call `sh_memory_sleep(action="commit", scope_id="bionic", episode_ids=[...all fetched episode IDs...], items=[...distilled items...])`.
4. **Report concisely:**
   `Consolidated <X> episodes → <Y> durable memories (<Z> total active).`
