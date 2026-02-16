import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type Inference = {
  domain: string;
  insight: string;
  confidence: string;
  supersedes?: string;
};

export const DEFAULT_INFERENCE_DIGEST_FILENAME = "INFERENCES.md";
const DEFAULT_INFERENCE_DIGEST_MAX_ENTRIES = 60;
const VALID_DOMAINS = new Set([
  "communication",
  "decision-making",
  "expertise",
  "behavior",
  "emotion",
  "workflow",
]);
const VALID_CONFIDENCE = new Set(["high", "medium", "low"]);

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeDomain(value: unknown): string {
  if (typeof value !== "string") {
    return "behavior";
  }
  const normalized = normalizeWhitespace(value).toLowerCase();
  if (VALID_DOMAINS.has(normalized)) {
    return normalized;
  }
  if (normalized.includes("communicat")) {
    return "communication";
  }
  if (normalized.includes("decision")) {
    return "decision-making";
  }
  if (normalized.includes("expert")) {
    return "expertise";
  }
  if (normalized.includes("emotion")) {
    return "emotion";
  }
  if (normalized.includes("workflow")) {
    return "workflow";
  }
  return "behavior";
}

function normalizeConfidence(value: unknown): string {
  if (typeof value !== "string") {
    return "low";
  }
  const normalized = normalizeWhitespace(value).toLowerCase();
  if (VALID_CONFIDENCE.has(normalized)) {
    return normalized;
  }
  if (normalized.startsWith("h")) {
    return "high";
  }
  if (normalized.startsWith("m")) {
    return "medium";
  }
  return "low";
}

function coerceInference(item: unknown): Inference | null {
  if (!item || typeof item !== "object") {
    return null;
  }
  const record = item as Record<string, unknown>;
  const insightRaw = record.insight;
  if (typeof insightRaw !== "string") {
    return null;
  }
  const insight = normalizeWhitespace(insightRaw);
  if (!insight) {
    return null;
  }
  const supersedesRaw = record.supersedes;
  return {
    domain: normalizeDomain(record.domain),
    insight,
    confidence: normalizeConfidence(record.confidence),
    supersedes: typeof supersedesRaw === "string" ? normalizeWhitespace(supersedesRaw) : undefined,
  };
}

function normalizeJsonCandidate(raw: string): string {
  // Handle smart quotes and trailing commas commonly emitted by LLMs.
  return raw
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/,\s*([}\]])/g, "$1");
}

function parseCandidateJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(normalizeJsonCandidate(trimmed));
  } catch {
    return null;
  }
}

function extractCodeFenceBodies(text: string): string[] {
  const blocks: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fenceRegex)) {
    const body = match[1]?.trim();
    if (body) {
      blocks.push(body);
    }
  }
  return blocks;
}

function extractBracketSlice(text: string): string | null {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  return text.slice(start, end + 1).trim();
}

function parseInferencePayload(payload: unknown): Inference[] | null {
  const normalizeArray = (arr: unknown[]): Inference[] => {
    const normalized = arr
      .map((item) => coerceInference(item))
      .filter((item): item is Inference => !!item);
    return normalized;
  };

  if (Array.isArray(payload)) {
    return normalizeArray(payload);
  }
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const arrayKeys = ["inferences", "items", "results", "data"];
    for (const key of arrayKeys) {
      const value = record[key];
      if (Array.isArray(value)) {
        return normalizeArray(value);
      }
    }
    const single = coerceInference(record);
    if (single) {
      return [single];
    }
  }
  return null;
}

function isExplicitEmptyResponse(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (normalized === "[]" || normalized === "[ ]") {
    return true;
  }
  return /(?:^|\b)(no meaningful inferences|unable to extract|insufficient signals|none)(?:\b|$)/i.test(
    normalized,
  );
}

function fallbackInferenceFromText(text: string): Inference[] {
  if (isExplicitEmptyResponse(text)) {
    return [];
  }
  const cleaned = normalizeWhitespace(
    text
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^here(?:'s| is)\s+(?:the\s+)?inferences?:?/gim, " ")
      .replace(/^json:?/gim, " "),
  );
  if (cleaned.length < 24) {
    return [];
  }
  return [
    {
      domain: "behavior",
      confidence: "low",
      insight: cleaned.slice(0, 700),
    },
  ];
}

/**
 * Parse LLM response into structured inferences.
 */
export function parseInferences(text: string): Inference[] {
  const candidates = new Set<string>();
  const trimmed = text.trim();
  if (trimmed) {
    candidates.add(trimmed);
  }
  for (const block of extractCodeFenceBodies(text)) {
    candidates.add(block);
  }
  const bracketSlice = extractBracketSlice(text);
  if (bracketSlice) {
    candidates.add(bracketSlice);
  }

  for (const candidate of candidates) {
    const parsed = parseCandidateJson(candidate);
    if (parsed === null) {
      continue;
    }
    const extracted = parseInferencePayload(parsed);
    if (extracted && extracted.length > 0) {
      return extracted;
    }
    if (Array.isArray(parsed) && parsed.length === 0) {
      return [];
    }
  }

  return fallbackInferenceFromText(text);
}

/**
 * Format an inference as a markdown note.
 */
export function formatInferenceMarkdown(inference: Inference, timestamp: Date): string {
  const dateStr = timestamp.toISOString().split("T")[0];
  const parts = [
    `# Inference: ${inference.domain} - ${dateStr}`,
    "",
    `**Domain**: ${inference.domain}`,
    `**Confidence**: ${inference.confidence}`,
    `**Extracted**: ${timestamp.toISOString()}`,
    "",
    "## Insight",
    "",
    inference.insight,
  ];

  if (inference.supersedes) {
    parts.push("", `**Supersedes**: ${inference.supersedes}`);
  }

  parts.push("");
  return parts.join("\n");
}

/**
 * Write inference files to the workspace memory/inferences/ directory.
 */
export async function writeInferenceFiles(params: {
  inferences: Inference[];
  outputDir: string;
  timestamp: Date;
  domainTag?: string;
}): Promise<string[]> {
  await fs.mkdir(params.outputDir, { recursive: true });

  const written: string[] = [];
  const dateStr = params.timestamp.toISOString().split("T")[0];

  for (const inference of params.inferences) {
    const hash = crypto.createHash("sha256").update(inference.insight).digest("hex").slice(0, 8);
    const prefix = params.domainTag ? `${params.domainTag}-` : "";
    const domainSlug =
      inference.domain
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+/, "")
        .replace(/-+$/, "") || "behavior";
    const filename = `${prefix}${domainSlug}-${dateStr}-${hash}.md`;
    const filePath = path.join(params.outputDir, filename);

    const content = formatInferenceMarkdown(inference, params.timestamp);
    await fs.writeFile(filePath, content, "utf-8");
    written.push(filePath);
  }

  return written;
}

