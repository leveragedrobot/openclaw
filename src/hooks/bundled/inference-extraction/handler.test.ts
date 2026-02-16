import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/config.js";
import type { HookHandler } from "../../hooks.js";
import { runEmbeddedPiAgent } from "../../../agents/pi-embedded.js";
import { makeTempWorkspace, writeWorkspaceFile } from "../../../test-helpers/workspace.js";
import { createHookEvent } from "../../hooks.js";
import * as consolidation from "./consolidation.js";
import {
  parseInferences,
  formatInferenceMarkdown,
  shouldRunExtraction,
  writeInferenceFiles,
} from "./handler.js";
import { rebuildInferenceDigest, DEFAULT_INFERENCE_DIGEST_FILENAME } from "./inference-utils.js";

// Avoid calling the embedded Pi agent in unit tests
vi.mock("../../../agents/pi-embedded.js", () => ({
  runEmbeddedPiAgent: vi.fn().mockResolvedValue({ payloads: [] }),
}));

let handler: HookHandler;

beforeAll(async () => {
  ({ default: handler } = await import("./handler.js"));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Create a mock session JSONL file with various entry types.
 */
function createMockSessionContent(
  entries: Array<{ role: string; content: string } | { type: string }>,
): string {
  return entries
    .map((entry) => {
      if ("role" in entry) {
        return JSON.stringify({
          type: "message",
          message: {
            role: entry.role,
            content: entry.content,
          },
        });
      }
      return JSON.stringify(entry);
    })
    .join("\n");
}

describe("inference-extraction hook", () => {
  describe("handler", () => {
    it("skips non-command events", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");

      const event = createHookEvent("agent", "bootstrap", "agent:main:main", {
        workspaceDir: tempDir,
      });

      await handler(event);

      const inferencesDir = path.join(tempDir, "memory", "inferences");
      await expect(fs.access(inferencesDir)).rejects.toThrow();
    });

    it("skips commands other than new/reset", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");

      const event = createHookEvent("command", "help", "agent:main:main", {
        workspaceDir: tempDir,
      });

      await handler(event);

      const inferencesDir = path.join(tempDir, "memory", "inferences");
      await expect(fs.access(inferencesDir)).rejects.toThrow();
    });

    it("skips when no session file is available", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
      };

      const event = createHookEvent("command", "new", "agent:main:main", {
        cfg,
        previousSessionEntry: {
          sessionId: "test-123",
          // No sessionFile
        },
      });

      await handler(event);

      const inferencesDir = path.join(tempDir, "memory", "inferences");
      await expect(fs.access(inferencesDir)).rejects.toThrow();
    });

    it("resolves transcript from session id when sessionFile is missing", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      const sessionId = "fallback-session";
      const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: `${sessionId}.jsonl`,
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"behavior","insight":"Fallback path works.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", "agent:main:main", {
        cfg,
        previousSessionEntry: {
          sessionId,
          // No sessionFile, should resolve from sessionId.
        },
      });

      await handler(event);

      const inferencesDir = path.join(tempDir, "memory", "inferences");
      const files = await fs.readdir(inferencesDir);
      expect(files.length).toBeGreaterThan(0);

      const inferenceText = await fs.readFile(path.join(inferencesDir, files[0]), "utf-8");
      expect(inferenceText).toContain("Fallback path works.");
      const digestPath = path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME);
      const digest = await fs.readFile(digestPath, "utf-8");
      expect(digest).toContain("Fallback path works.");
      await expect(fs.access(sessionFile)).resolves.toBeUndefined();
    });

    it("falls back to session store when hook context has no session reference", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-store-fallback-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      const sessionKey = "agent:main:domain:cerebro";
      const sessionId = "store-fallback-session";
      const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: `${sessionId}.jsonl`,
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });
      await writeWorkspaceFile({
        dir: sessionsDir,
        name: "sessions.json",
        content: JSON.stringify(
          {
            [sessionKey]: {
              sessionId,
              sessionFile,
              updatedAt: Date.now(),
            },
          },
          null,
          2,
        ),
      });

      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"behavior","insight":"Store fallback works.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", sessionKey, {
        cfg,
        previousSessionEntry: {},
      });

      await handler(event);

      const digestPath = path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME);
      const digest = await fs.readFile(digestPath, "utf-8");
      expect(digest).toContain("Store fallback works.");
    });

    it("falls back to session store when context only has sessionId", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-store-sessionid-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      const sessionKey = "agent:main:domain:cerebro";
      const contextSessionId = "context-only-session-id";
      const storedSessionId = "store-session-id";
      const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: `${storedSessionId}.jsonl`,
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });
      await writeWorkspaceFile({
        dir: sessionsDir,
        name: "sessions.json",
        content: JSON.stringify(
          {
            [sessionKey]: {
              sessionId: storedSessionId,
              sessionFile,
              updatedAt: Date.now(),
            },
          },
          null,
          2,
        ),
      });

      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"behavior","insight":"SessionId fallback works.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", sessionKey, {
        cfg,
        previousSessionEntry: {
          sessionId: contextSessionId,
        },
      });

      await handler(event);

      const digestPath = path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME);
      const digest = await fs.readFile(digestPath, "utf-8");
      expect(digest).toContain("SessionId fallback works.");
    });

    it("uses rotated reset transcript when context sessionFile is stale", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-rotated-session-");
      vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      const sessionKey = "agent:main:domain:cerebro";
      const sessionId = "rotated-session";
      const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });
      const staleSessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
      const rotatedSessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: `${sessionId}.jsonl.reset.2026-02-16T10-09-58.910Z`,
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });
      await writeWorkspaceFile({
        dir: sessionsDir,
        name: "sessions.json",
        content: JSON.stringify(
          {
            [sessionKey]: {
              sessionId,
              sessionFile: staleSessionFile,
              updatedAt: Date.now(),
            },
          },
          null,
          2,
        ),
      });

      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"behavior","insight":"Rotated transcript fallback works.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", sessionKey, {
        cfg,
        previousSessionEntry: {
          sessionId,
          sessionFile: staleSessionFile,
        },
      });

      await handler(event);

      const digestPath = path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME);
      const digest = await fs.readFile(digestPath, "utf-8");
      expect(digest).toContain("Rotated transcript fallback works.");
      await expect(fs.access(rotatedSessionFile)).resolves.toBeUndefined();
    });

    it("writes both global and domain inference artifacts for domain-scoped sessions", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-domain-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionContent = createMockSessionContent([
        { role: "user", content: "msg1" },
        { role: "assistant", content: "msg2" },
        { role: "user", content: "msg3" },
        { role: "assistant", content: "msg4" },
        { role: "user", content: "msg5" },
        { role: "assistant", content: "msg6" },
      ]);
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "domain-session.jsonl",
        content: sessionContent,
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"workflow","insight":"Domain memory works.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                consolidation: {
                  enabled: false,
                },
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", "agent:main:domain:work", {
        cfg,
        previousSessionEntry: {
          sessionId: "domain-123",
          sessionFile,
        },
      });

      await handler(event);

      const globalInferencesDir = path.join(tempDir, "memory", "inferences");
      const domainInferencesDir = path.join(tempDir, "memory", "domains", "work", "inferences");
      expect((await fs.readdir(globalInferencesDir)).length).toBeGreaterThan(0);
      expect((await fs.readdir(domainInferencesDir)).length).toBeGreaterThan(0);

      const globalDigest = await fs.readFile(
        path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME),
        "utf-8",
      );
      const domainDigest = await fs.readFile(
        path.join(tempDir, "memory", "domains", "work", DEFAULT_INFERENCE_DIGEST_FILENAME),
        "utf-8",
      );
      expect(globalDigest).toContain("Domain memory works.");
      expect(domainDigest).toContain("Domain memory works.");
    });

    it("uses spawnedBy domain scope when child session key has no domain", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-domain-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "spawned-child.jsonl",
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"behavior","insight":"Spawned scope inherited.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                consolidation: {
                  enabled: false,
                },
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", "agent:main:subagent:abc", {
        cfg,
        previousSessionEntry: {
          sessionId: "child-123",
          sessionFile,
          spawnedBy: "agent:main:domain:research",
        },
      });

      await handler(event);

      const domainDigest = await fs.readFile(
        path.join(tempDir, "memory", "domains", "research", DEFAULT_INFERENCE_DIGEST_FILENAME),
        "utf-8",
      );
      expect(domainDigest).toContain("Spawned scope inherited.");
    });

    it("prefers domainPrompts over extractionPrompt for matching inference domain", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-domain-prompt-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "domain-prompt.jsonl",
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "[]" }],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                extractionPrompt: "GLOBAL_PROMPT_MARKER",
                domainPrompts: {
                  work: "DOMAIN_PROMPT_MARKER",
                },
              },
            },
          },
        },
      };

      await handler(
        createHookEvent("command", "reset", "agent:main:domain:work", {
          cfg,
          previousSessionEntry: {
            sessionId: "domain-prompt-session",
            sessionFile,
          },
        }),
      );

      const prompt = String(vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0]?.prompt ?? "");
      expect(prompt).toContain("DOMAIN_PROMPT_MARKER");
      expect(prompt).not.toContain("GLOBAL_PROMPT_MARKER");
    });

    it("uses built-in domain profile prompt when no overrides are configured", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-domain-prompt-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "builtin-domain-prompt.jsonl",
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "[]" }],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
              },
            },
          },
        },
      };

      await handler(
        createHookEvent("command", "reset", "agent:main:domain:coding", {
          cfg,
          previousSessionEntry: {
            sessionId: "builtin-domain-prompt-session",
            sessionFile,
          },
        }),
      );

      const prompt = String(vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0]?.prompt ?? "");
      expect(prompt).toContain("Additional focus for coding domain");
    });

    it("uses global extractionPrompt when domainPrompts has no match", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-domain-prompt-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "global-prompt.jsonl",
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "[]" }],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                extractionPrompt: "GLOBAL_PROMPT_ONLY_MARKER",
                domainPrompts: {
                  research: "UNUSED_DOMAIN_PROMPT_MARKER",
                },
              },
            },
          },
        },
      };

      await handler(
        createHookEvent("command", "reset", "agent:main:domain:coding", {
          cfg,
          previousSessionEntry: {
            sessionId: "global-prompt-session",
            sessionFile,
          },
        }),
      );

      const prompt = String(vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0]?.prompt ?? "");
      expect(prompt).toContain("GLOBAL_PROMPT_ONLY_MARKER");
      expect(prompt).not.toContain("Additional focus for coding domain");
    });

    it("skips extraction in test environment (below min turns)", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      // Create a session with only 2 messages (below default min of 5)
      const sessionContent = createMockSessionContent([
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
      ]);
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "test-session.jsonl",
        content: sessionContent,
      });

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
      };

      const event = createHookEvent("command", "new", "agent:main:main", {
        cfg,
        previousSessionEntry: {
          sessionId: "test-123",
          sessionFile,
        },
      });

      await handler(event);

      // No inferences should be written (test env + below threshold)
      const inferencesDir = path.join(tempDir, "memory", "inferences");
      await expect(fs.access(inferencesDir)).rejects.toThrow();
    });

    it("handles reset command the same as new", async () => {
      const event = createHookEvent("command", "reset", "agent:main:main", {
        previousSessionEntry: { sessionId: "test-123" },
      });

      // Should not throw - handler should accept reset
      await handler(event);
    });

    it("handles session after_compaction event", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-after-compaction-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "after-compaction.jsonl",
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"workflow","insight":"Compaction extraction works.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
              },
            },
          },
        },
      };

      const event = createHookEvent("session", "after_compaction", "agent:main:domain:coding", {
        cfg,
        sessionEntry: {
          sessionId: "after-compaction",
          sessionFile,
        },
      });

      await handler(event);

      const globalDigest = await fs.readFile(
        path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME),
        "utf-8",
      );
      const domainDigest = await fs.readFile(
        path.join(tempDir, "memory", "domains", "coding", DEFAULT_INFERENCE_DIGEST_FILENAME),
        "utf-8",
      );
      expect(globalDigest).toContain("Compaction extraction works.");
      expect(domainDigest).toContain("Compaction extraction works.");
    });

    it("queues background consolidation after extraction", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionContent = createMockSessionContent([
        { role: "user", content: "msg1" },
        { role: "assistant", content: "msg2" },
        { role: "user", content: "msg3" },
        { role: "assistant", content: "msg4" },
        { role: "user", content: "msg5" },
        { role: "assistant", content: "msg6" },
      ]);
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "test-session.jsonl",
        content: sessionContent,
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      const consolidateSpy = vi
        .spyOn(consolidation, "consolidateInferences")
        .mockResolvedValueOnce(1);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"communication","insight":"User likes concise answers.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                consolidation: {
                  enabled: true,
                  threshold: 1,
                },
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", "agent:main:main", {
        cfg,
        previousSessionEntry: {
          sessionId: "test-123",
          sessionFile,
        },
      });

      await handler(event);
      await vi.waitFor(() => {
        expect(consolidateSpy).toHaveBeenCalledTimes(1);
      });

      const outputDir = path.join(tempDir, "memory", "inferences");
      expect(consolidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cfg,
          inferencesDir: outputDir,
          threshold: 1,
        }),
      );

      consolidateSpy.mockRestore();
      vi.unstubAllEnvs();
    });

    it("deduplicates concurrent consolidation by output directory lock", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionContent = createMockSessionContent([
        { role: "user", content: "msg1" },
        { role: "assistant", content: "msg2" },
        { role: "user", content: "msg3" },
        { role: "assistant", content: "msg4" },
        { role: "user", content: "msg5" },
        { role: "assistant", content: "msg6" },
      ]);
      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "test-session.jsonl",
        content: sessionContent,
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      let release: (() => void) | undefined;
      const consolidateSpy = vi.spyOn(consolidation, "consolidateInferences").mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve(1);
          }),
      );
      vi.mocked(runEmbeddedPiAgent)
        .mockResolvedValueOnce({
          payloads: [
            {
              text: '[{"domain":"communication","insight":"One.","confidence":"high"}]',
            },
          ],
        } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>)
        .mockResolvedValueOnce({
          payloads: [
            {
              text: '[{"domain":"communication","insight":"Two.","confidence":"high"}]',
            },
          ],
        } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                consolidation: {
                  enabled: true,
                  threshold: 1,
                },
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", "agent:main:main", {
        cfg,
        previousSessionEntry: {
          sessionId: "test-123",
          sessionFile,
        },
      });

      await handler(event);
      await handler(event);
      await vi.waitFor(() => {
        expect(consolidateSpy).toHaveBeenCalledTimes(1);
      });

      release?.();
      await vi.waitFor(() => {
        expect(consolidateSpy).toHaveBeenCalledTimes(1);
      });

      consolidateSpy.mockRestore();
      vi.unstubAllEnvs();
    });

    it("queues consolidation for both global and domain stores when domain-scoped", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-domain-");
      const sessionsDir = path.join(tempDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const sessionFile = await writeWorkspaceFile({
        dir: sessionsDir,
        name: "domain-consolidation.jsonl",
        content: createMockSessionContent([
          { role: "user", content: "msg1" },
          { role: "assistant", content: "msg2" },
          { role: "user", content: "msg3" },
          { role: "assistant", content: "msg4" },
          { role: "user", content: "msg5" },
          { role: "assistant", content: "msg6" },
        ]),
      });

      vi.stubEnv("OPENCLAW_TEST_FAST", "0");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [
          {
            text: '[{"domain":"workflow","insight":"Dual consolidation.","confidence":"high"}]',
          },
        ],
      } as Awaited<ReturnType<typeof runEmbeddedPiAgent>>);
      const consolidateSpy = vi.spyOn(consolidation, "consolidateInferences").mockResolvedValue(1);

      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: tempDir } },
        hooks: {
          internal: {
            entries: {
              "inference-extraction": {
                minTurns: 1,
                messages: 50,
                consolidation: {
                  enabled: true,
                  threshold: 1,
                },
              },
            },
          },
        },
      };

      const event = createHookEvent("command", "reset", "agent:main:domain:work", {
        cfg,
        previousSessionEntry: {
          sessionId: "domain-456",
          sessionFile,
        },
      });

      await handler(event);
      await vi.waitFor(() => {
        expect(consolidateSpy).toHaveBeenCalledTimes(2);
      });

      const calledDirs = consolidateSpy.mock.calls.map(
        (call) => (call[0] as { inferencesDir?: string }).inferencesDir,
      );
      expect(calledDirs).toContain(path.join(tempDir, "memory", "inferences"));
      expect(calledDirs).toContain(path.join(tempDir, "memory", "domains", "work", "inferences"));

      consolidateSpy.mockRestore();
      vi.unstubAllEnvs();
    });
  });

  describe("parseInferences", () => {
    it("parses valid JSON array of inferences", () => {
      const input = JSON.stringify([
        {
          domain: "communication",
          insight: "User prefers direct feedback.",
          confidence: "high",
        },
        {
          domain: "decision-making",
          insight: "User requests multiple options before committing.",
          confidence: "medium",
        },
      ]);

      const result = parseInferences(input);
      expect(result).toHaveLength(2);
      expect(result[0].domain).toBe("communication");
      expect(result[0].confidence).toBe("high");
      expect(result[1].domain).toBe("decision-making");
    });

    it("extracts JSON from surrounding text", () => {
      const input = `Here are the inferences I extracted:

[{"domain": "behavior", "insight": "Test insight.", "confidence": "low"}]

These are the patterns I noticed.`;

      const result = parseInferences(input);
      expect(result).toHaveLength(1);
      expect(result[0].domain).toBe("behavior");
    });

    it("returns empty array for no JSON", () => {
      expect(parseInferences("No inferences found.")).toEqual([]);
    });

    it("returns empty array for invalid JSON", () => {
      expect(parseInferences("[{broken json}]")).toEqual([]);
    });

    it("returns empty array for non-array JSON", () => {
      expect(parseInferences('{"domain": "test"}')).toEqual([]);
    });

    it("normalizes entries with missing domain/confidence", () => {
      const input = JSON.stringify([
        { domain: "behavior", insight: "Valid.", confidence: "high" },
        { domain: "behavior", insight: "Missing confidence" },
        { insight: "Missing domain", confidence: "low" },
        { domain: "behavior", confidence: "low" },
        "not an object",
        null,
      ]);

      const result = parseInferences(input);
      expect(result).toHaveLength(3);
      expect(result[0].insight).toBe("Valid.");
      expect(result[1].confidence).toBe("low");
      expect(result[2].domain).toBe("behavior");
    });

    it("preserves supersedes field when present", () => {
      const input = JSON.stringify([
        {
          domain: "behavior",
          insight: "Updated insight.",
          confidence: "high",
          supersedes: "Previous understanding of communication style",
        },
      ]);

      const result = parseInferences(input);
      expect(result).toHaveLength(1);
      expect(result[0].supersedes).toBe("Previous understanding of communication style");
    });

    it("parses JSON wrapped in markdown code fences", () => {
      const input = `Here:\n\n\`\`\`json\n[{"insight":"Fence parse.","confidence":"medium"}]\n\`\`\``;
      const result = parseInferences(input);
      expect(result).toHaveLength(1);
      expect(result[0].domain).toBe("behavior");
      expect(result[0].confidence).toBe("medium");
    });

    it("parses object payloads with an inferences array", () => {
      const input = JSON.stringify({
        inferences: [{ domain: "workflow", insight: "Object wrapper.", confidence: "high" }],
      });
      const result = parseInferences(input);
      expect(result).toHaveLength(1);
      expect(result[0].domain).toBe("workflow");
    });

    it("falls back to low-confidence inference for long non-json outputs", () => {
      const input =
        "The user repeatedly asks for explicit verification, confirms assumptions, and wants execution traces before taking action.";
      const result = parseInferences(input);
      expect(result).toHaveLength(1);
      expect(result[0].confidence).toBe("low");
      expect(result[0].domain).toBe("behavior");
    });
  });

  describe("formatInferenceMarkdown", () => {
    it("formats basic inference correctly", () => {
      const timestamp = new Date("2026-01-16T14:30:00Z");
      const inference = {
        domain: "communication",
        insight: "User prefers concise explanations.",
        confidence: "high",
      };

      const result = formatInferenceMarkdown(inference, timestamp);
      expect(result).toContain("# Inference: communication - 2026-01-16");
      expect(result).toContain("**Domain**: communication");
      expect(result).toContain("**Confidence**: high");
      expect(result).toContain("**Extracted**: 2026-01-16T14:30:00.000Z");
      expect(result).toContain("User prefers concise explanations.");
    });

    it("includes supersedes field when present", () => {
      const timestamp = new Date("2026-01-16T14:30:00Z");
      const inference = {
        domain: "behavior",
        insight: "Updated observation.",
        confidence: "high",
        supersedes: "Earlier observation about workflow",
      };

      const result = formatInferenceMarkdown(inference, timestamp);
      expect(result).toContain("**Supersedes**: Earlier observation about workflow");
    });

    it("omits supersedes field when not present", () => {
      const timestamp = new Date("2026-01-16T14:30:00Z");
      const inference = {
        domain: "behavior",
        insight: "Simple observation.",
        confidence: "medium",
      };

      const result = formatInferenceMarkdown(inference, timestamp);
      expect(result).not.toContain("Supersedes");
    });
  });

  describe("shouldRunExtraction", () => {
    it("returns false in test environment", () => {
      expect(shouldRunExtraction({ messageCount: 10, minTurns: 5, isTestEnv: true })).toBe(false);
    });

    it("returns false when below minimum turns", () => {
      expect(shouldRunExtraction({ messageCount: 3, minTurns: 5, isTestEnv: false })).toBe(false);
    });

    it("returns true when at minimum turns", () => {
      expect(shouldRunExtraction({ messageCount: 5, minTurns: 5, isTestEnv: false })).toBe(true);
    });

    it("returns true when above minimum turns", () => {
      expect(shouldRunExtraction({ messageCount: 20, minTurns: 5, isTestEnv: false })).toBe(true);
    });
  });

  describe("writeInferenceFiles", () => {
    it("creates inference files in output directory", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-write-");
      const outputDir = path.join(tempDir, "inferences");
      const timestamp = new Date("2026-01-16T14:30:00Z");

      const inferences = [
        { domain: "communication", insight: "Test insight 1.", confidence: "high" },
        { domain: "behavior", insight: "Test insight 2.", confidence: "medium" },
      ];

      const written = await writeInferenceFiles({
        inferences,
        outputDir,
        timestamp,
      });

      expect(written).toHaveLength(2);

      // Verify files exist
      const files = await fs.readdir(outputDir);
      expect(files).toHaveLength(2);

      // Verify content
      const content1 = await fs.readFile(written[0], "utf-8");
      expect(content1).toContain("communication");
      expect(content1).toContain("Test insight 1.");
    });

    it("uses domain tag prefix when provided", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-write-");
      const outputDir = path.join(tempDir, "inferences");
      const timestamp = new Date("2026-01-16T14:30:00Z");

      const inferences = [{ domain: "behavior", insight: "Tagged insight.", confidence: "high" }];

      const written = await writeInferenceFiles({
        inferences,
        outputDir,
        timestamp,
        domainTag: "trading",
      });

      const filename = path.basename(written[0]);
      expect(filename).toMatch(/^trading-behavior-/);
    });

    it("creates unique filenames via content hash", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-write-");
      const outputDir = path.join(tempDir, "inferences");
      const timestamp = new Date("2026-01-16T14:30:00Z");

      const inferences = [
        { domain: "behavior", insight: "Insight A.", confidence: "high" },
        { domain: "behavior", insight: "Insight B.", confidence: "high" },
      ];

      const written = await writeInferenceFiles({
        inferences,
        outputDir,
        timestamp,
      });

      // Both should have different filenames due to different content hashes
      expect(path.basename(written[0])).not.toBe(path.basename(written[1]));
    });
  });

  describe("rebuildInferenceDigest", () => {
    it("writes a deduplicated digest from inference markdown files", async () => {
      const tempDir = await makeTempWorkspace("openclaw-inference-digest-");
      const inferencesDir = path.join(tempDir, "memory", "inferences");
      const digestFilePath = path.join(tempDir, "memory", DEFAULT_INFERENCE_DIGEST_FILENAME);
      await fs.mkdir(inferencesDir, { recursive: true });

      const older = formatInferenceMarkdown(
        {
          domain: "behavior",
          insight: "Repeatable insight.",
          confidence: "medium",
        },
        new Date("2026-01-01T00:00:00.000Z"),
      );
      const newer = formatInferenceMarkdown(
        {
          domain: "behavior",
          insight: "Repeatable insight.",
          confidence: "high",
        },
        new Date("2026-01-02T00:00:00.000Z"),
      );
      await fs.writeFile(path.join(inferencesDir, "old.md"), older, "utf-8");
      await fs.writeFile(path.join(inferencesDir, "new.md"), newer, "utf-8");

      const count = await rebuildInferenceDigest({
        inferencesDir,
        digestFilePath,
      });

      expect(count).toBe(1);
      const digest = await fs.readFile(digestFilePath, "utf-8");
      expect(digest).toContain("# Inference Digest");
      expect(digest).toContain("Repeatable insight.");
      expect(digest).toContain("(behavior/high)");
    });
  });
});
