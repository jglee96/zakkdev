import "server-only";
import type { Bot } from "./types";
import type { AgentRuntimeConfig } from "./runtime";
import { KR_STOCK_TOOLS } from "./templates";

const MAIN_SYNC_KR_TOOLS: readonly string[] = [
  "resolve_company",
  "search_dart_filings",
  "get_filing_detail",
  "get_financials",
  "find_relevant_theses",
];

/** Tools exposed to the model for this run (sync chat drops invoke_bot, main gains KR tools). */
export function getEffectiveAllowedTools(
  bot: Bot,
  runtime: AgentRuntimeConfig,
): string[] {
  let tools = [...bot.allowedTools];

  if (runtime.allowNestedAgentRuns === false) {
    tools = tools.filter((name) => name !== "invoke_bot");
    if (bot.template === "main") {
      const merged = new Set([...tools, ...MAIN_SYNC_KR_TOOLS]);
      return [...merged];
    }
  }

  if (bot.template === "kr-stock") {
    const merged = new Set([...tools, ...KR_STOCK_TOOLS]);
    return [...merged];
  }

  return tools;
}