type InferenceDigestEntry = {
  timestamp: string;
  domain: string;
  confidence: string;
  insight: string;
  supersedes?: string;
};

function parseInferenceMarkdown(
  content: string,
  fallbackTimestamp: string,
): InferenceDigestEntry | null {
  const domain = content.match(/^\*\*Domain\*\*:\s*(.+)$/m)?.[1]?.trim();
  const confidence = content.match(/^\*\*Confidence\*\*:\s*(.+)$/m)?.[1]?.trim();
  const extractedRaw = content.match(/^\*\*Extracted\*\*:\s*(.+)$/m)?.[1]?.trim();
  const supersedes = content.match(/^\*\*Supersedes\*\*:\s*(.+)$/m)?.[1]?.trim();
  const insightMatch = content.match(/## Insight\s*\n+([\s\S]*?)(?:\n\*\*Supersedes\*\*:|$)/m);
  const insight = insightMatch?.[1] ? normalizeWhitespace(insightMatch[1]) : "";
  if (!insight) {
    return null;
  }
  const parsedAt =
    extractedRaw && Number.isFinite(Date.parse(extractedRaw))
      ? new Date(extractedRaw).toISOString()
      : fallbackTimestamp;
  return {
    timestamp: parsedAt,
    domain: normalizeDomain(domain),
    confidence: normalizeConfidence(confidence),
    insight,
    supersedes: supersedes ? normalizeWhitespace(supersedes) : undefined,
  };
}

function formatDigestEntry(entry: InferenceDigestEntry): string {
  const base = `- [${entry.timestamp}] (${entry.domain}/${entry.confidence}) ${entry.insight}`;
  if (!entry.supersedes) {
    return base;
  }
  return `${base} Supersedes: ${entry.supersedes}`;
}

export async function rebuildInferenceDigest(params: {
  inferencesDir: string;
  digestFilePath: string;
  maxEntries?: number;
}): Promise<number> {
  const maxEntries =
    typeof params.maxEntries === "number" && params.maxEntries > 0
      ? Math.floor(params.maxEntries)
      : DEFAULT_INFERENCE_DIGEST_MAX_ENTRIES;
  const entries: InferenceDigestEntry[] = [];

  try {
    const dirEntries = await fs.readdir(params.inferencesDir, { withFileTypes: true });
    for (const dirEntry of dirEntries) {
      if (!dirEntry.isFile() || !dirEntry.name.endsWith(".md")) {
        continue;
      }
      const filePath = path.join(params.inferencesDir, dirEntry.name);
      try {
        const [content, stat] = await Promise.all([
          fs.readFile(filePath, "utf-8"),
          fs.stat(filePath),
        ]);
        const fallbackTimestamp = new Date(stat.mtimeMs).toISOString();
        const parsed = parseInferenceMarkdown(content, fallbackTimestamp);
        if (parsed) {
          entries.push(parsed);
        }
      } catch {
        // Ignore per-file read/parse failures.
      }
    }
  } catch {
    // If the directory is not readable, write an empty digest shell below.
  }

  const deduped = new Map<string, InferenceDigestEntry>();
  for (const entry of entries) {
    const key = crypto
      .createHash("sha256")
      .update(`${entry.domain}|${entry.insight}`)
      .digest("hex");
    const existing = deduped.get(key);
    if (!existing || Date.parse(entry.timestamp) > Date.parse(existing.timestamp)) {
      deduped.set(key, entry);
    }
  }

  const ordered = [...deduped.values()]
    .toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, maxEntries);

  const lines = [
    "# Inference Digest",
    "",
    "This file is auto-generated from memory/inferences/*.md for fast session rehydration.",
    `Last updated: ${new Date().toISOString()}`,
    "",
    "## Recent Inferences",
    "",
  ];
  if (ordered.length === 0) {
    lines.push("_No inferences extracted yet._", "");
  } else {
    lines.push(...ordered.map((entry) => formatDigestEntry(entry)), "");
  }

  await fs.mkdir(path.dirname(params.digestFilePath), { recursive: true });
  await fs.writeFile(params.digestFilePath, `${lines.join("\n")}\n`, "utf-8");
  return ordered.length;
}
