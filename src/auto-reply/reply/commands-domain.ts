import fs from "node:fs/promises";
import path from "node:path";
import type {
  DomainRouterConfig,
  DomainRouterDomainConfig,
} from "../../config/types.agent-defaults.js";
import type { CommandHandler } from "./commands-types.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { resolveChannelConfigWrites } from "../../channels/plugins/config-writes.js";
import { normalizeChannelId } from "../../channels/registry.js";
import {
  readConfigFileSnapshot,
  validateConfigObjectWithPlugins,
  writeConfigFile,
  type OpenClawConfig,
} from "../../config/config.js";
import { logVerbose } from "../../globals.js";
import { normalizeAgentId } from "../../routing/session-key.js";

const COMMAND = "/domain";
const DEFAULT_DOMAIN = "general";
const DOMAIN_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

type DomainCommand =
  | { action: "help" | "list" | "stats" }
  | { action: "add" | "remove" | "promote"; domain: string; keywords: string[] }
  | { action: "error"; message: string };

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
  promotedDomains: string[];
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

function splitKeywordTokens(tokens: string[]): string[] {
  const out = new Set<string>();
  for (const token of tokens) {
    for (const part of token.split(",")) {
      const normalized = normalizeDomainToken(part);
      if (normalized) {
        out.add(normalized);
      }
    }
  }
  return [...out];
}

function parseDomainCommand(raw: string): DomainCommand | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(COMMAND)) {
    return null;
  }
  const rest = trimmed.slice(COMMAND.length).trim();
  if (!rest) {
    return { action: "list" };
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  const action = (tokens[0] ?? "").toLowerCase();
  if (action === "help") {
    return { action: "help" };
  }
  if (action === "list") {
    return { action: "list" };
  }
  if (action === "stats") {
    return { action: "stats" };
  }
  if (action === "add" || action === "remove" || action === "promote") {
    const domain = normalizeDomainToken(tokens[1]);
    if (!domain) {
      return {
        action: "error",
        message: `Usage: ${COMMAND} ${action} <domain> [keywords...]`,
      };
    }
    const keywords = splitKeywordTokens(tokens.slice(2));
    return { action, domain, keywords };
  }
  return {
    action: "error",
    message: `Usage: ${COMMAND} <list|stats|add|remove|promote|help>`,
  };
}

function buildDomainHelp(): string {
  return [
    "🧭 Domain Router",
    "Usage:",
    "- /domain list",
    "- /domain stats",
    "- /domain add <domain> [keywords...]",
    "- /domain remove <domain>",
    "- /domain promote <domain> [keywords...]",
    "",
    "Examples:",
    "- /domain add work project meeting client",
    "- /domain promote gardening soil plants",
  ].join("\n");
}

function emptyRouterState(): RouterState {
  return {
    version: 1,
    catchAllMessages: 0,
    topics: {},
    promotedDomains: [],
  };
}

function resolveRouterStatePath(workspaceDir: string): string {
  return path.join(workspaceDir, "memory", "domains", ".router-state.json");
}

async function loadRouterState(statePath: string): Promise<RouterState> {
  try {
    const raw = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
    const catchAllMessages =
      typeof raw.catchAllMessages === "number" && Number.isFinite(raw.catchAllMessages)
        ? Math.max(0, Math.floor(raw.catchAllMessages))
        : 0;
    const promotedRaw = Array.isArray(raw.promotedDomains) ? raw.promotedDomains : [];
    const promotedDomains = promotedRaw
      .map((value) => normalizeDomainToken(typeof value === "string" ? value : ""))
      .filter((value): value is string => Boolean(value));
    const topicsRaw =
      raw.topics && typeof raw.topics === "object" ? (raw.topics as Record<string, unknown>) : {};
    const topics: Record<string, RouterTopicState> = {};
    for (const [topicRaw, value] of Object.entries(topicsRaw)) {
      const topic = normalizeDomainToken(topicRaw);
      if (!topic || !value || typeof value !== "object") {
        continue;
      }
      const record = value as Record<string, unknown>;
      const count =
        typeof record.count === "number" && Number.isFinite(record.count)
          ? Math.max(0, Math.floor(record.count))
          : 0;
      const daysRaw =
        record.days && typeof record.days === "object"
          ? (record.days as Record<string, unknown>)
          : {};
      const days: Record<string, number> = {};
      for (const [day, dayCountRaw] of Object.entries(daysRaw)) {
        const dayCount =
          typeof dayCountRaw === "number" && Number.isFinite(dayCountRaw)
            ? Math.max(0, Math.floor(dayCountRaw))
            : 0;
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && dayCount > 0) {
          days[day] = dayCount;
        }
      }
      topics[topic] = {
        count,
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
    return {
      version: 1,
      catchAllMessages,
      promotedDomains,
      topics,
    };
  } catch {
    return emptyRouterState();
  }
}

async function saveRouterState(statePath: string, state: RouterState): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
}

