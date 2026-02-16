/**
 * Inference extraction hook handler
 *
 * Extracts connective inferences (behavioral patterns, decision-making tendencies,
 * persuasion frames) from session conversations on /new or /reset.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../../../config/config.js";
import type { HookHandler } from "../../hooks.js";
import {
  listAgentIds,
  resolveDefaultAgentId,
  resolveAgentWorkspaceDir,
  resolveAgentDir,
} from "../../../agents/agent-scope.js";
import { runEmbeddedPiAgent } from "../../../agents/pi-embedded.js";
import { resolveStateDir } from "../../../config/paths.js";
import {
  loadSessionStore,
  resolveStorePath,
  resolveSessionTranscriptPath,
  resolveSessionTranscriptsDirForAgent,
} from "../../../config/sessions.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import {
  DEFAULT_GLOBAL_INFERENCE_DIGEST_MAX_ENTRIES,
  resolveInferenceDomainScope,
  resolveGlobalInferenceDigestPath,
  resolveGlobalInferencesDir,
  resolveDomainInferenceDigestPath,
  resolveDomainInferencesDir,
} from "../../../sessions/inference-scope.js";
import { hasInterSessionUserProvenance } from "../../../sessions/input-provenance.js";
import { resolveHookConfig } from "../../config.js";
import { consolidateInferences, DEFAULT_CONSOLIDATION_THRESHOLD } from "./consolidation.js";
import {
  DEFAULT_EXTRACTION_PROMPT,
  DEFAULT_MIN_TURNS,
  DEFAULT_MESSAGE_COUNT,
  resolveBuiltInExtractionPromptForDomain,
} from "./extraction-prompt.js";
import {
  parseInferences,
  writeInferenceFiles,
  rebuildInferenceDigest,
  DEFAULT_INFERENCE_DIGEST_FILENAME,
  formatInferenceMarkdown,
  type Inference,
} from "./inference-utils.js";

const log = createSubsystemLogger("hooks/inference-extraction");
const consolidationInFlight = new Set<string>();

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function hasSessionReference(entry: Record<string, unknown> | undefined): boolean {
  if (!entry) {
    return false;
  }
  if (readNonEmptyString(entry.sessionFile)) {
    return true;
  }
  return Boolean(readNonEmptyString(entry.sessionId));
}

function mergeSessionEntries(
  contextEntry: Record<string, unknown>,
  storeEntry: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...storeEntry, ...contextEntry };
  const sessionFile =
    readNonEmptyString(contextEntry.sessionFile) ?? readNonEmptyString(storeEntry.sessionFile);
  const sessionId =
    readNonEmptyString(contextEntry.sessionId) ?? readNonEmptyString(storeEntry.sessionId);

  if (sessionFile) {
    merged.sessionFile = sessionFile;
  } else {
    delete merged.sessionFile;
  }

  if (sessionId) {
    merged.sessionId = sessionId;
  } else {
    delete merged.sessionId;
  }

  return merged;
}

function resolveSessionEntryFromStore(params: {
  cfg?: OpenClawConfig;
  sessionKey: string;
  contextEntry: Record<string, unknown>;
  forceLookup?: boolean;
}): Record<string, unknown> {
  if (!params.cfg || (!params.forceLookup && readNonEmptyString(params.contextEntry.sessionFile))) {
    return params.contextEntry;
  }

  const sessionIdFromContext = readNonEmptyString(params.contextEntry.sessionId);

  const agentIdFromSessionKey = resolveAgentIdFromSessionKey(params.sessionKey);
  const defaultAgentId = resolveDefaultAgentId(params.cfg);
  const candidates = Array.from(
    new Set([agentIdFromSessionKey, defaultAgentId, ...listAgentIds(params.cfg)]),
  );
  const normalizedSessionKey = params.sessionKey.trim().toLowerCase();

  for (const candidateAgentId of candidates) {
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId: candidateAgentId });
    const store = loadSessionStore(storePath);

    const directEntry = store[params.sessionKey];
    if (directEntry && hasSessionReference(directEntry as Record<string, unknown>)) {
      return mergeSessionEntries(params.contextEntry, directEntry as Record<string, unknown>);
    }

    const keyMatchedEntry = Object.entries(store).find(
      ([key]) => key.trim().toLowerCase() === normalizedSessionKey,
    )?.[1];
    if (keyMatchedEntry && hasSessionReference(keyMatchedEntry as Record<string, unknown>)) {
      return mergeSessionEntries(params.contextEntry, keyMatchedEntry as Record<string, unknown>);
    }

    if (sessionIdFromContext) {
      const sessionIdMatchedEntry = Object.values(store).find(
        (entry) => entry?.sessionId?.trim() === sessionIdFromContext,
      );
      if (
        sessionIdMatchedEntry &&
        hasSessionReference(sessionIdMatchedEntry as Record<string, unknown>)
      ) {
        return mergeSessionEntries(
          params.contextEntry,
          sessionIdMatchedEntry as Record<string, unknown>,
        );
      }
    }
  }

  return params.contextEntry;
}

/**
 * Read and parse session messages from a JSONL transcript file.
 */
