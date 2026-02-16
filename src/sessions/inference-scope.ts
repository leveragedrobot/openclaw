import path from "node:path";
import { parseAgentSessionKey } from "./session-key-utils.js";

export const DEFAULT_GLOBAL_INFERENCE_DIGEST_MAX_ENTRIES = 20;

const INFERENCE_SCOPE_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function normalizeInferenceScope(value: string | undefined | null): string | undefined {
  const trimmed = (value ?? "").trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  if (INFERENCE_SCOPE_TOKEN_RE.test(trimmed)) {
    return trimmed;
  }
  const normalized = trimmed
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return normalized || undefined;
}

export function resolveInferenceDomainFromSessionKey(
  sessionKey: string | undefined | null,
): string | undefined {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(raw);
  const body = (parsed?.rest ?? raw).trim();
  if (!body) {
    return undefined;
  }

  const segments = body.split(":").map((segment) => segment.trim());
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]?.toLowerCase() !== "domain") {
      continue;
    }
    return normalizeInferenceScope(segments[i + 1]);
  }
  return undefined;
}

export function resolveInferenceDomainScope(params: {
  sessionKey?: string | null;
  spawnedBy?: string | null;
}): string | undefined {
  const primary = resolveInferenceDomainFromSessionKey(params.sessionKey);
  if (primary) {
    return primary;
  }
  return resolveInferenceDomainFromSessionKey(params.spawnedBy);
}

export function resolveGlobalInferencesDir(workspaceDir: string): string {
  return path.join(workspaceDir, "memory", "inferences");
}

export function resolveGlobalInferenceDigestPath(
  workspaceDir: string,
  digestFilename: string,
): string {
  return path.join(workspaceDir, "memory", digestFilename);
}

export function resolveDomainInferenceBaseDir(workspaceDir: string, domain: string): string {
  return path.join(workspaceDir, "memory", "domains", domain);
}

export function resolveDomainInferencesDir(workspaceDir: string, domain: string): string {
  return path.join(resolveDomainInferenceBaseDir(workspaceDir, domain), "inferences");
}

export function resolveDomainInferenceDigestPath(
  workspaceDir: string,
  domain: string,
  digestFilename: string,
): string {
  return path.join(resolveDomainInferenceBaseDir(workspaceDir, domain), digestFilename);
}

export function isGlobalInferencesDir(inferencesDir: string): boolean {
  const normalized = path.normalize(inferencesDir);
  return (
    path.basename(normalized).toLowerCase() === "inferences" &&
    path.basename(path.dirname(normalized)).toLowerCase() === "memory"
  );
}