function resolveAgentDomainRouterConfig(cfg: OpenClawConfig, agentId: string): DomainRouterConfig {
  const normalizedAgent = normalizeAgentId(agentId);
  const defaultsRouter =
    cfg.agents?.defaults?.domainRouter && typeof cfg.agents.defaults.domainRouter === "object"
      ? cfg.agents.defaults.domainRouter
      : undefined;
  const agentRouter = cfg.agents?.list?.find(
    (entry) => normalizeAgentId(entry.id) === normalizedAgent,
  )?.domainRouter;
  return {
    ...(defaultsRouter && typeof defaultsRouter === "object" ? defaultsRouter : {}),
    ...(agentRouter && typeof agentRouter === "object" ? agentRouter : {}),
  };
}

function normalizeDomainEntries(
  domains: DomainRouterConfig["domains"],
): DomainRouterDomainConfig[] {
  if (!Array.isArray(domains)) {
    return [];
  }
  const byId = new Map<string, DomainRouterDomainConfig>();
  for (const entry of domains) {
    const id = normalizeDomainToken(entry?.id);
    if (!id) {
      continue;
    }
    const existing = byId.get(id);
    const keywords = splitKeywordTokens(Array.isArray(entry?.keywords) ? entry.keywords : []);
    const aliases = splitKeywordTokens(Array.isArray(entry?.aliases) ? entry.aliases : []);
    if (existing) {
      const mergedKeywords = splitKeywordTokens([...(existing.keywords ?? []), ...keywords]);
      const mergedAliases = splitKeywordTokens([...(existing.aliases ?? []), ...aliases]);
      existing.keywords = mergedKeywords.length > 0 ? mergedKeywords : undefined;
      existing.aliases = mergedAliases.length > 0 ? mergedAliases : undefined;
      continue;
    }
    byId.set(id, {
      id,
      keywords: keywords.length > 0 ? keywords : undefined,
      aliases: aliases.length > 0 ? aliases : undefined,
    });
  }
  return [...byId.values()];
}

function resolveRouterDefaultDomain(router: DomainRouterConfig): string {
  return (
    normalizeDomainToken(router.defaultDomain) ??
    normalizeDomainToken(router.catchAllDomain) ??
    DEFAULT_DOMAIN
  );
}

function ensureAgentRouterForMutation(params: { config: OpenClawConfig; agentId: string }): {
  router: DomainRouterConfig;
  apply: (router: DomainRouterConfig) => void;
  pathLabel: string;
} {
  const normalizedAgent = normalizeAgentId(params.agentId);
  const defaultAgentId = resolveDefaultAgentId(params.config);
  params.config.agents ??= {};

  if (normalizedAgent === defaultAgentId) {
    params.config.agents.defaults ??= {};
    const existing = params.config.agents.defaults.domainRouter;
    const router: DomainRouterConfig =
      existing && typeof existing === "object" ? structuredClone(existing) : {};
    return {
      router,
      apply: (nextRouter) => {
        params.config.agents ??= {};
        params.config.agents.defaults ??= {};
        params.config.agents.defaults.domainRouter = nextRouter;
      },
      pathLabel: "agents.defaults.domainRouter",
    };
  }

  params.config.agents.list ??= [];
  const list = params.config.agents.list;
  let entry = list.find((item) => normalizeAgentId(item.id) === normalizedAgent);
  if (!entry) {
    entry = { id: normalizedAgent };
    list.push(entry);
  }
  const existing = entry.domainRouter;
  const router: DomainRouterConfig =
    existing && typeof existing === "object" ? structuredClone(existing) : {};
  return {
    router,
    apply: (nextRouter) => {
      params.config.agents ??= {};
      params.config.agents.list ??= [];
      const target =
        params.config.agents.list.find((item) => normalizeAgentId(item.id) === normalizedAgent) ??
        (() => {
          const created = { id: normalizedAgent } as NonNullable<
            NonNullable<OpenClawConfig["agents"]>["list"]
          >[number];
          params.config.agents.list?.push(created);
          return created;
        })();
      target.domainRouter = nextRouter;
    },
    pathLabel: `agents.list[${normalizedAgent}].domainRouter`,
  };
}

