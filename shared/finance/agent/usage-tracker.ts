import "server-only";

export type AgentRunUsage = {
  steps: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Informational only (e.g. from provider); never enforced. */
  costUsd: number;
};

export type UsageTracker = {
  readonly runId: string;
  readonly ownerId: string;
  usage: AgentRunUsage;
};

export function createUsageTracker(runId: string, ownerId: string): UsageTracker {
  return {
    runId,
    ownerId,
    usage: {
      steps: 0,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
  };
}

export function recordAgentStep(tracker: UsageTracker): UsageTracker {
  return {
    ...tracker,
    usage: { ...tracker.usage, steps: tracker.usage.steps + 1 },
  };
}

export function recordAgentCall(
  tracker: UsageTracker,
  inputTokens: number,
  outputTokens: number,
  reportedCostUsd = 0,
): UsageTracker {
  const safeCost =
    Number.isFinite(reportedCostUsd) && reportedCostUsd > 0 ? reportedCostUsd : 0;
  return {
    ...tracker,
    usage: {
      ...tracker.usage,
      calls: tracker.usage.calls + 1,
      inputTokens: tracker.usage.inputTokens + inputTokens,
      outputTokens: tracker.usage.outputTokens + outputTokens,
      costUsd: tracker.usage.costUsd + safeCost,
    },
  };
}

/** Extract optional provider-reported cost from OpenRouter-style completion payloads. */
export function readReportedCostUsd(completion: unknown): number {
  if (!completion || typeof completion !== "object") {
    return 0;
  }
  const usage = (completion as { usage?: Record<string, unknown> }).usage;
  if (!usage || typeof usage !== "object") {
    return 0;
  }
  for (const key of ["total_cost", "cost"]) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return 0;
}