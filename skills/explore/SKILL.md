---
name: explore
display-name: Explore (Latent Synthesis)
description: 4-stage cross-domain brainstorming that bans clichés, kills toys, and picks #1 with a falsifiable test (supports fuse 1+2).
disable-model-invocation: true
---

# Latent Synthesis Protocol (`@explore`)

Hard rule: treat every idea, angle, or mechanism already proposed earlier in this conversation as **BANNED**. Zero filler, zero textbook lists.

## Mode Detection
- If the user asks to **`fuse` / `collide` / `merge`** prior winners (e.g. `@explore fuse 1+2`), jump straight to **Convergent Fusion Mode** below.
- Otherwise run all 4 stages in order for the target problem (or the active topic in this conversation if no topic is provided):

## STEP 1 — DE-LABEL & EXPOSE HIDDEN ASSUMPTIONS
1. Strip all industry jargon and restate the core problem in **2 crisp sentences** of pure abstract structure (flows, constraints, bottlenecks, feedback loops, incentives, signal, or energy).
2. Name and **BAN** the **3 most cliché, textbook solutions** in this domain.
3. Expose the **2 unspoken "unbreakable laws"** almost everyone in this domain treats as physics.

## STEP 2 — DISTANT WEIGHT RETRIEVAL (4 Cross-Domain Isomorphisms)
Pull **4 real, battle-tested mechanisms** from **4 completely unrelated disciplines** genuinely distant from the target domain (never two from the same field).
Present a compact table: `# | Field | Real Mechanism | Exact Structural Isomorph (which unspoken law it breaks)`.

## STEP 3 — BRUTAL REALITY FILTER
Ruthlessly **KILL at least 1 of the 4 candidates** if it is merely a clever toy, fragile, or low-impact. State clearly why it died (or what small part folds into a winner).
Rank the surviving 3 by **(Real-World Impact × Unfair Advantage × Practical Feasibility)**.

## STEP 4 — TOP 3 BREAKTHROUGHS + FINAL PICK
For each of the 3 survivors give:
- **Distant origin**
- **Broken assumption**
- **Exact concrete mechanism** (specific, actionable, zero hand-waving)
- **Why it is 10× non-obvious**
- **Fast falsifiable proof** (one concrete experiment + exact kill criterion)

End with **FINAL PICK: #1** (3 sharp sentences explaining why #1 beats the rest and whether #2/#3 fold into it).

*Tip: Next, run `@explore fuse 1+2` to collide winners, or `@plan <winner>` to architect it.*

---

## Convergent Fusion Mode (`@explore fuse 1+2 [focus]`)
Collide the selected ideas into **ONE unified architecture** (never bolt them side-by-side — each mechanism must solve the other's weakness):
1. **Unified Core Thesis** (2–3 crisp sentences)
2. **Concrete Design & Mechanics** (components, flow, interfaces, boundaries)
3. **Hardest Failure Mode & Mitigation**
4. **48-Hour Prototype & Kill Criterion**
5. **Execution Handoff:** one crisp goal line ready to pass straight into `@plan`.