function summarizeRouterConfig(params: {
  router: DomainRouterConfig;
  agentId: string;
  state: RouterState;
}): string {
  const enabled = params.router.enabled === true;
  const defaultDomain = resolveRouterDefaultDomain(params.router);
  const domains = normalizeDomainEntries(params.router.domains);
  const lines = [
    `🧭 Domains (${params.agentId})`,
    `Router: ${enabled ? "on" : "off"}`,
    `Default domain: ${defaultDomain}`,
    `Configured domains: ${domains.length}`,
  ];
  for (const entry of domains) {
    const keywords = splitKeywordTokens([...(entry.keywords ?? []), ...(entry.aliases ?? [])]);
    lines.push(
      `- ${entry.id}${keywords.length > 0 ? ` (${keywords.slice(0, 8).join(", ")})` : ""}`,
    );
  }
  if (params.state.promotedDomains.length > 0) {
    lines.push(`Promoted topics: ${params.state.promotedDomains.join(", ")}`);
  }
  return lines.join("\n");
}

function summarizeRouterStats(state: RouterState): string {
  const lines = ["🧭 Domain Router Stats", `Catch-all messages: ${state.catchAllMessages}`];
  if (state.promotedDomains.length > 0) {
    lines.push(`Promoted topics: ${state.promotedDomains.join(", ")}`);
  }
  const ranked = Object.entries(state.topics)
    .map(([topic, details]) => ({
      topic,
      count: details.count,
      distinctDays: Object.keys(details.days).length,
      share: state.catchAllMessages > 0 ? details.count / state.catchAllMessages : 0,
    }))
    .filter((entry) => entry.count > 0)
    .toSorted((a, b) => b.count - a.count || a.topic.localeCompare(b.topic))
    .slice(0, 10);

  if (ranked.length === 0) {
    lines.push("No catch-all topic observations yet.");
    return lines.join("\n");
  }

  lines.push("Top catch-all topics:");
  ranked.forEach((entry, idx) => {
    lines.push(
      `${idx + 1}. ${entry.topic} - ${entry.count} hit(s), ${entry.distinctDays} day(s), ${(entry.share * 100).toFixed(1)}%`,
    );
  });
  return lines.join("\n");
}

