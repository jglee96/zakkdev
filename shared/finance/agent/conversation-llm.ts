import "server-only";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Message } from "./types";
import { TOOL_RESULT_MAX_JSON_CHARS } from "./tool-result-payload";

export const LLM_HISTORY_MAX_MESSAGES = 10;
const LLM_TOOL_CONTENT_MAX_CHARS = 2_000;

function truncateForLlm(content: string | null, maxChars: number): string | null {
  if (content === null) {
    return null;
  }
  if (content.length <= maxChars) {
    return content;
  }
  return `${content.slice(0, maxChars)}\n…(이전 도구 출력 일부 생략)`;
}

/** Per-bot history for the model: bounded size, truncated tool payloads. */
export function buildLlmConversationHistory(
  messages: readonly Message[],
  expectedBotId: string,
  maxMessages = LLM_HISTORY_MAX_MESSAGES,
): ChatCompletionMessageParam[] {
  const scoped = messages.filter((m) => m.botId === expectedBotId);
  const tail = scoped.slice(-maxMessages);

  const out: ChatCompletionMessageParam[] = [];

  for (const msg of tail) {
    if (msg.role === "tool" && msg.toolCallId) {
      const toolContent =
        truncateForLlm(
          msg.content,
          Math.min(LLM_TOOL_CONTENT_MAX_CHARS, TOOL_RESULT_MAX_JSON_CHARS),
        ) ?? "";
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: toolContent,
      });
      continue;
    }

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: msg.content,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
      continue;
    }

    out.push({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: msg.content ?? "",
    });
  }

  return out;
}