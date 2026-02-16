import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import type { EmbeddedContextFile } from "./pi-embedded-helpers.js";
import {
  resolveInferenceDomainScope,
  resolveDomainInferenceDigestPath,
} from "../sessions/inference-scope.js";
import { applyBootstrapHookOverrides } from "./bootstrap-hooks.js";
import {
  buildBootstrapContextFiles,
  resolveBootstrapMaxChars,
  resolveBootstrapTotalMaxChars,
} from "./pi-embedded-helpers.js";
import {
  DEFAULT_INFERENCE_DIGEST_FILENAME,
  DEFAULT_INFERENCE_DOMAIN_DIGEST_FILENAME,
  filterBootstrapFilesForSession,
  loadWorkspaceBootstrapFiles,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

export function makeBootstrapWarn(params: {
  sessionLabel: string;
  warn?: (message: string) => void;
}): ((message: string) => void) | undefined {
  if (!params.warn) {
    return undefined;
  }
  return (message: string) => params.warn?.(`${message} (sessionKey=${params.sessionLabel})`);
}

async function appendDomainInferenceDigest(params: {
  files: WorkspaceBootstrapFile[];
  workspaceDir: string;
  sessionKey?: string;
  spawnedBy?: string;
}): Promise<WorkspaceBootstrapFile[]> {
  const domain = resolveInferenceDomainScope({
    sessionKey: params.sessionKey,
    spawnedBy: params.spawnedBy,
  });
  if (!domain) {
    return params.files;
  }

  const digestPath = resolveDomainInferenceDigestPath(
    params.workspaceDir,
    domain,
    DEFAULT_INFERENCE_DIGEST_FILENAME,
  );
  try {
    const content = await fs.readFile(digestPath, "utf-8");
    if (params.files.some((file) => path.resolve(file.path) === path.resolve(digestPath))) {
      return params.files;
    }
    return [
      ...params.files,
      {
        name: DEFAULT_INFERENCE_DOMAIN_DIGEST_FILENAME,
        path: digestPath,
        content,
        missing: false,
      },
    ];
  } catch {
    return params.files;
  }
}

export async function resolveBootstrapFilesForRun(params: {
  workspaceDir: string;
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
  spawnedBy?: string;
  agentId?: string;
}): Promise<WorkspaceBootstrapFile[]> {
  const sessionKey = params.sessionKey ?? params.sessionId;
  const baseFiles = filterBootstrapFilesForSession(
    await loadWorkspaceBootstrapFiles(params.workspaceDir),
    sessionKey,
  );
  const bootstrapFiles = await appendDomainInferenceDigest({
    files: baseFiles,
    workspaceDir: params.workspaceDir,
    sessionKey,
    spawnedBy: params.spawnedBy,
  });

  return applyBootstrapHookOverrides({
    files: bootstrapFiles,
    workspaceDir: params.workspaceDir,
    config: params.config,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.agentId,
  });
}

export async function resolveBootstrapContextForRun(params: {
  workspaceDir: string;
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
  spawnedBy?: string;
  agentId?: string;
  warn?: (message: string) => void;
}): Promise<{
  bootstrapFiles: WorkspaceBootstrapFile[];
  contextFiles: EmbeddedContextFile[];
}> {
  const bootstrapFiles = await resolveBootstrapFilesForRun(params);
  const contextFiles = buildBootstrapContextFiles(bootstrapFiles, {
    maxChars: resolveBootstrapMaxChars(params.config),
    totalMaxChars: resolveBootstrapTotalMaxChars(params.config),
    warn: params.warn,
  });
  return { bootstrapFiles, contextFiles };
}
