import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { resolveDomainRouterDecision } from "./domain-router.js";

vi.mock("../agents/pi-embedded.js", () => ({
  runEmbeddedPiAgent: vi.fn().mockResolvedValue({ payloads: [] }),
}));

function makeConfig(params: {
  workspaceDir: string;
  domainRouter: Record<string, unknown>;
}): OpenClawConfig {
  return {
    session: {
      mainKey: "main",
    },
    agents: {
      list: [{ id: "main", default: true }],
      defaults: {
        workspace: params.workspaceDir,
        domainRouter: params.domainRouter,
      },
    },
  } as OpenClawConfig;
}

describe("domain router", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("routes main-session messages to a configured domain via keyword matches", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
        defaultDomain: "general",
        domains: [
          {
            id: "work",
            keywords: ["project", "meeting", "client"],
          },
        ],
      },
    });

    const decision = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Project timeline and client updates",
    });

    expect(decision).toMatchObject({
      sessionKey: "agent:main:domain:work",
      domain: "work",
      reason: "keyword_match",
    });
  });

  it("routes unmatched topics to catch-all and tracks tallies", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
        defaultDomain: "general",
        domains: [{ id: "work", keywords: ["project"] }],
      },
    });

    const decision = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Gardening gardening tips",
    });

    expect(decision).toMatchObject({
      sessionKey: "agent:main:domain:general",
      domain: "general",
      reason: "catch_all",
    });

    const statePath = path.join(workspaceDir, "memory", "domains", ".router-state.json");
    const state = JSON.parse(await fs.readFile(statePath, "utf-8")) as {
      catchAllMessages: number;
      topics: Record<string, { count: number }>;
    };
    expect(state.catchAllMessages).toBe(1);
    expect(state.topics.garden?.count).toBe(1);
  });

  it("auto-creates a promoted domain when tally threshold is reached", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
        defaultDomain: "general",
        promotion: {
          enabled: true,
          autoCreate: true,
          threshold: 3,
          minDistinctDays: 1,
          minShare: 0.5,
          cooldownHours: 1,
        },
      },
    });

    const first = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Gardening gardening prep",
    });
    expect(first?.domain).toBe("general");

    const second = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Gardening soil setup",
    });
    expect(second?.domain).toBe("general");

    const third = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Gardening schedule",
    });
    expect(third).toMatchObject({
      domain: "garden",
      sessionKey: "agent:main:domain:garden",
      reason: "promotion_auto_create",
    });

    const fourth = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Garden task list",
    });
    expect(fourth).toMatchObject({
      domain: "garden",
      sessionKey: "agent:main:domain:garden",
    });
  });

  it("uses LLM fallback routing on catch-all miss when enabled", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
        defaultDomain: "general",
        domains: [{ id: "research", keywords: ["paper", "study"] }],
        llmFallback: {
          enabled: true,
          mode: "miss_only",
          timeoutMs: 1500,
          maxChars: 120,
        },
      },
    });

    vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
      payloads: [{ text: "research" }],
    } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

    const decision = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Need a literature review and references",
    });

    expect(decision).toMatchObject({
      sessionKey: "agent:main:domain:research",
      domain: "research",
      reason: "llm_fallback",
    });
  });

  it("falls back to catch-all when LLM fallback output is invalid", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
        defaultDomain: "general",
        domains: [{ id: "research", keywords: ["paper", "study"] }],
        llmFallback: {
          enabled: true,
          mode: "miss_only",
        },
      },
    });

    vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
      payloads: [{ text: "unknown-domain" }],
    } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

    const decision = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Need a literature review and references",
    });

    expect(decision).toMatchObject({
      sessionKey: "agent:main:domain:general",
      domain: "general",
      reason: "catch_all",
    });
  });

  it("uses clustering-assisted promotion when enabled", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
        defaultDomain: "general",
        promotion: {
          enabled: true,
          autoCreate: true,
          threshold: 2,
          minDistinctDays: 1,
          minShare: 0.5,
          clustering: {
            enabled: true,
            ngramMax: 2,
            minClusterCount: 2,
          },
        },
      },
    });

    const first = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Market volatility plan",
    });
    expect(first?.domain).toBe("general");

    const second = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "main",
      message: "Market volatility checklist",
    });

    expect(second).toMatchObject({
      domain: "market",
      sessionKey: "agent:main:domain:market",
      reason: "promotion_auto_create",
    });
  });

  it("does not route nested lane runs", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-domain-router-"));
    const cfg = makeConfig({
      workspaceDir,
      domainRouter: {
        enabled: true,
      },
    });

    const decision = await resolveDomainRouterDecision({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "nested",
      message: "project update",
    });
    expect(decision).toBeNull();
  });
});
