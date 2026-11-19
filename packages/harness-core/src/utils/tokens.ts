import type { BaseMessage } from "@langchain/core/messages";

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // Mixed CJK / Latin approximation (~3.2 chars/token average)
  return Math.max(1, Math.ceil(text.length / 3.4));
}

export function estimateMessageTokens(message: BaseMessage): number {
  const content =
    typeof message.content === "string"
      ? message.content
      : JSON.stringify(message.content ?? "");
  const extra = message.additional_kwargs ? JSON.stringify(message.additional_kwargs) : "";
  return estimateTextTokens(content) + (extra.length > 2 ? estimateTextTokens(extra) : 0) + 6;
}

export function estimateMessagesTokens(messages: readonly BaseMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return content == null ? "" : String(content);
}
