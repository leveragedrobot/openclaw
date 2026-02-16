import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { resolveAgentMainSessionKey } from "../config/sessions.js";
import {
  type DomainRouterConfig,
  type DomainRouterDomainConfig,
} from "../config/types.agent-defaults.js";
import { normalizeAgentId } from "../routing/session-key.js";

const DOMAIN_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const WORD_RE = /[a-z0-9][a-z0-9-]{2,}/gi;
const DEFAULT_DOMAIN = "general";
const DEFAULT_PROMOTION_THRESHOLD = 5;
const DEFAULT_PROMOTION_MIN_DISTINCT_DAYS = 3;
const DEFAULT_PROMOTION_MIN_SHARE = 0.15;
const DEFAULT_PROMOTION_COOLDOWN_HOURS = 24;
const DEFAULT_PROMOTION_CLUSTER_NGRAM_MAX = 2;
const DEFAULT_PROMOTION_CLUSTER_MIN_COUNT = 3;
const DEFAULT_LLM_FALLBACK_TIMEOUT_MS = 4_000;
const DEFAULT_LLM_FALLBACK_MAX_CHARS = 280;
const DEFAULT_MIN_HITS = 1;
const DEFAULT_MIN_CONFIDENCE = 0;

const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "am",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "been",
  "before",
  "being",
  "between",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "done",
  "for",
  "from",
  "get",
  "got",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "like",
  "make",
  "me",
  "more",
  "most",
  "my",
  "new",
  "no",
  "not",
  "now",
  "of",
  "on",
  "one",
  "or",
  "our",
  "out",
  "over",
  "please",
  "really",
  "say",
  "she",
  "so",
  "some",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "too",
  "up",
  "us",
  "very",
  "want",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

type RouterTopicState = {
  count: number;
  days: Record<string, number>;
  lastSeenAt: number;
  promotedAt?: number;
  lastSuggestedAt?: number;
};

type RouterState = {
  version: 1;
  catchAllMessages: number;
  topics: Record<string, RouterTopicState>;
  clusters: Record<string, RouterTopicState>;
  promotedDomains: string[];
};

type RouterDomain = {
  id: string;
  keywords: Set<string>;
  dynamic: boolean;
};

type ResolvedPromotionConfig = {
  clustering: {
    enabled: boolean;
    ngramMax: number;
    minClusterCount: number;
  };
  enabled: boolean;
  threshold: number;
  minDistinctDays: number;
  minShare: number;
  autoCreate: boolean;
  cooldownHours: number;
};

type ResolvedDomainRouterConfig = {
  enabled: boolean;
  llmFallback: {
    enabled: boolean;
    mode: "miss_only";
    timeoutMs: number;
    maxChars: number;
  };
  defaultDomain: string;
  minHits: number;
  minConfidence: number;
  domains: DomainRouterDomainConfig[];
  promotion: ResolvedPromotionConfig;
};

export type DomainRouterDecision = {
  sessionKey: string;
  domain: string;
  reason: "keyword_match" | "catch_all" | "promotion_auto_create" | "llm_fallback";
  topicSuggestion?: {
    topic: string;
    count: number;
  };
};

function normalizeDomainToken(value: string | undefined | null): string | undefined {
  const trimmed = (value ?? "").trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  if (DOMAIN_TOKEN_RE.test(trimmed)) {
    return trimmed;
  }
  const normalized = trimmed
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return normalized || undefined;
}

function buildDomainSessionKey(agentId: string, domain: string): string {
  return `agent:${normalizeAgentId(agentId)}:domain:${domain}`;
}

function nowDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function normalizeWordToken(raw: string): string | undefined {
  const token = raw.trim().toLowerCase();
  if (!token) {
    return undefined;
  }
  if (token.length < 3) {
    return undefined;
  }
  if (STOP_WORDS.has(token)) {
    return undefined;
  }
  if (token.endsWith("ing") && token.length > 5) {
    return token.slice(0, -3);
  }
  if (token.endsWith("ed") && token.length > 4) {
    return token.slice(0, -2);
  }
  if (token.endsWith("es") && token.length > 4) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s") && token.length > 3) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeMessage(message: string): string[] {
  const tokens: string[] = [];
  for (const match of message.matchAll(WORD_RE)) {
    const normalized = normalizeWordToken(match[0] ?? "");
    if (normalized) {
      tokens.push(normalized);
    }
  }
  return tokens;
}

function toKeywordSet(input: Array<string | undefined>): Set<string> {
  const out = new Set<string>();
  for (const raw of input) {
    const normalized = normalizeDomainToken(raw);
    if (normalized) {
      out.add(normalized);
    }
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLlmMode(value: unknown): "miss_only" {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "miss_only") {
    return "miss_only";
  }
  return "miss_only";
}

function resolveRouterConfig(
  cfg: OpenClawConfig,
  agentId: string,
): ResolvedDomainRouterConfig | null {
  const defaultsRouter = cfg.agents?.defaults?.domainRouter;
  const agentRouter = resolveAgentConfig(cfg, agentId)?.domainRouter;
  const merged = {
    ...(defaultsRouter && typeof defaultsRouter === "object" ? defaultsRouter : {}),
    ...(agentRouter && typeof agentRouter === "object" ? agentRouter : {}),
  } as DomainRouterConfig;
  if (merged.enabled !== true) {
    return null;
  }
  const defaultDomain =
    normalizeDomainToken(merged.defaultDomain) ?? normalizeDomainToken(merged.catchAllDomain);
  const minHits =
    typeof merged.minHits === "number" && Number.isFinite(merged.minHits) && merged.minHits > 0
      ? Math.floor(merged.minHits)
      : DEFAULT_MIN_HITS;
  const minConfidence =
    typeof merged.minConfidence === "number" && Number.isFinite(merged.minConfidence)
      ? Math.max(0, Math.min(1, merged.minConfidence))
      : DEFAULT_MIN_CONFIDENCE;
  const llmFallbackCfg =
    merged.llmFallback && typeof merged.llmFallback === "object" ? merged.llmFallback : undefined;
  const promotionCfg =
    merged.promotion && typeof merged.promotion === "object" ? merged.promotion : undefined;
  const promotionClusteringCfg =
    promotionCfg?.clustering && typeof promotionCfg.clustering === "object"
      ? promotionCfg.clustering
      : undefined;
  const promotion: ResolvedPromotionConfig = {
    clustering: {
      enabled: promotionClusteringCfg?.enabled === true,
      ngramMax:
        typeof promotionClusteringCfg?.ngramMax === "number" &&
        Number.isFinite(promotionClusteringCfg.ngramMax) &&
        promotionClusteringCfg.ngramMax > 0
          ? Math.floor(promotionClusteringCfg.ngramMax)
          : DEFAULT_PROMOTION_CLUSTER_NGRAM_MAX,
      minClusterCount:
        typeof promotionClusteringCfg?.minClusterCount === "number" &&
        Number.isFinite(promotionClusteringCfg.minClusterCount) &&
        promotionClusteringCfg.minClusterCount > 0
          ? Math.floor(promotionClusteringCfg.minClusterCount)
          : DEFAULT_PROMOTION_CLUSTER_MIN_COUNT,
    },
    enabled: promotionCfg?.enabled !== false,
    threshold:
      typeof promotionCfg?.threshold === "number" &&
      Number.isFinite(promotionCfg.threshold) &&
      promotionCfg.threshold > 0
        ? Math.floor(promotionCfg.threshold)
        : DEFAULT_PROMOTION_THRESHOLD,
    minDistinctDays:
      typeof promotionCfg?.minDistinctDays === "number" &&
      Number.isFinite(promotionCfg.minDistinctDays) &&
      promotionCfg.minDistinctDays > 0
        ? Math.floor(promotionCfg.minDistinctDays)
        : DEFAULT_PROMOTION_MIN_DISTINCT_DAYS,
    minShare:
      typeof promotionCfg?.minShare === "number" && Number.isFinite(promotionCfg.minShare)
        ? Math.max(0, Math.min(1, promotionCfg.minShare))
        : DEFAULT_PROMOTION_MIN_SHARE,
    autoCreate: promotionCfg?.autoCreate === true,
    cooldownHours:
      typeof promotionCfg?.cooldownHours === "number" &&
      Number.isFinite(promotionCfg.cooldownHours) &&
      promotionCfg.cooldownHours > 0
        ? Math.floor(promotionCfg.cooldownHours)
        : DEFAULT_PROMOTION_COOLDOWN_HOURS,
  };
  const domains = Array.isArray(merged.domains) ? merged.domains : [];
  return {
    enabled: true,
    llmFallback: {
      enabled: llmFallbackCfg?.enabled === true,
      mode: normalizeLlmMode(llmFallbackCfg?.mode),
      timeoutMs:
        typeof llmFallbackCfg?.timeoutMs === "number" &&
        Number.isFinite(llmFallbackCfg.timeoutMs) &&
        llmFallbackCfg.timeoutMs > 0
          ? Math.floor(llmFallbackCfg.timeoutMs)
          : DEFAULT_LLM_FALLBACK_TIMEOUT_MS,
      maxChars:
        typeof llmFallbackCfg?.maxChars === "number" &&
        Number.isFinite(llmFallbackCfg.maxChars) &&
        llmFallbackCfg.maxChars > 0
          ? Math.floor(llmFallbackCfg.maxChars)
          : DEFAULT_LLM_FALLBACK_MAX_CHARS,
    },
    defaultDomain: defaultDomain ?? DEFAULT_DOMAIN,
    minHits,
    minConfidence,
    domains,
    promotion,
  };
}

function resolveRouterStatePath(workspaceDir: string): string {
  return path.join(workspaceDir, "memory", "domains", ".router-state.json");
}

function emptyRouterState(): RouterState {
  return {
    version: 1,
    catchAllMessages: 0,
    topics: {},
    clusters: {},
    promotedDomains: [],
  };
}

async function loadRouterState(statePath: string): Promise<RouterState> {
  try {
    const raw = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
    const parseStateEntries = (entriesRaw: unknown): Record<string, RouterTopicState> => {
      const rawEntries =
        entriesRaw && typeof entriesRaw === "object" ? (entriesRaw as Record<string, unknown>) : {};
      const parsed: Record<string, RouterTopicState> = {};
      for (const [key, value] of Object.entries(rawEntries)) {
        const topic = normalizeDomainToken(key);
        if (!topic || !value || typeof value !== "object") {
          continue;
        }
        const record = value as Record<string, unknown>;
        const count =
          typeof record.count === "number" && Number.isFinite(record.count) ? record.count : 0;
        if (count <= 0) {
          continue;
        }
        const daysRaw =
          record.days && typeof record.days === "object"
            ? (record.days as Record<string, unknown>)
            : {};
        const days: Record<string, number> = {};
        for (const [day, dayCountRaw] of Object.entries(daysRaw)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
            continue;
          }
          const dayCount =
            typeof dayCountRaw === "number" && Number.isFinite(dayCountRaw) ? dayCountRaw : 0;
          if (dayCount > 0) {
            days[day] = dayCount;
          }
        }
        parsed[topic] = {
          count: Math.floor(count),
          days,
          lastSeenAt:
            typeof record.lastSeenAt === "number" && Number.isFinite(record.lastSeenAt)
              ? record.lastSeenAt
              : Date.now(),
          promotedAt:
            typeof record.promotedAt === "number" && Number.isFinite(record.promotedAt)
              ? record.promotedAt
              : undefined,
          lastSuggestedAt:
            typeof record.lastSuggestedAt === "number" && Number.isFinite(record.lastSuggestedAt)
              ? record.lastSuggestedAt
              : undefined,
        };
      }
      return parsed;
    };

    const topics = parseStateEntries(raw.topics);
    const clusters = parseStateEntries(raw.clusters);
    const promotedRaw = Array.isArray(raw.promotedDomains) ? raw.promotedDomains : [];
    const promotedDomains = promotedRaw
      .map((value) => normalizeDomainToken(typeof value === "string" ? value : ""))
      .filter((value): value is string => !!value);
    const catchAllMessages =
      typeof raw.catchAllMessages === "number" && Number.isFinite(raw.catchAllMessages)
        ? Math.max(0, Math.floor(raw.catchAllMessages))
        : 0;
    return {
      version: 1,
      catchAllMessages,
      topics,
      clusters,
      promotedDomains,
    };
  } catch {
    return emptyRouterState();
  }
}

