import "server-only";
import { SYNC_CALL_TIMEOUT_MS } from "./types";

/** Remaining sync-run time left for one LLM HTTP call (respects FINANCE_LLM_TIMEOUT_MS). */
export function resolveSyncCallTimeoutMs(
  llmTimeoutMs: number,
  deadlineAt: number,
  now: number,
  bufferMs = 1000,
): number {
  const remaining = deadlineAt - now - bufferMs;
  if (remaining <= 0) {
    return 0;
  }
  const configured = llmTimeoutMs > 0 ? llmTimeoutMs : SYNC_CALL_TIMEOUT_MS;
  return Math.min(configured, remaining);
}