async function getSessionMessages(
  sessionFilePath: string,
  messageCount: number,
): Promise<string[]> {
  try {
    const content = await fs.readFile(sessionFilePath, "utf-8");
    const lines = content.trim().split("\n");

    const allMessages: string[] = [];
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === "message" && entry.message) {
          const msg = entry.message;
          const role = msg.role;
          if ((role === "user" || role === "assistant") && msg.content) {
            if (role === "user" && hasInterSessionUserProvenance(msg)) {
              continue;
            }
            const text = Array.isArray(msg.content)
              ? // oxlint-disable-next-line typescript/no-explicit-any
                msg.content.find((c: any) => c.type === "text")?.text
              : msg.content;
            if (text && !text.startsWith("/")) {
              allMessages.push(`${role}: ${text}`);
            }
          }
        }
      } catch {
        // Skip invalid JSON lines
      }
    }

    return allMessages.slice(-messageCount);
  } catch {
    return [];
  }
}

async function resolveSessionFileForExtraction(params: {
  sessionEntry: Record<string, unknown>;
  sessionKey: string;
}): Promise<string | undefined> {
  const findLatestMatchingFile = async (
    directory: string,
    matcher: (fileName: string) => boolean,
  ): Promise<string | undefined> => {
    try {
      const files = await fs.readdir(directory);
      const matched = files.filter(matcher);
      if (matched.length === 0) {
        return undefined;
      }
      const ranked = await Promise.all(
        matched.map(async (fileName) => {
          const filePath = path.join(directory, fileName);
          const stat = await fs.stat(filePath);
          return { filePath, mtimeMs: stat.mtimeMs };
        }),
      );
      ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return ranked[0]?.filePath;
    } catch {
      return undefined;
    }
  };

  const sessionFileRaw = params.sessionEntry.sessionFile;
  if (typeof sessionFileRaw === "string" && sessionFileRaw.trim()) {
    const sessionFile = sessionFileRaw.trim();
    try {
      await fs.access(sessionFile);
      return sessionFile;
    } catch {
      const staleDirectory = path.dirname(sessionFile);
      const staleBaseName = path.basename(sessionFile);
      const rotatedSessionFile = await findLatestMatchingFile(staleDirectory, (fileName) =>
        fileName.startsWith(`${staleBaseName}.reset.`),
      );
      if (rotatedSessionFile) {
        return rotatedSessionFile;
      }
      // Fall through to sessionId-based lookup below.
    }
  }

  const sessionIdRaw = params.sessionEntry.sessionId;
  const sessionId = typeof sessionIdRaw === "string" ? sessionIdRaw.trim() : "";
  if (!sessionId) {
    return undefined;
  }

  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  const canonicalTranscript = resolveSessionTranscriptPath(sessionId, agentId);
  try {
    await fs.access(canonicalTranscript);
    return canonicalTranscript;
  } catch {
    // Fall back to topic transcript candidates.
  }

  const sessionsDir = resolveSessionTranscriptsDirForAgent(agentId);
  return findLatestMatchingFile(
    sessionsDir,
    (fileName) =>
      (fileName.startsWith(`${sessionId}-topic-`) && fileName.endsWith(".jsonl")) ||
      fileName.startsWith(`${sessionId}.jsonl.reset.`),
  );
}

