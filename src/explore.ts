import type { LLMPredictionConfig } from "@lmstudio/sdk";

export type ExploreMode = "single" | "deep" | "fuse";

export interface ParsedExploreCommand {
  mode: ExploreMode;
  topic: string;
  fuseTargets?: string;
}

export interface ExploreSamplingProfile
  extends Pick<
    LLMPredictionConfig,
    "temperature" | "minPSampling" | "topPSampling" | "xtcProbability" | "xtcThreshold"
  > {
  temperature: number;
  minPSampling: number;
  topPSampling: number;
  xtcProbability: number | false;
  xtcThreshold: number | false;
}

/**
 * Per-turn sampling overrides applied STRICTLY on explicit `/explore` (`/diverge`) turns.
 * Normal chat turns, `/plan`, `/fast`, and `/deep` never override the user's LM Studio preset.
 *
 * - Diverge passes enable XTC (`xtcProbability`) to exclude cliché top tokens at the logit level
 *   while `minPSampling: 0.04` prunes incoherent noise.
 * - Converge & Fuse passes drop temperature and explicitly disable XTC for ruthless critique.
 */
export const EXPLORE_SAMPLING: Record<
  "singlePass" | "deepDivergePass" | "deepConvergePass" | "fusePass",
  ExploreSamplingProfile
> = {
  singlePass: {
    temperature: 0.92,
    minPSampling: 0.04,
    topPSampling: 0.96,
    xtcProbability: 0.35,
    xtcThreshold: 0.12,
  },
  deepDivergePass: {
    temperature: 1.0,
    minPSampling: 0.04,
    topPSampling: 0.97,
    xtcProbability: 0.5,
    xtcThreshold: 0.1,
  },
  deepConvergePass: {
    temperature: 0.3,
    minPSampling: 0.05,
    topPSampling: 0.9,
    xtcProbability: false,
    xtcThreshold: false,
  },
  fusePass: {
    temperature: 0.45,
    minPSampling: 0.05,
    topPSampling: 0.92,
    xtcProbability: false,
    xtcThreshold: false,
  },
};

export const EXPLORE_FOLLOWUP_TIP =
  "💡 Next: `/explore fuse 1+2` to collide winners, `/explore` to dig deeper, or `/plan <winner>` to build.";

/**
 * Parses `/explore` and `/diverge` variants:
 * - `/explore <topic>`            -> single-pass 4-stage Latent Synthesis (T=0.92, XTC 0.35)
 * - `/explore --deep <topic>`     -> 2-pass Diverge (T=1.0, XTC 0.50) -> Converge (T=0.30, XTC off)
 * - `/explore fuse 1+2 [focus]`   -> Convergent idea collision (T=0.45, XTC off)
 * - `/explore`                    -> Bare repeat (auto-bans prior ideas & goes one layer deeper)
 */
