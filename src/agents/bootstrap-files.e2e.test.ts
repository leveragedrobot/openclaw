import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearInternalHooks,
  registerInternalHook,
  type AgentBootstrapHookContext,
} from "../hooks/internal-hooks.js";
import { makeTempWorkspace } from "../test-helpers/workspace.js";
import { resolveBootstrapContextForRun, resolveBootstrapFilesForRun } from "./bootstrap-files.js";
import {
  DEFAULT_INFERENCE_DIGEST_FILENAME,
  DEFAULT_INFERENCE_DOMAIN_DIGEST_FILENAME,
} from "./workspace.js";

describe("resolveBootstrapFilesForRun", () => {
  beforeEach(() => clearInternalHooks());
  afterEach(() => clearInternalHooks());

  it("applies bootstrap hook overrides", async () => {
    registerInternalHook("agent:bootstrap", (event) => {
      const context = event.context as AgentBootstrapHookContext;
      context.bootstrapFiles = [
        ...context.bootstrapFiles,
        {
          name: "EXTRA.md",
          path: path.join(context.workspaceDir, "EXTRA.md"),
          content: "extra",
          missing: false,
        },
      ];
    });

    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    const files = await resolveBootstrapFilesForRun({ workspaceDir });

    expect(files.some((file) => file.name === "EXTRA.md")).toBe(true);
  });

  it("injects domain inference digest for domain session keys", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-domain-");
    const domainDigestPath = path.join(workspaceDir, "memory", "domains", "work", "INFERENCES.md");
    await fs.mkdir(path.dirname(domainDigestPath), { recursive: true });
    await fs.writeFile(domainDigestPath, "domain digest", "utf-8");

    const files = await resolveBootstrapFilesForRun({
      workspaceDir,
      sessionKey: "agent:main:domain:work",
    });
    const domainDigest = files.find(
      (file) =>
        file.name === DEFAULT_INFERENCE_DOMAIN_DIGEST_FILENAME && file.path === domainDigestPath,
    );

    expect(domainDigest?.content).toBe("domain digest");
  });

  it("injects inherited domain digest from spawnedBy when session key has no domain", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-domain-");
    const domainDigestPath = path.join(
      workspaceDir,
      "memory",
      "domains",
      "research",
      "INFERENCES.md",
    );
    await fs.mkdir(path.dirname(domainDigestPath), { recursive: true });
    await fs.writeFile(domainDigestPath, "spawned domain digest", "utf-8");

    const files = await resolveBootstrapFilesForRun({
      workspaceDir,
      sessionKey: "agent:main:subagent:abc123",
      spawnedBy: "agent:main:domain:research",
    });
    const domainDigest = files.find(
      (file) =>
        file.name === DEFAULT_INFERENCE_DOMAIN_DIGEST_FILENAME && file.path === domainDigestPath,
    );

    expect(domainDigest?.content).toBe("spawned domain digest");
  });

  it("keeps global digest alongside domain digest", async () => {
    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-domain-");
    const globalDigestPath = path.join(workspaceDir, "memory", "INFERENCES.md");
    const domainDigestPath = path.join(workspaceDir, "memory", "domains", "work", "INFERENCES.md");
    await fs.mkdir(path.dirname(domainDigestPath), { recursive: true });
    await fs.writeFile(globalDigestPath, "global digest", "utf-8");
    await fs.writeFile(domainDigestPath, "domain digest", "utf-8");

    const files = await resolveBootstrapFilesForRun({
      workspaceDir,
      sessionKey: "agent:main:domain:work",
    });
    const globalDigest = files.find(
      (file) => file.name === DEFAULT_INFERENCE_DIGEST_FILENAME && file.path === globalDigestPath,
    );
    const domainDigest = files.find(
      (file) =>
        file.name === DEFAULT_INFERENCE_DOMAIN_DIGEST_FILENAME && file.path === domainDigestPath,
    );

    expect(globalDigest?.content).toBe("global digest");
    expect(domainDigest?.content).toBe("domain digest");
  });
});

describe("resolveBootstrapContextForRun", () => {
  beforeEach(() => clearInternalHooks());
  afterEach(() => clearInternalHooks());

  it("returns context files for hook-adjusted bootstrap files", async () => {
    registerInternalHook("agent:bootstrap", (event) => {
      const context = event.context as AgentBootstrapHookContext;
      context.bootstrapFiles = [
        ...context.bootstrapFiles,
        {
          name: "EXTRA.md",
          path: path.join(context.workspaceDir, "EXTRA.md"),
          content: "extra",
          missing: false,
        },
      ];
    });

    const workspaceDir = await makeTempWorkspace("openclaw-bootstrap-");
    const result = await resolveBootstrapContextForRun({ workspaceDir });
    const extra = result.contextFiles.find(
      (file) => file.path === path.join(workspaceDir, "EXTRA.md"),
    );

    expect(extra?.content).toBe("extra");
  });
});
