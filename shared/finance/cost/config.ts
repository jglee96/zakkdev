import "server-only";

/** Legacy budget table configuration (FinanceBudget CDK stack). Not used by the agent runtime. */
export type BudgetConfig = {
  readonly dailyBudgetUsd: number;
  readonly tableName: string;
};

export class CostConfigurationError extends Error {
  constructor(message = "Cost configuration is invalid or missing") {
    super(message);
  }
}

const DEFAULT_DAILY_BUDGET_USD = 5.0;

function parsePositiveNumber(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) throw new CostConfigurationError(`Invalid positive number: ${value}`);
  return num;
}

export function getBudgetConfig(env: Partial<NodeJS.ProcessEnv> = process.env): BudgetConfig {
  const tableName = env.FINANCE_BUDGET_TABLE;
  if (!tableName || !/^[A-Za-z0-9_.-]{3,255}$/.test(tableName)) {
    throw new CostConfigurationError("FINANCE_BUDGET_TABLE is not configured");
  }

  const dailyBudgetUsd = parsePositiveNumber(env.FINANCE_DAILY_BUDGET_USD, DEFAULT_DAILY_BUDGET_USD);

  return { dailyBudgetUsd, tableName };
}

/** @deprecated Use getBudgetConfig. Kept for budget integration tests. */
export type CostConfig = BudgetConfig;

/** @deprecated Use getBudgetConfig. */
export function getCostConfig(env: Partial<NodeJS.ProcessEnv> = process.env): BudgetConfig {
  return getBudgetConfig(env);
}