function escapeMentionRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 群聊 @所有人 的规范化名称常量。
 * @author ding.shichen
 */
export const MENTION_ALL_NAME = "所有人";

/**
 * 从聊天文本中解析被显式 @ 点名的成员名称（全小写归一化集合，包含 `"所有人"`）。
 * - 先按长度降序匹配最长成员名，再校验前置非邮箱局部字符与词尾空白/标点/中文边界，避免邮箱和前缀重叠误匹配；
 * - 当群成员中不存在名为 `"all"`（忽略大小写）的成员时，将独立 `@all` 同步归一化为 `"所有人"`。
 * @author ding.shichen
 */
export function extractMentionedNames(
  content: string,
  participantNames: readonly string[]
): Set<string> {
  if (!content.includes("@")) return new Set();
  const normalizedParticipants = participantNames.map((name) => name.trim()).filter(Boolean);
  const hasLiteralAllParticipant = normalizedParticipants.some(
    (name) => name.toLowerCase() === "all"
  );
  const names = [
    ...new Set([
      ...normalizedParticipants,
      MENTION_ALL_NAME,
      ...(hasLiteralAllParticipant ? [] : ["all"])
    ])
  ];
  const alternatives = names.sort((a, b) => b.length - a.length).map(escapeMentionRegex).join("|");
  if (!alternatives) return new Set();
  const mentions = new Set<string>();
  for (const match of content.matchAll(new RegExp(`@(${alternatives})`, "gi"))) {
    if (match.index > 0 && /[a-z0-9._+-]/i.test(content[match.index - 1]!)) {
      continue;
    }
    const rawName = match[1]!.toLowerCase();
    const tail = content.slice(match.index + match[0].length);
    if (
      /^(?:$|[\s,，、。！？!?:：;；~～)）\]】”’」』》…—@])/.test(tail) ||
      /^\p{Script=Han}/u.test(tail)
    ) {
      mentions.add(!hasLiteralAllParticipant && rawName === "all" ? MENTION_ALL_NAME : rawName);
    }
  }
  return mentions;
}
