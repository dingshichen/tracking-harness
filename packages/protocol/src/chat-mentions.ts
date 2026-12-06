function escapeMentionRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 从聊天文本中解析被显式 @ 点名的成员名称（全小写归一化集合，包含 `"所有人"`）。
 * 先按长度降序匹配最长成员名，再校分词尾空白、标点或中文字符边界，避免前缀重叠误匹配。
 * @author ding.shichen
 */
export function extractMentionedNames(
  content: string,
  participantNames: readonly string[]
): Set<string> {
  if (!content.includes("@")) return new Set();
  const names = [
    ...new Set([...participantNames, "所有人"].map((name) => name.trim()).filter(Boolean))
  ];
  const alternatives = names.sort((a, b) => b.length - a.length).map(escapeMentionRegex).join("|");
  if (!alternatives) return new Set();
  const mentions = new Set<string>();
  for (const match of content.matchAll(new RegExp(`@(${alternatives})`, "gi"))) {
    const name = match[1]!.toLowerCase();
    const tail = content.slice(match.index + match[0].length);
    if (
      /^(?:$|[\s,，。！？!?:：;；)）\]】])/.test(tail) ||
      (name !== "所有人" && /^\p{Script=Han}/u.test(tail))
    ) {
      mentions.add(name);
    }
  }
  return mentions;
}