/**
 * Check whether extraction should run for a given session.
 */
export function shouldRunExtraction(params: {
  messageCount: number;
  minTurns: number;
  isTestEnv: boolean;
}): boolean {
  if (params.isTestEnv) {
    return false;
  }
  return params.messageCount >= params.minTurns;
}

/**
 * Call LLM with the extraction prompt and return raw response text.
 */
async function runExtractionLLM(params: {
  sessionContent: string;
  extractionPrompt: string;
  cfg: OpenClawConfig;
}): Promise<string | null> {
  let tempSessionFile: string | null = null;

  try {
    const agentId = resolveDefaultAgentId(params.cfg);
    const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
    const agentDir = resolveAgentDir(params.cfg, agentId);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-inference-"));
    tempSessionFile = path.join(tempDir, "session.jsonl");

    const prompt = `${params.extractionPrompt}${params.sessionContent}`;

    const result = await runEmbeddedPiAgent({
      sessionId: `inference-extraction-${Date.now()}`,
      sessionKey: "temp:inference-extraction",
      agentId,
      sessionFile: tempSessionFile,
      workspaceDir,
      agentDir,
      config: params.cfg,
      prompt,
      timeoutMs: 30_000,
      runId: `inference-${Date.now()}`,
    });

    if (result.payloads && result.payloads.length > 0) {
      return result.payloads[0]?.text ?? null;
    }

    return null;
  } catch (err) {
    log.error("LLM extraction failed", {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    if (tempSessionFile) {
      try {
        await fs.rm(path.dirname(tempSessionFile), { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function resolveConsolidationSettings(hookConfig: Record<string, unknown> | undefined): {
  enabled: boolean;
  threshold: number;
} {
  const consolidationRaw =
    hookConfig && typeof hookConfig.consolidation === "object" && hookConfig.consolidation
      ? (hookConfig.consolidation as Record<string, unknown>)
      : undefined;
  const enabledRaw = consolidationRaw?.enabled;
  const thresholdRaw = consolidationRaw?.threshold;
  const enabled = typeof enabledRaw === "boolean" ? enabledRaw : true;
  const threshold =
    typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw) && thresholdRaw > 0
      ? Math.floor(thresholdRaw)
      : DEFAULT_CONSOLIDATION_THRESHOLD;
  return { enabled, threshold };
}

function resolveDomainPromptOverride(params: {
  hookConfig?: Record<string, unknown>;
  inferenceDomain?: string;
}): string | undefined {
  const normalizedDomain = params.inferenceDomain?.trim().toLowerCase();
  if (!normalizedDomain) {
    return undefined;
  }
  const domainPromptsRaw = params.hookConfig?.domainPrompts;
  if (!domainPromptsRaw || typeof domainPromptsRaw !== "object") {
    return undefined;
  }
  const domainPrompts = domainPromptsRaw as Record<string, unknown>;
  const override = domainPrompts[normalizedDomain];
  if (typeof override !== "string" || !override.trim()) {
    return undefined;
  }
  return override.trim();
}

function resolveExtractionPrompt(params: {
  hookConfig?: Record<string, unknown>;
  inferenceDomain?: string;
}): string {
  const domainOverride = resolveDomainPromptOverride({
    hookConfig: params.hookConfig,
    inferenceDomain: params.inferenceDomain,
  });
  if (domainOverride) {
    return domainOverride;
  }

  const globalOverride = params.hookConfig?.extractionPrompt;
  if (typeof globalOverride === "string" && globalOverride.trim()) {
    return globalOverride.trim();
  }

  const builtInDomainPrompt = resolveBuiltInExtractionPromptForDomain(params.inferenceDomain);
  if (builtInDomainPrompt) {
    return builtInDomainPrompt;
  }

  return DEFAULT_EXTRACTION_PROMPT;
}

function enqueueInferenceConsolidation(params: {
  cfg: OpenClawConfig;
  outputDir: string;
  threshold: number;
}): void {
  const lockKey = path.resolve(params.outputDir);
  if (consolidationInFlight.has(lockKey)) {
    return;
  }
  consolidationInFlight.add(lockKey);
  void (async () => {
    try {
      await consolidateInferences({
        cfg: params.cfg,
        inferencesDir: params.outputDir,
        threshold: params.threshold,
      });
    } catch (err) {
      log.warn("Inference consolidation task failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      consolidationInFlight.delete(lockKey);
    }
  })();
}

/**
 * Main handler: extract connective inferences from session lifecycle events.
 */
const extractInferences: HookHandler = async (event) => {
  const isResetOrNew =
    event.type === "command" && (event.action === "new" || event.action === "reset");
  const isAfterCompaction = event.type === "session" && event.action === "after_compaction";
  if (!isResetOrNew && !isAfterCompaction) {
    return;
  }

  try {
    log.debug("Inference extraction triggered", { action: event.action });

    const context = event.context || {};
    const cfg = context.cfg as OpenClawConfig | undefined;
    const hookConfig = resolveHookConfig(cfg, "inference-extraction") as
      | Record<string, unknown>
      | undefined;

    // Resolve workspace directories
    const agentId = resolveAgentIdFromSessionKey(event.sessionKey);
    const workspaceDir = cfg
      ? resolveAgentWorkspaceDir(cfg, agentId)
      : path.join(resolveStateDir(process.env, os.homedir), "workspace");
    const globalOutputDir = resolveGlobalInferencesDir(workspaceDir);
    const globalDigestPath = resolveGlobalInferenceDigestPath(
      workspaceDir,
      DEFAULT_INFERENCE_DIGEST_FILENAME,
    );

    // Resolve configuration
    const minTurns =
      typeof hookConfig?.minTurns === "number" && hookConfig.minTurns > 0
        ? hookConfig.minTurns
        : DEFAULT_MIN_TURNS;
    const messageCount =
      typeof hookConfig?.messages === "number" && hookConfig.messages > 0
        ? hookConfig.messages
        : DEFAULT_MESSAGE_COUNT;
    const domainTag =
      typeof hookConfig?.domainTag === "string" && hookConfig.domainTag.trim()
        ? hookConfig.domainTag.trim()
        : undefined;
    const consolidation = resolveConsolidationSettings(hookConfig);

    // Prefer previousSessionEntry for reset/new flows (the ending session), and
    // sessionEntry for compaction flows.
    const contextSessionEntry = (
      isAfterCompaction
        ? context.sessionEntry
        : context.previousSessionEntry || context.sessionEntry || {}
    ) as Record<string, unknown>;
    let sessionEntry = resolveSessionEntryFromStore({
      cfg,
      sessionKey: event.sessionKey,
      contextEntry: contextSessionEntry,
    });
    let sessionFile = await resolveSessionFileForExtraction({
      sessionEntry,
      sessionKey: event.sessionKey,
    });

    if (!sessionFile) {
      sessionEntry = resolveSessionEntryFromStore({
        cfg,
        sessionKey: event.sessionKey,
        contextEntry: contextSessionEntry,
        forceLookup: true,
      });
      sessionFile = await resolveSessionFileForExtraction({
        sessionEntry,
        sessionKey: event.sessionKey,
      });
    }

    if (!sessionFile) {
      log.debug("No session file available, skipping extraction");
      return;
    }

    const spawnedBy =
      typeof sessionEntry.spawnedBy === "string" ? sessionEntry.spawnedBy.trim() : undefined;
    const inferenceDomain = resolveInferenceDomainScope({
      sessionKey: event.sessionKey,
      spawnedBy,
    });
    const domainOutputDir = inferenceDomain
      ? resolveDomainInferencesDir(workspaceDir, inferenceDomain)
      : undefined;
    const domainDigestPath =
      inferenceDomain && domainOutputDir
        ? resolveDomainInferenceDigestPath(
            workspaceDir,
            inferenceDomain,
            DEFAULT_INFERENCE_DIGEST_FILENAME,
          )
        : undefined;

    // Read messages
    const messages = await getSessionMessages(sessionFile, messageCount);

    log.debug("Session messages loaded", {
      count: messages.length,
      minTurns,
    });

    // Check if extraction should run
    const isTestEnv =
      process.env.OPENCLAW_TEST_FAST === "1" ||
      process.env.VITEST === "true" ||
      process.env.VITEST === "1" ||
      process.env.NODE_ENV === "test";

    if (!shouldRunExtraction({ messageCount: messages.length, minTurns, isTestEnv })) {
      log.debug("Skipping extraction: insufficient turns or test environment");
      return;
    }

    if (!cfg) {
      log.debug("No config available, skipping LLM extraction");
      return;
    }

    // Build session content string
    const sessionContent = messages.join("\n");

    // Resolve extraction prompt by precedence:
    // domainPrompts[domain] -> extractionPrompt -> built-in domain profile -> default prompt.
    const extractionPrompt = resolveExtractionPrompt({
      hookConfig,
      inferenceDomain,
    });

    // Call LLM
    log.debug("Running inference extraction LLM...");
    const rawResponse = await runExtractionLLM({ sessionContent, extractionPrompt, cfg });

    if (!rawResponse) {
      log.debug("No response from extraction LLM");
      return;
    }

    // Parse inferences
    const inferences = parseInferences(rawResponse);

    if (inferences.length === 0) {
      log.debug("No inferences extracted");
      return;
    }

    // Write global inference files
    const writtenGlobal = await writeInferenceFiles({
      inferences,
      outputDir: globalOutputDir,
      timestamp: event.timestamp,
      domainTag,
    });
    const writtenDomain =
      domainOutputDir != null
        ? await writeInferenceFiles({
            inferences,
            outputDir: domainOutputDir,
            timestamp: event.timestamp,
            domainTag,
          })
        : [];
    const written = [...writtenGlobal, ...writtenDomain];

    try {
      const globalDigestCount = await rebuildInferenceDigest({
        inferencesDir: globalOutputDir,
        digestFilePath: globalDigestPath,
        maxEntries: DEFAULT_GLOBAL_INFERENCE_DIGEST_MAX_ENTRIES,
      });
      log.debug("Inference digest rebuilt", {
        digestFile: globalDigestPath.replace(os.homedir(), "~"),
        entries: globalDigestCount,
      });
      if (domainOutputDir && domainDigestPath) {
        const domainDigestCount = await rebuildInferenceDigest({
          inferencesDir: domainOutputDir,
          digestFilePath: domainDigestPath,
        });
        log.debug("Domain inference digest rebuilt", {
          domain: inferenceDomain,
          digestFile: domainDigestPath.replace(os.homedir(), "~"),
          entries: domainDigestCount,
        });
      }
    } catch (digestErr) {
      log.warn("Inference digest rebuild failed", {
        errorMessage: digestErr instanceof Error ? digestErr.message : String(digestErr),
      });
    }

    log.info(`Extracted ${inferences.length} inference(s)`, {
      files: written.map((f) => f.replace(os.homedir(), "~")),
    });
    if (consolidation.enabled) {
      enqueueInferenceConsolidation({
        cfg,
        outputDir: globalOutputDir,
        threshold: consolidation.threshold,
      });
      if (domainOutputDir) {
        enqueueInferenceConsolidation({
          cfg,
          outputDir: domainOutputDir,
          threshold: consolidation.threshold,
        });
      }
    }
  } catch (err) {
    if (err instanceof Error) {
      log.error("Inference extraction failed", {
        errorName: err.name,
        errorMessage: err.message,
        stack: err.stack,
      });
    } else {
      log.error("Inference extraction failed", { error: String(err) });
    }
  }
};

export default extractInferences;
export { parseInferences, formatInferenceMarkdown, writeInferenceFiles, type Inference };
