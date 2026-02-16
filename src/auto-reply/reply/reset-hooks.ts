import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { logVerbose } from "../../globals.js";
import { createInternalHookEvent, triggerInternalHook } from "../../hooks/internal-hooks.js";

export type ImplicitResetReason =
  | "context_overflow"
  | "compaction_failure"
  | "role_ordering"
  | "session_corruption"
  | "stale_policy";

export async function triggerImplicitSessionResetHook(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  sessionEntry?: SessionEntry;
  previousSessionEntry?: SessionEntry;
  reason: ImplicitResetReason;
  commandSource: string;
}): Promise<void> {
  const previousSessionEntry = params.previousSessionEntry ?? params.sessionEntry;
  const hookEvent = createInternalHookEvent("command", "reset", params.sessionKey, {
    cfg: params.cfg,
    sessionEntry: params.sessionEntry,
    previousSessionEntry,
    commandSource: params.commandSource,
    implicitReset: true,
    resetReason: params.reason,
  });
  try {
    await triggerInternalHook(hookEvent);
  } catch (err) {
    logVerbose(`implicit reset hook failed: ${String(err)}`);
  }
}
