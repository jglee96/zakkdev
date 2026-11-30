import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatToolResultForLlm,
  truncateToolResultForLlm,
  TOOL_RESULT_MAX_JSON_CHARS,
} from "../../shared/finance/agent/tool-result-payload";
import { resolveSyncCallTimeoutMs } from "../../shared/finance/agent/sync-timeouts";
import { SYNC_CALL_TIMEOUT_MS, SYNC_DEADLINE_MS } from "../../shared/finance/agent/types";

test("resolveSyncCallTimeoutMs uses FINANCE_LLM_TIMEOUT_MS when below deadline", () => {
  const deadline = 1_000_000;
  const now = deadline - 60_000;
  assert.equal(resolveSyncCallTimeoutMs(90_000, deadline, now), 59_000);
  assert.equal(resolveSyncCallTimeoutMs(SYNC_CALL_TIMEOUT_MS, deadline, now), 45_000);
});

test("resolveSyncCallTimeoutMs returns zero when deadline is too close", () => {
  const deadline = 1_000_000;
  assert.equal(resolveSyncCallTimeoutMs(45_000, deadline, deadline - 500), 0);
});

test("truncateToolResultForLlm shrinks large financial item arrays", () => {
  const items = Array.from({ length: 400 }, (_, i) => ({
    accountName: `account-${i}`,
    currentPeriod: String(i * 1000),
    previousPeriod: String(i * 900),
    unit: "KRW",
  }));
  const payload = { corpCode: "00126380", year: "2023", reportCode: "11011", items };
  const truncated = truncateToolResultForLlm(payload, 4_000);
  assert.ok(truncated && typeof truncated === "object");
  const obj = truncated as { _truncated?: boolean; items?: unknown[]; itemsOmitted?: number };
  assert.equal(obj._truncated, true);
  assert.ok(Array.isArray(obj.items));
  assert.ok((obj.items?.length ?? 0) < items.length);
  assert.ok((obj.itemsOmitted ?? 0) > 0);
  assert.ok(JSON.stringify(truncated).length <= 4_100);
});

test("formatToolResultForLlm leaves small payloads unchanged", () => {
  const small = { count: 2, filings: [{ receiptNo: "20230101" }] };
  assert.equal(formatToolResultForLlm(small), JSON.stringify(small));
});

test("sync deadline and default call timeout constants", () => {
  assert.equal(SYNC_DEADLINE_MS, 110_000);
  assert.equal(SYNC_CALL_TIMEOUT_MS, 45_000);
});