export function parseExploreCommand(rawText: string): ParsedExploreCommand {
  const body = rawText.replace(/^\/(?:explore|diverge)\b/i, "").trim();
  if (!body) {
    return { mode: "single", topic: "" };
  }

  const tokens = body.split(/\s+/);
  const firstLower = (tokens[0] ?? "").toLowerCase();

  if (firstLower === "fuse" || firstLower === "collide" || firstLower === "merge") {
    const rest = body.slice(tokens[0].length).trim();
    if (!rest) {
      return {
        mode: "fuse",
        fuseTargets: "the top 2 strongest mechanisms from above",
        topic: "",
      };
    }
    const targetMatch = rest.match(/^(#?\d+(?:\s*(?:\+|,|&|and)\s*#?\d+)+)(?:\s+([\s\S]+))?$/i);
    if (targetMatch) {
      return {
        mode: "fuse",
        fuseTargets: targetMatch[1].trim(),
        topic: (targetMatch[2] ?? "").trim(),
      };
    }
    return {
      mode: "fuse",
      fuseTargets: rest,
      topic: rest,
    };
  }

  const deepFlagRe = /(?:^|\s)(?:--deep|-d)(?=\s|$)/i;
  if (deepFlagRe.test(body)) {
    const topic = body.replace(deepFlagRe, " ").replace(/\s+/g, " ").trim();
    return { mode: "deep", topic };
  }

  return { mode: "single", topic: body };
}

function formatTargetLine(topic: string): string {
  return topic
    ? `Target problem: ${topic}`
    : "Target problem: the active topic in this conversation above.";
}

/**
 * 1-pass domain-agnostic 4-Stage Latent Synthesis prompt.
 * Zero domain-specific examples or software-only bias.
 */
export function buildSinglePassExplorePrompt(topic: string): string {
  return (
    `[SILICON /EXPLORE — LATENT SYNTHESIS PROTOCOL]\n` +
    `${formatTargetLine(topic)}\n` +
    `Hard rule: Treat every idea, angle, or mechanism already proposed earlier in this conversation as BANNED.\n\n` +
    `Execute all 4 stages in order with zero filler:\n\n` +
    `## STEP 1 — DE-LABEL & EXPOSE HIDDEN ASSUMPTIONS\n` +
    `1. Strip all industry jargon and restate the core problem in 2 crisp sentences of pure abstract structure (flows, constraints, bottlenecks, feedback loops, incentives, signal, or energy).\n` +
    `2. Name and **BAN** the 3 most cliché, textbook solutions in this domain.\n` +
    `3. Expose the 2 unspoken "unbreakable laws" almost everyone in this domain treats as physics.\n\n` +
    `## STEP 2 — DISTANT WEIGHT RETRIEVAL (4 Cross-Domain Isomorphisms)\n` +
    `Pull 4 real, battle-tested mechanisms from 4 completely unrelated disciplines genuinely distant from the target domain (never two from the same field).\n` +
    `Present a compact table: \`# | Field | Real Mechanism | Exact Structural Isomorph (which unspoken law it breaks)\`.\n\n` +
    `## STEP 3 — BRUTAL REALITY FILTER\n` +
    `Ruthlessly **KILL** at least 1 of the 4 candidates if it is merely a clever toy, fragile, or low-impact. State clearly why it died (or what small part folds into a winner).\n` +
    `Rank the surviving 3 by **(Real-World Impact × Unfair Advantage × Practical Feasibility)**.\n\n` +
    `## STEP 4 — TOP 3 BREAKTHROUGHS + FINAL PICK\n` +
    `For each of the 3 survivors give:\n` +
    `- **Distant origin**\n` +
    `- **Broken assumption**\n` +
    `- **Exact concrete mechanism** (specific, actionable, zero hand-waving)\n` +
    `- **Why it is 10× non-obvious**\n` +
    `- **Fast falsifiable proof** (one concrete experiment + exact kill criterion)\n\n` +
    `End with **FINAL PICK: #1** (3 sharp sentences explaining why #1 beats the rest and whether #2/#3 fold into it).`
  );
}

/**
 * Pass 1 of `/explore --deep`: High-entropy raw cross-domain retrieval (hidden from final answer).
 */
export function buildDeepDivergePrompt(topic: string): string {
  return (
    `[SILICON /EXPLORE --DEEP · PASS 1/2: HIGH-ENTROPY DIVERGENT RETRIEVAL]\n` +
    `${formatTargetLine(topic)}\n` +
    `Hard rule: Treat every mechanism already proposed earlier in this conversation as BANNED.\n\n` +
    `Do NOT self-censor or prematurely converge yet. Maximize orthogonal range and structural precision:\n` +
    `1. **Structural De-Label (2 sentences):** Restate the core problem using pure abstract constraints/flows with zero domain buzzwords.\n` +
    `2. **Banned Clichés (3):** Name the 3 most obvious textbook solutions to avoid.\n` +
    `3. **Hidden Laws (3):** Expose 3 unspoken assumptions practitioners treat as unbreakable.\n` +
    `4. **6 Distant Cross-Domain Mechanisms:** Retrieve 6 real, proven mechanisms from 6 completely different, unrelated disciplines.\n` +
    `   For each (M1–M6), specify: Field, Real Mechanism, Exact Structural Mapping, Which Hidden Law It Breaks, Concrete Implementation Sketch, and Potential Fatal Flaw.`
  );
}

/**
 * Pass 2 of `/explore --deep`: Low-entropy adversarial critique, toy elimination, and collision.
 */
export function buildDeepConvergePrompt(topic: string, rawDivergentNotes: string): string {
  const trimmedNotes = rawDivergentNotes.trim().slice(0, 12_000);
  return (
    `[SILICON /EXPLORE --DEEP · PASS 2/2: ADVERSARIAL FILTER & COLLISION]\n` +
    `${formatTargetLine(topic)}\n\n` +
    `Below are raw high-entropy cross-domain candidates from Pass 1:\n` +
    `---\n${trimmedNotes}\n---\n\n` +
    `Now switch to ruthless, low-entropy principal-researcher critique. Zero fluff:\n` +
    `## STEP 1 — STRUCTURAL CORE & BANNED CLICHÉS\n` +
    `Keep only the sharpest 2-sentence structural restatement, the 3 banned clichés, and the 2 strongest hidden laws.\n\n` +
    `## STEP 2 — BRUTAL REALITY FILTER & COLLISION\n` +
    `- **KILL at least 3 of the 6 candidates** as clever toys, fragile, or low-impact. State in one sharp line why each died.\n` +
    `- **COLLIDE** the two strongest surviving mechanisms — test whether combining them creates an unfair advantage neither has alone.\n\n` +
    `## STEP 3 — TOP 3 BREAKTHROUGHS\n` +
    `Rank the 3 winners by **(Real-World Impact × Unfair Advantage × Feasibility)**. For each give:\n` +
    `- **Distant origin**\n` +
    `- **Broken assumption**\n` +
    `- **Exact concrete mechanism**\n` +
    `- **Main tradeoff / risk**\n` +
    `- **Fast falsifiable proof + exact kill criterion**\n\n` +
    `## FINAL PICK: #1\n` +
    `Pick the single highest-impact winner in 3 decisive sentences and explain how the runner-up mechanics fold in or stay separate.`
  );
}

/**
 * Convergent fusion of 2+ prior ideas into one unified, actionable design ready for `/plan`.
 */
export function buildFusePrompt(fuseTargets: string, extraNotes: string): string {
  const extraLine =
    extraNotes && extraNotes.toLowerCase() !== fuseTargets.toLowerCase()
      ? `\nAdditional focus / constraint: ${extraNotes}`
      : "";
  return (
    `[SILICON /EXPLORE FUSE — CONVERGENT COLLISION SPEC]\n` +
    `Collide and fuse: **${fuseTargets}** from the ideas proposed above into ONE unified, non-obvious architecture.${extraLine}\n\n` +
    `Do not bolt them side-by-side — merge them so each mechanism solves the other's weakness:\n` +
    `1. **Unified Core Thesis:** Why the combination beats either idea alone (2–3 crisp sentences).\n` +
    `2. **Concrete Design & Mechanics:** Exact components, flow, interfaces, and boundaries.\n` +
    `3. **Hardest Failure Mode & Mitigation:** The #1 reason this could fail in reality and how to prevent it.\n` +
    `4. **48-Hour Prototype & Kill Criterion:** Minimal falsifiable test to validate it fast, plus the exact threshold that kills it.\n` +
    `5. **Execution Handoff:** One crisp goal line ready to pass straight into \`/plan\`.`
  );
}
