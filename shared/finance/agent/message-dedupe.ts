import "server-only";
import type { Message } from "./types";

/** Drop repeated user rows with identical content for the same bot (retry / double persist). */
export function dedupePersistedMessages(messages: readonly Message[]): Message[] {
  const seenUser = new Set<string>();
  const out: Message[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      const key = `${message.botId}\0${(message.content ?? "").trim()}`;
      const content = (message.content ?? "").trim();
      if (content && seenUser.has(key)) {
        continue;
      }
      if (content) {
        seenUser.add(key);
      }
    }
    out.push(message);
  }

  return out;
}