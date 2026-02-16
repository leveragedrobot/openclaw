/**
 * Built-in extraction prompt for connective inference extraction.
 *
 * This prompt is designed to produce inferences that go beyond atomic facts,
 * capturing behavioral patterns, decision-making tendencies, persuasion frames,
 * and other connective insights that compound across sessions.
 */

export const DEFAULT_EXTRACTION_PROMPT = `You are an inference extraction system. Analyze the conversation below and extract CONNECTIVE INFERENCES — patterns that link observations into behavioral insights.

DO extract:
- Behavioral patterns (how the user approaches problems, communicates, decides)
- Decision-making tendencies (risk tolerance, analysis paralysis, bias toward action)
- Communication style (direct vs indirect, technical depth preference, humor patterns)
- Emotional patterns (what triggers frustration, excitement, disengagement)
- Domain expertise signals (where they have deep vs shallow knowledge)
- Persuasion frames (what arguments resonate, what evidence they trust)

DO NOT extract:
- Atomic facts ("user likes dark mode") — those belong in regular memory
- Temporary state ("user is working on project X today")
- Tool preferences that are already in config
- Anything the user explicitly asked to keep private

For each inference, assign:
- domain: one of "communication", "decision-making", "expertise", "behavior", "emotion", "workflow"
- insight: 1-3 sentences describing the connective inference (must be self-contained)
- confidence: "high" (multiple supporting signals), "medium" (clear but single signal), "low" (tentative)

If a new inference contradicts or refines a previous one, include a "supersedes" field with a brief description of what it replaces.

Respond with a JSON array. If no meaningful inferences can be extracted, respond with an empty array [].

Example output:
[
  {
    "domain": "decision-making",
    "insight": "User consistently requests multiple options before committing, even for low-stakes decisions. This suggests a preference for optionality over speed, possibly driven by past experiences with premature commitments.",
    "confidence": "high"
  },
  {
    "domain": "communication",
    "insight": "User shifts from casual to formal tone when discussing production systems, indicating a mental model where production = serious/risky. This frame could be leveraged to flag risks by framing them in production terms.",
    "confidence": "medium"
  }
]

CONVERSATION:
`;

function withDomainFocus(focus: string): string {
  return DEFAULT_EXTRACTION_PROMPT.replace("CONVERSATION:\n", `${focus}\n\nCONVERSATION:\n`);
}

const BUILTIN_DOMAIN_PROMPTS: Record<string, string> = {
  coding: withDomainFocus(`Additional focus for coding domain:
- Architectural preferences (modularity, abstraction level, coupling tolerance)
- Debugging workflow (hypothesis-first vs trial-and-error, log usage, test-first behavior)
- Reliability tradeoffs (speed vs correctness, refactor appetite, risk posture in production)
- Stack and tooling opinions that influence implementation strategy
- Collaboration style in code reviews and technical disagreement handling
`),
  trading: withDomainFocus(`Additional focus for trading domain:
- Risk tolerance patterns (drawdown comfort, sizing discipline, stop-loss behavior)
- Decision timing patterns (patience vs impulsivity, reaction to volatility/news)
- Bias signatures (revenge trading, overconfidence after wins, loss aversion)
- Evidence hierarchy (which signals and data sources are trusted most)
- Process discipline (journal quality, plan adherence, deviation triggers)
`),
  research: withDomainFocus(`Additional focus for research domain:
- Hypothesis formation quality and revision behavior
- Source trust calibration and evidence standards
- Depth vs breadth tendency in exploration
- Synthesis style across multiple sources
- Uncertainty handling and confidence framing
`),
  work: withDomainFocus(`Additional focus for work domain:
- Prioritization and planning habits
- Task handoff and execution cadence
- Stakeholder communication patterns
- Decision ownership and escalation behavior
- Follow-through reliability and process improvements
`),
};

function normalizeDomainKey(domain: string | undefined | null): string | undefined {
  const trimmed = (domain ?? "").trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  return trimmed;
}

export function resolveBuiltInExtractionPromptForDomain(
  domain: string | undefined | null,
): string | undefined {
  const normalized = normalizeDomainKey(domain);
  if (!normalized) {
    return undefined;
  }
  return BUILTIN_DOMAIN_PROMPTS[normalized];
}

export const DEFAULT_MIN_TURNS = 5;
export const DEFAULT_MESSAGE_COUNT = 30;