async function saveRouterState(statePath: string, state: RouterState): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
}

function buildDomains(
  config: ResolvedDomainRouterConfig,
  state: RouterState,
): Map<string, RouterDomain> {
  const domains = new Map<string, RouterDomain>();
  const addDomain = (
    idRaw: string | undefined,
    keywordsRaw: Array<string | undefined>,
    dynamic: boolean,
  ) => {
    const id = normalizeDomainToken(idRaw);
    if (!id) {
      return;
    }
    const existing = domains.get(id);
    const keywords = toKeywordSet([id, ...keywordsRaw]);
    if (existing) {
      for (const keyword of keywords) {
        existing.keywords.add(keyword);
      }
      existing.dynamic = existing.dynamic && dynamic;
      return;
    }
    domains.set(id, {
      id,
      keywords,
      dynamic,
    });
  };

  addDomain(config.defaultDomain, [config.defaultDomain], false);
  for (const domain of config.domains) {
    const keywords = [
      ...(Array.isArray(domain.keywords) ? domain.keywords : []),
      ...(Array.isArray(domain.aliases) ? domain.aliases : []),
    ];
    addDomain(domain.id, keywords, false);
  }
  for (const promoted of state.promotedDomains) {
    addDomain(promoted, [promoted], true);
  }
  return domains;
}