export const handleDomainCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }

  const parsed = parseDomainCommand(params.command.commandBodyNormalized);
  if (!parsed) {
    return null;
  }
  if (!params.command.isAuthorizedSender) {
    logVerbose(
      `Ignoring /domain from unauthorized sender: ${params.command.senderId || "<unknown>"}`,
    );
    return { shouldContinue: false };
  }

  if (parsed.action === "error") {
    return {
      shouldContinue: false,
      reply: { text: `⚠️ ${parsed.message}` },
    };
  }
  if (parsed.action === "help") {
    return {
      shouldContinue: false,
      reply: { text: buildDomainHelp() },
    };
  }

  const targetAgent = normalizeAgentId(params.agentId ?? resolveDefaultAgentId(params.cfg));
  const statePath = resolveRouterStatePath(params.workspaceDir);

  if (parsed.action === "list") {
    const router = resolveAgentDomainRouterConfig(params.cfg, targetAgent);
    const state = await loadRouterState(statePath);
    return {
      shouldContinue: false,
      reply: { text: summarizeRouterConfig({ router, agentId: targetAgent, state }) },
    };
  }
  if (parsed.action === "stats") {
    const state = await loadRouterState(statePath);
    return {
      shouldContinue: false,
      reply: { text: summarizeRouterStats(state) },
    };
  }

  if (!(parsed.action === "add" || parsed.action === "remove" || parsed.action === "promote")) {
    return null;
  }
  const mutation = parsed;

  if (params.cfg.commands?.config !== true) {
    return {
      shouldContinue: false,
      reply: { text: "⚠️ /domain edits are disabled. Set commands.config=true to enable." },
    };
  }

  const channelId = params.command.channelId ?? normalizeChannelId(params.command.channel);
  const allowWrites = resolveChannelConfigWrites({
    cfg: params.cfg,
    channelId,
    accountId: params.ctx.AccountId,
  });
  if (!allowWrites) {
    const channelLabel = channelId ?? "this channel";
    const hint = channelId
      ? `channels.${channelId}.configWrites=true`
      : "channels.<channel>.configWrites=true";
    return {
      shouldContinue: false,
      reply: {
        text: `⚠️ Config writes are disabled for ${channelLabel}. Set ${hint} to enable.`,
      },
    };
  }

  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid || !snapshot.parsed || typeof snapshot.parsed !== "object") {
    return {
      shouldContinue: false,
      reply: { text: "⚠️ Config file is invalid; fix it before using /domain." },
    };
  }
  const nextConfig = structuredClone(snapshot.parsed as OpenClawConfig);
  const { router, apply, pathLabel } = ensureAgentRouterForMutation({
    config: nextConfig,
    agentId: targetAgent,
  });

  const normalizedDefault = resolveRouterDefaultDomain(router);
  let domains = normalizeDomainEntries(router.domains);
  const existingIdx = domains.findIndex((entry) => entry.id === mutation.domain);
  let changed = false;

  if (mutation.action === "add" || mutation.action === "promote") {
    const keywordSet = splitKeywordTokens([
      ...(mutation.keywords.length > 0 ? mutation.keywords : [mutation.domain]),
      mutation.domain,
    ]);
    if (existingIdx >= 0) {
      const existing = domains[existingIdx];
      const merged = splitKeywordTokens([...(existing.keywords ?? []), ...keywordSet]);
      if (merged.join(",") !== (existing.keywords ?? []).join(",")) {
        existing.keywords = merged;
        changed = true;
      }
    } else {
      domains = [...domains, { id: mutation.domain, keywords: keywordSet }];
      changed = true;
    }
    if (router.enabled !== true) {
      router.enabled = true;
      changed = true;
    }
    if (
      !normalizeDomainToken(router.defaultDomain) &&
      !normalizeDomainToken(router.catchAllDomain)
    ) {
      router.defaultDomain = DEFAULT_DOMAIN;
      changed = true;
    }
  } else if (mutation.action === "remove") {
    if (mutation.domain === normalizedDefault) {
      return {
        shouldContinue: false,
        reply: {
          text: `⚠️ Cannot remove default domain "${mutation.domain}". Change defaultDomain first.`,
        },
      };
    }
    if (existingIdx >= 0) {
      domains = domains.filter((entry) => entry.id !== mutation.domain);
      changed = true;
    }
  }

  router.domains = domains;
  apply(router);

  if (changed) {
    const validated = validateConfigObjectWithPlugins(nextConfig);
    if (!validated.ok) {
      const issue = validated.issues[0];
      return {
        shouldContinue: false,
        reply: {
          text: `⚠️ Config invalid after /domain update (${issue.path}: ${issue.message}).`,
        },
      };
    }
    await writeConfigFile(validated.config);
  }

  let stateChanged = false;
  if (mutation.action === "promote" || mutation.action === "remove") {
    const state = await loadRouterState(statePath);
    if (mutation.action === "promote") {
      if (!state.promotedDomains.includes(mutation.domain)) {
        state.promotedDomains.push(mutation.domain);
        stateChanged = true;
      }
      const nowMs = Date.now();
      const topic = state.topics[mutation.domain] ?? {
        count: 0,
        days: {},
        lastSeenAt: nowMs,
      };
      topic.promotedAt = nowMs;
      topic.lastSuggestedAt = nowMs;
      topic.lastSeenAt = nowMs;
      state.topics[mutation.domain] = topic;
      stateChanged = true;
    } else if (mutation.action === "remove") {
      const before = state.promotedDomains.length;
      state.promotedDomains = state.promotedDomains.filter((entry) => entry !== mutation.domain);
      if (before !== state.promotedDomains.length) {
        stateChanged = true;
      }
    }
    if (stateChanged) {
      await saveRouterState(statePath, state);
    }
  }

  if (mutation.action === "add") {
    return {
      shouldContinue: false,
      reply: {
        text: changed
          ? `✅ Domain "${mutation.domain}" updated (${pathLabel}).`
          : `✅ Domain "${mutation.domain}" already configured.`,
      },
    };
  }
  if (mutation.action === "promote") {
    return {
      shouldContinue: false,
      reply: {
        text:
          changed || stateChanged
            ? `✅ Domain "${mutation.domain}" promoted (${pathLabel}).`
            : `✅ Domain "${mutation.domain}" already promoted.`,
      },
    };
  }
  return {
    shouldContinue: false,
    reply: {
      text:
        changed || stateChanged
          ? `✅ Domain "${mutation.domain}" removed (${pathLabel}).`
          : `⚠️ Domain "${mutation.domain}" not found.`,
    },
  };
};
