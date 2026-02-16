import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveInferenceDomainFromSessionKey,
  resolveInferenceDomainScope,
  resolveGlobalInferencesDir,
  resolveGlobalInferenceDigestPath,
  resolveDomainInferencesDir,
  resolveDomainInferenceDigestPath,
  isGlobalInferencesDir,
} from "./inference-scope.js";

describe("resolveInferenceDomainFromSessionKey", () => {
  it("extracts domain scope from canonical agent keys", () => {
    expect(resolveInferenceDomainFromSessionKey("agent:main:domain:work")).toBe("work");
    expect(resolveInferenceDomainFromSessionKey("agent:main:domain:Personal-Admin")).toBe(
      "personal-admin",
    );
  });

  it("extracts domain scope from non-agent keys", () => {
    expect(resolveInferenceDomainFromSessionKey("domain:coding")).toBe("coding");
  });

  it("returns undefined when no domain segment exists", () => {
    expect(resolveInferenceDomainFromSessionKey("agent:main:main")).toBeUndefined();
    expect(resolveInferenceDomainFromSessionKey("agent:main:subagent:abc")).toBeUndefined();
  });
});

describe("resolveInferenceDomainScope", () => {
  it("prefers the current session domain over spawnedBy", () => {
    expect(
      resolveInferenceDomainScope({
        sessionKey: "agent:main:domain:work",
        spawnedBy: "agent:main:domain:personal",
      }),
    ).toBe("work");
  });

  it("falls back to spawnedBy domain when session key has none", () => {
    expect(
      resolveInferenceDomainScope({
        sessionKey: "agent:main:subagent:123",
        spawnedBy: "agent:main:domain:research",
      }),
    ).toBe("research");
  });
});

describe("inference scope paths", () => {
  it("resolves global and domain paths", () => {
    const workspace = "/tmp/openclaw-workspace";
    expect(resolveGlobalInferencesDir(workspace)).toBe(
      path.join(workspace, "memory", "inferences"),
    );
    expect(resolveGlobalInferenceDigestPath(workspace, "INFERENCES.md")).toBe(
      path.join(workspace, "memory", "INFERENCES.md"),
    );
    expect(resolveDomainInferencesDir(workspace, "work")).toBe(
      path.join(workspace, "memory", "domains", "work", "inferences"),
    );
    expect(resolveDomainInferenceDigestPath(workspace, "work", "INFERENCES.md")).toBe(
      path.join(workspace, "memory", "domains", "work", "INFERENCES.md"),
    );
  });

  it("detects global inferences directories", () => {
    expect(isGlobalInferencesDir("/tmp/ws/memory/inferences")).toBe(true);
    expect(isGlobalInferencesDir("/tmp/ws/memory/domains/work/inferences")).toBe(false);
  });
});