function pickBestDomain(params: {
  tokens: string[];
  domains: Map<string, RouterDomain>;
  defaultDomain: string;
  minHits: number;
  minConfidence: number;
}): { domain: string; hits: number; confidence: number; matched: boolean } {
  const domainHits = new Map<string, number>();
  for (const token of params.tokens) {
    for (const domain of params.domains.values()) {
      if (!domain.keywords.has(token)) {
        continue;
      }
      domainHits.set(domain.id, (domainHits.get(domain.id) ?? 0) + 1);
    }
  }
  let bestDomain = params.defaultDomain;
  let bestHits = 0;
  for (const [domain, hits] of domainHits.entries()) {
    if (hits > bestHits) {
      bestDomain = domain;
      bestHits = hits;
    }
  }
  const confidence = params.tokens.length > 0 ? bestHits / params.tokens.length : 0;
  const matched = bestHits >= params.minHits && confidence >= params.minConfidence;
  if (!matched) {
    return {
      domain: params.defaultDomain,
      hits: 0,
      confidence: 0,
      matched: false,
    };
  }
  return {
    domain: bestDomain,
    hits: bestHits,
    confidence,
    matched: true,
  };
}

function extractTopicCandidate(params: {
  tokens: string[];
  reservedKeywords: Set<string>;
}): string | undefined {
  const ranked = new Map<string, { count: number; firstIdx: number }>();
  for (const [index, token] of params.tokens.entries()) {
    if (params.reservedKeywords.has(token)) {
      continue;
    }
    const existing = ranked.get(token);
    if (existing) {
      existing.count += 1;
      continue;
    }
    ranked.set(token, { count: 1, firstIdx: index });
  }
  let best: { topic: string; count: number; firstIdx: number } | undefined;
  for (const [topic, score] of ranked.entries()) {
    if (
      !best ||
      score.count > best.count ||
      (score.count === best.count && score.firstIdx < best.firstIdx)
    ) {
      best = { topic, count: score.count, firstIdx: score.firstIdx };
    }
  }
  return best?.topic;
}

