import assert from "node:assert/strict";
import { test } from "node:test";
import { getEffectiveAllowedTools } from "../../shared/finance/agent/effective-tools";
import type { Bot } from "../../shared/finance/agent/types";

const baseBot = (partial: Partial<Bot>): Bot => ({
  id: "b1",
  ownerId: "o1",
  template: "main",
  name: "Main",
  instructions: "",
  allowedTools: [
    "create_bot",
    "list_bots",
    "invoke_bot",
    "list_reports",
  ],
  status: "active",
  createdAt: 1,
  updatedAt: 1,
  ...partial,
});

test("sync chat main bot drops invoke_bot and gains KR tools", () => {
  const tools = getEffectiveAllowedTools(baseBot({}), { allowNestedAgentRuns: false } as never);
  assert.ok(!tools.includes("invoke_bot"));
  assert.ok(tools.includes("resolve_company"));
  assert.ok(tools.includes("search_dart_filings"));
  assert.ok(tools.includes("get_financials"));
});

test("worker-style runtime keeps invoke_bot on main", () => {
  const tools = getEffectiveAllowedTools(baseBot({}), {} as never);
  assert.ok(tools.includes("invoke_bot"));
  assert.ok(!tools.includes("resolve_company"));
});