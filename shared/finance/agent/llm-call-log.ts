import "server-only";

export type FinanceLlmCallLog = {
  runId: string;
  botId: string;
  ownerId: string;
  model: string;
  phase: "agent" | "finalize" | "repair";
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  outcome: "ok" | "timeout" | "error";
};

export function logFinanceLlmCall(entry: FinanceLlmCallLog): void {
  console.info("[finance/agent/llm]", JSON.stringify(entry));
}