function shouldPromoteTopic(params: {
  topicState: RouterTopicState;
  catchAllMessages: number;
  promotion: ResolvedPromotionConfig;
  nowMs: number;
}): boolean {
  if (!params.promotion.enabled) {
    return false;
  }
  if (params.topicState.count < params.promotion.threshold) {
    return false;
  }
  const distinctDays = Object.keys(params.topicState.days).length;
  if (distinctDays < params.promotion.minDistinctDays) {
    return false;
  }
  const share = params.catchAllMessages > 0 ? params.topicState.count / params.catchAllMessages : 0;
  if (share < params.promotion.minShare) {
    return false;
  }
  const cooldownMs = params.promotion.cooldownHours * 60 * 60 * 1000;
  if (
    params.topicState.lastSuggestedAt &&
    params.topicState.lastSuggestedAt > 0 &&
    params.nowMs - params.topicState.lastSuggestedAt < cooldownMs
  ) {
    return false;
  }
  return true;
}

function addTopicObservation(params: {
  state: RouterState;
  topic: string;
  nowMs: number;
}): RouterTopicState {
  const day = nowDayKey(params.nowMs);
  const current = params.state.topics[params.topic] ?? {
    count: 0,
    days: {},
    lastSeenAt: params.nowMs,
  };
  current.count += 1;
  current.lastSeenAt = params.nowMs;
  current.days[day] = (current.days[day] ?? 0) + 1;
  params.state.topics[params.topic] = current;
  return current;
}

function addClusterObservation(params: {
  state: RouterState;
  cluster: string;
  nowMs: number;
}): RouterTopicState {
  const day = nowDayKey(params.nowMs);
  const current = params.state.clusters[params.cluster] ?? {
    count: 0,
    days: {},
    lastSeenAt: params.nowMs,
  };
  current.count += 1;
  current.lastSeenAt = params.nowMs;
  current.days[day] = (current.days[day] ?? 0) + 1;
  params.state.clusters[params.cluster] = current;
  return current;
}

function extractClusterCandidate(params: {
  tokens: string[];
  reservedKeywords: Set<string>;
  ngramMax: number;
}): { clusterKey: string; suggestedTopic: string } | undefined {
  const filtered = params.tokens.filter((token) => !params.reservedKeywords.has(token));
  if (filtered.length === 0) {
    return undefined;
  }
  const ranked = new Map<
    string,
    {
      count: number;
      firstIdx: number;
      width: number;
    }
  >();
  const maxWidth = Math.max(1, Math.floor(params.ngramMax));
  for (let i = 0; i < filtered.length; i += 1) {
    for (let width = 1; width <= maxWidth && i + width <= filtered.length; width += 1) {
      const segment = filtered.slice(i, i + width);
      const key = normalizeDomainToken(segment.join("-"));
      if (!key) {
        continue;
      }
      const current = ranked.get(key);
      if (current) {
        current.count += 1;
        continue;
      }
      ranked.set(key, {
        count: 1,
        firstIdx: i,
        width,
      });
    }
  }

  let best:
    | {
        clusterKey: string;
        count: number;
        firstIdx: number;
        width: number;
      }
    | undefined;
  for (const [clusterKey, score] of ranked.entries()) {
    if (
      !best ||
      score.count > best.count ||
      (score.count === best.count && score.width > best.width) ||
      (score.count === best.count && score.width === best.width && score.firstIdx < best.firstIdx)
    ) {
      best = { clusterKey, count: score.count, firstIdx: score.firstIdx, width: score.width };
    }
  }
  if (!best) {
    return undefined;
  }

  const suggestedTopic = normalizeDomainToken(best.clusterKey.split("-")[0]);
  if (!suggestedTopic) {
    return undefined;
  }

  return {
    clusterKey: best.clusterKey,
    suggestedTopic,
  };
}

