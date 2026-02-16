import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { makeTempWorkspace } from "../../test-helpers/workspace.js";
import { updateSessionStoreAfterAgentRun } from "./session-store.js";

type EmbeddedRunResult = Awaited<
  ReturnType<(typeof import("../../agents/pi-embedded.js"))["runEmbeddedPiAgent"]>
>;

describe("updateSessionStoreAfterAgentRun", () => {
  it("persists sessionFile so reset hooks can read transcripts", async () => {
    const tempDir = await makeTempWorkspace("openclaw-session-store-");
    const storePath = path.join(tempDir, "sessions.json");
    const sessionKey = "agent:main:main";
    const sessionId = "session-abc";
    const sessionFile = path.join(tempDir, "agents", "main", "sessions", `${sessionId}.jsonl`);

    const initialStore: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
      },
    };
    await fs.writeFile(storePath, JSON.stringify(initialStore), "utf-8");

    const cfg = {} as OpenClawConfig;
    const result = {
      payloads: [],
      meta: {
        aborted: false,
        agentMeta: {
          provider: "anthropic",
          model: "claude-opus-4-6",
          usage: {
            input: 11,
            output: 7,
            total: 18,
          },
        },
      },
    } as EmbeddedRunResult;

    await updateSessionStoreAfterAgentRun({
      cfg,
      sessionId,
      sessionFile,
      sessionKey,
      storePath,
      sessionStore: initialStore,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-6",
      result,
    });

    expect(initialStore[sessionKey]?.sessionFile).toBe(sessionFile);

    const persisted = JSON.parse(await fs.readFile(storePath, "utf-8")) as Record<
      string,
      SessionEntry
    >;
    expect(persisted[sessionKey]?.sessionFile).toBe(sessionFile);
  });
});
