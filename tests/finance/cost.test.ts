import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CostConfigurationError,
  getBudgetConfig,
  getCostConfig,
} from "../../shared/finance/cost/config";
import {
  createUsageTracker,
  recordAgentCall,
  recordAgentStep,
  readReportedCostUsd,
} from "../../shared/finance/agent/usage-tracker";

test("getBudgetConfig validates table name and daily budget", () => {
  assert.throws(() => getBudgetConfig({}), CostConfigurationError);
  assert.throws(() => getBudgetConfig({ FINANCE_BUDGET_TABLE: "" }), CostConfigurationError);
  assert.throws(() => getBudgetConfig({ FINANCE_BUDGET_TABLE: "ab" }), CostConfigurationError);
  assert.throws(() => getBudgetConfig({ FINANCE_BUDGET_TABLE: "invalid/table" }), CostConfigurationError);

  const config = getBudgetConfig({ FINANCE_BUDGET_TABLE: "TestBudgetTable" });
  assert.equal(config.tableName, "TestBudgetTable");
  assert.equal(config.dailyBudgetUsd, 5.0);

  const custom = getBudgetConfig({
    FINANCE_BUDGET_TABLE: "TestBudgetTable",
    FINANCE_DAILY_BUDGET_USD: "12.5",
  });
  assert.equal(custom.dailyBudgetUsd, 12.5);

  assert.throws(
    () => getBudgetConfig({ FINANCE_BUDGET_TABLE: "T", FINANCE_DAILY_BUDGET_USD: "NaN" }),
    CostConfigurationError,
  );
});

test("getCostConfig is an alias for getBudgetConfig", () => {
  const config = getCostConfig({ FINANCE_BUDGET_TABLE: "AliasTable" });
  assert.equal(config.tableName, "AliasTable");
});

test("usage tracker aggregates steps, calls, tokens, and optional reported cost", () => {
  let tracker = createUsageTracker("run-1", "owner-1");
  tracker = recordAgentStep(tracker);
  tracker = recordAgentCall(tracker, 100, 50);
  tracker = recordAgentCall(tracker, 200, 80, 0.0025);

  assert.equal(tracker.usage.steps, 1);
  assert.equal(tracker.usage.calls, 2);
  assert.equal(tracker.usage.inputTokens, 300);
  assert.equal(tracker.usage.outputTokens, 130);
  assert.equal(tracker.usage.costUsd, 0.0025);
});

test("readReportedCostUsd reads OpenRouter-style usage fields", () => {
  assert.equal(readReportedCostUsd({ usage: { total_cost: 0.01 } }), 0.01);
  assert.equal(readReportedCostUsd({ usage: { cost: 0.005 } }), 0.005);
  assert.equal(readReportedCostUsd({ usage: { prompt_tokens: 1 } }), 0);
});