function parseLlmFallbackDomain(
  rawText: string,
  candidateDomains: Set<string>,
): string | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return undefined;
  }
  const normalizedDirect = normalizeDomainToken(trimmed.replace(/^["'`]|["'`]$/g, ""));
  if (normalizedDirect && candidateDomains.has(normalizedDirect)) {
    return normalizedDirect;
  }

  const jsonStart = trimmed.indexOf("{");
  const jsonEnd = trimmed.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
      const domainRaw = parsed.domain;
      const normalized = normalizeDomainToken(typeof domainRaw === "string" ? domainRaw : "");
      if (normalized && candidateDomains.has(normalized)) {
        return normalized;
      }
    } catch {
      // ignore parse failures; we'll fallback to token scan.
    }
  }

  const lowered = trimmed.toLowerCase();
  for (const candidate of [...candidateDomains].toSorted((a, b) => b.length - a.length)) {
    const re = new RegExp(`(^|[^a-z0-9._-])${escapeRegex(candidate)}([^a-z0-9._-]|$)`);
    if (re.test(lowered)) {
      return candidate;
    }
  }
  return undefined;
}

async function resolveLlmFallbackDomain(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir: string;
  message: string;
  domains: Map<string, RouterDomain>;
  defaultDomain: string;
  config: ResolvedDomainRouterConfig["llmFallback"];
}): Promise<string | undefined> {
  if (!params.config.enabled || params.config.mode !== "miss_only") {
    return undefined;
  }
  const candidateDomains = [...params.domains.values()]
    .map((domain) => domain.id)
    .filter((domain) => domain !== params.defaultDomain);
  if (candidateDomains.length === 0) {
    return undefined;
  }

  const safeMessage = params.message.slice(0, params.config.maxChars).trim();
  if (!safeMessage) {
    return undefined;
  }

  let tempSessionDir: string | undefined;
  try {
    const domainSummary = candidateDomains
      .map((domainId) => {
        const domain = params.domains.get(domainId);
        const keywords = [...(domain?.keywords ?? [])].slice(0, 12);
        return `- ${domainId}: ${keywords.join(", ")}`;
      })
      .join("\n");
    const prompt = [
      "You are a domain routing classifier.",
      "Select the best domain id for the user message.",
      `If none fit, return ${params.defaultDomain}.`,
      "Return only the domain id.",
      "",
      "Domain options:",
      domainSummary,
      "",
      "Message:",
      safeMessage,
    ].join("\n");

    tempSessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-router-fallback-"));
    const tempSessionFile = path.join(tempSessionDir, "session.jsonl");
    const agentDir = resolveAgentDir(params.cfg, params.agentId);
    const result = await runEmbeddedPiAgent({
      sessionId: `domain-router-fallback-${Date.now()}`,
      sessionKey: "temp:domain-router-fallback",
      agentId: params.agentId,
      sessionFile: tempSessionFile,
      workspaceDir: params.workspaceDir,
      agentDir,
      config: params.cfg,
      prompt,
      timeoutMs: params.config.timeoutMs,
      disableTools: true,
      runId: `domain-router-fallback-${Date.now()}`,
    });

    const response = result.payloads?.[0]?.text;
    if (!response) {
      return undefined;
    }
    return parseLlmFallbackDomain(response, new Set(candidateDomains));
  } catch {
    return undefined;
  } finally {
    if (tempSessionDir) {
      await fs.rm(tempSessionDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function resolveDomainRouterDecision(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  message: string;
  lane?: string;
}): Promise<DomainRouterDecision | null> {
  const agentId = normalizeAgentId(params.agentId);
  const config = resolveRouterConfig(params.cfg, agentId);
  if (!config?.enabled) {
    return null;
  }
  if (params.lane && params.lane !== "main") {
    return null;
  }
  const trimmedMessage = params.message.trim();
  if (!trimmedMessage || trimmedMessage.startsWith("/")) {
    return null;
  }
  const mainSessionKey = resolveAgentMainSessionKey({ cfg: params.cfg, agentId });
  if (params.sessionKey !== mainSessionKey) {
    return null;
  }
  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
  const statePath = resolveRouterStatePath(workspaceDir);
  const state = await loadRouterState(statePath);
  const domains = buildDomains(config, state);
  const tokens = tokenizeMessage(trimmedMessage);
  const match = pickBestDomain({
    tokens,
    domains,
    defaultDomain: config.defaultDomain,
    minHits: config.minHits,
    minConfidence: config.minConfidence,
  });
  const nowMs = Date.now();
  const treatAsCatchAll = !match.matched || match.domain === config.defaultDomain;
  let decision: DomainRouterDecision = {
    sessionKey: buildDomainSessionKey(agentId, match.domain),
    domain: match.domain,
    reason: treatAsCatchAll ? "catch_all" : "keyword_match",
  };
  if (treatAsCatchAll) {
    const fallbackDomain = await resolveLlmFallbackDomain({
      cfg: params.cfg,
      agentId,
      workspaceDir,
      message: trimmedMessage,
      domains,
      defaultDomain: config.defaultDomain,
      config: config.llmFallback,
    });
    if (fallbackDomain && fallbackDomain !== config.defaultDomain && domains.has(fallbackDomain)) {
      return {
        sessionKey: buildDomainSessionKey(agentId, fallbackDomain),
        domain: fallbackDomain,
        reason: "llm_fallback",
      };
    }

    state.catchAllMessages += 1;
    const reservedKeywords = new Set<string>();
    for (const domain of domains.values()) {
      for (const keyword of domain.keywords) {
        reservedKeywords.add(keyword);
      }
    }

    let handledPromotion = false;
    if (config.promotion.clustering.enabled) {
      const clusterCandidate = extractClusterCandidate({
        tokens,
        reservedKeywords,
        ngramMax: config.promotion.clustering.ngramMax,
      });
      if (clusterCandidate) {
        const clusterState = addClusterObservation({
          state,
          cluster: clusterCandidate.clusterKey,
          nowMs,
        });
        if (
          clusterState.count >= config.promotion.clustering.minClusterCount &&
          shouldPromoteTopic({
            topicState: clusterState,
            catchAllMessages: state.catchAllMessages,
            promotion: config.promotion,
            nowMs,
          })
        ) {
          clusterState.lastSuggestedAt = nowMs;
          if (config.promotion.autoCreate) {
            if (!state.promotedDomains.includes(clusterCandidate.suggestedTopic)) {
              state.promotedDomains.push(clusterCandidate.suggestedTopic);
            }
            clusterState.promotedAt = nowMs;
            decision = {
              sessionKey: buildDomainSessionKey(agentId, clusterCandidate.suggestedTopic),
              domain: clusterCandidate.suggestedTopic,
              reason: "promotion_auto_create",
            };
          } else {
            decision = {
              ...decision,
              topicSuggestion: {
                topic: clusterCandidate.suggestedTopic,
                count: clusterState.count,
              },
            };
          }
          handledPromotion = true;
        }
      }
    }

    if (!handledPromotion) {
      const topic = extractTopicCandidate({ tokens, reservedKeywords });
      if (topic) {
        const topicState = addTopicObservation({
          state,
          topic,
          nowMs,
        });
        if (
          shouldPromoteTopic({
            topicState,
            catchAllMessages: state.catchAllMessages,
            promotion: config.promotion,
            nowMs,
          })
        ) {
          topicState.lastSuggestedAt = nowMs;
          if (config.promotion.autoCreate) {
            if (!state.promotedDomains.includes(topic)) {
              state.promotedDomains.push(topic);
            }
            topicState.promotedAt = nowMs;
            decision = {
              sessionKey: buildDomainSessionKey(agentId, topic),
              domain: topic,
              reason: "promotion_auto_create",
            };
          } else {
            decision = {
              ...decision,
              topicSuggestion: {
                topic,
                count: topicState.count,
              },
            };
          }
        }
      }
    }
    await saveRouterState(statePath, state);
  }

  return decision;
}
