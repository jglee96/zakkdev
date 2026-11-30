import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildLlmConversationHistory,
  LLM_HISTORY_MAX_MESSAGES,
} from "../../shared/finance/agent/conversation-llm";
import type { Message } from "../../shared/finance/agent/types";

function msg(partial: Partial<Message> & Pick<Message, "botId" | "role">): Message {
  return {
    id: "m1",
    ownerId: "owner-a",
    content: "hello",
    createdAt: 1,
    ...partial,
  };
}

test("buildLlmConversationHistory keeps only messages for expected botId", () => {
  const botA = "bot-a";
  const botB = "bot-b";
  const messages: Message[] = [
    msg({ botId: botA, role: "user", content: "A1" }),
    msg({ botId: botB, role: "user", content: "B leak" }),
    msg({ botId: botA, role: "assistant", content: "A2" }),
  ];

  const history = buildLlmConversationHistory(messages, botA);
  assert.equal(history.length, 2);
  assert.ok(history.every((h) => h.content !== "B leak"));
});

test("buildLlmConversationHistory caps message count", () => {
  const botId = "bot-x";
  const messages: Message[] = [];
  for (let i = 0; i < LLM_HISTORY_MAX_MESSAGES + 5; i++) {
    messages.push(msg({ botId, role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` }));
  }
  const history = buildLlmConversationHistory(messages, botId);
  assert.equal(history.length, LLM_HISTORY_MAX_MESSAGES);
  assert.equal(history[0]?.content, `m${5}`);
});

test("buildLlmConversationHistory truncates oversized tool payloads", () => {
  const botId = "bot-tool";
  const huge = "x".repeat(50_000);
  const messages = [msg({ botId, role: "tool", content: huge, toolCallId: "tc1" })];
  const history = buildLlmConversationHistory(messages, botId);
  assert.equal(history.length, 1);
  const content = String(history[0]?.content ?? "");
  assert.ok(content.length < huge.length);
  assert.match(content, /생략/);
});