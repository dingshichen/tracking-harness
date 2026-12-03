/**
 * 云端群聊消息点名与意图归属路由器。
 * 遵循「只在被点到、被交代、或有结果该送时说话，不对其它消息插话」准则。
 *
 * @author ding.shichen
 */

import { isCancelRoutineIntent } from "../middleware/bot-tools.js";

export interface RoutableBotCandidate {
  id: string;
  name: string;
  instructions?: string;
  activeRoutineHints?: string[];
}

export interface GroupMessageRouteInput {
  content: string;
  bots: RoutableBotCandidate[];
  humanNames?: string[];
  lastPromptingBotId?: string;
}

const PURE_CHATTER_RE =
  /^(收到|好的?|好嘞|行|没问题|明白|了解|谢谢|多谢|感谢|辛苦了?|赞|哈哈+|嗯+|哦+|噢+|ok|okay|thanks|thx|got it|\+1|[👌👍🙏🎉❤️.,!！?？~～\s])+$/i;

const ACTIONABLE_CUE_RE =
  /(帮我|帮忙|请|麻烦|查一下|看看|汇总|整理|统计|跟进|检查|安排|定时|提醒|发一下|生成|总结|分析|取消|停掉|停下|停止|到点|约定|为什么|怎么|多少|是否|能不能|可以吗|[?？])/i;

const ZH_STOP_BIGRAMS = new Set([
  "帮我",
  "一下",
  "我们",
  "你们",
  "这个",
  "那个",
  "今天",
  "明天",
  "现在",
  "负责",
  "处理",
  "相关",
  "可以",
  "怎么",
  "什么"
]);

function extractCandidateTokens(text: string): string[] {
  const out = new Set<string>();
  const latinMatches = text.match(/[a-zA-Z0-9_-]{2,}/g) ?? [];
  for (const token of latinMatches) {
    out.add(token.toLowerCase());
  }
  const zhChunks = text.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const chunk of zhChunks) {
    if (chunk.length <= 4) {
      if (!ZH_STOP_BIGRAMS.has(chunk)) out.add(chunk);
    }
    for (let i = 0; i <= chunk.length - 2; i += 1) {
      const bi = chunk.slice(i, i + 2);
      if (!ZH_STOP_BIGRAMS.has(bi)) {
        out.add(bi);
      }
    }
  }
  return Array.from(out);
}

/**
 * 解析群消息中的 `@名字` 提及与直呼职责匹配，返回本轮应当入收件箱唤醒的 Bot ID 列表。
 * @author ding.shichen
 */
export function routeGroupMessageToBots(input: GroupMessageRouteInput): string[] {
  const text = input.content.trim();
  if (!text || input.bots.length === 0) {
    return [];
  }

  const botsByLength = [...input.bots].sort((a, b) => b.name.length - a.name.length);
  const humanNamesByLength = [...(input.humanNames ?? [])]
    .map((n) => n.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  // 1. 显式 @ 点名扫描（按名字长度优先匹配，支持中文/空格边界）
  const mentionedBotIds = new Set<string>();
  let mentionedHumanCount = 0;

  let cursor = 0;
  while (cursor < text.length) {
    const atIdx = text.indexOf("@", cursor);
    if (atIdx < 0) break;
    const afterAt = text.slice(atIdx + 1);
    const afterLower = afterAt.toLowerCase();

    let matchedLen = 0;
    for (const bot of botsByLength) {
      const nameLower = bot.name.trim().toLowerCase();
      if (nameLower && afterLower.startsWith(nameLower)) {
        mentionedBotIds.add(bot.id);
        matchedLen = bot.name.trim().length;
        break;
      }
    }

    if (matchedLen === 0) {
      for (const humanName of humanNamesByLength) {
        const nameLower = humanName.toLowerCase();
        if (nameLower && afterLower.startsWith(nameLower)) {
          mentionedHumanCount += 1;
          matchedLen = humanName.length;
          break;
        }
      }
    }

    cursor = atIdx + 1 + Math.max(1, matchedLen);
  }

  if (mentionedBotIds.size > 0) {
    return input.bots.filter((b) => mentionedBotIds.has(b.id)).map((b) => b.id);
  }

  // 仅 @ 了其他人类成员而未 @ 任何 Bot 时，所有 Bot 保持沉默绝不插话
  if (mentionedHumanCount > 0) {
    return [];
  }

  // 2. 未加 @ 但直呼某个 Bot 名字（如“周报助手，帮我整理本周进展”）
  const textLower = text.toLowerCase();
  const namedBots = input.bots.filter((bot) => {
    const name = bot.name.trim().toLowerCase();
    return name.length >= 2 && textLower.includes(name);
  });
  if (namedBots.length > 0) {
    return namedBots.map((b) => b.id);
  }

  // 3. 过滤日常纯寒暄或人与人短应答
  if (PURE_CHATTER_RE.test(text)) {
    return [];
  }

  // 4. 未点名时的克制意图匹配（支持口头取消定时/跟进或答复上一轮确认追问）
  const hasAnyActiveRoutines = input.bots.some(
    (bot) => (bot.activeRoutineHints?.length ?? 0) > 0
  );
  const cancelIntent = isCancelRoutineIntent(text, hasAnyActiveRoutines);

  if (!ACTIONABLE_CUE_RE.test(text) && !cancelIntent) {
    if (
      input.lastPromptingBotId &&
      input.bots.some((bot) => bot.id === input.lastPromptingBotId)
    ) {
      return [input.lastPromptingBotId];
    }
    return [];
  }

  if (input.bots.length === 1) {
    return [input.bots[0]!.id];
  }

  // 多 Bot 群未点名时：仅当职责关键词或活跃约定线索明确唯一命中某一个 Bot 时唤醒，否则保持安静避免抢话
  const msgTokens = extractCandidateTokens(text);
  const scored = input.bots.map((bot) => {
    const profileTokens = extractCandidateTokens(
      `${bot.name} ${bot.instructions ?? ""} ${(bot.activeRoutineHints ?? []).join(" ")}`
    );
    let score = 0;
    for (const token of msgTokens) {
      if (profileTokens.some((pt) => pt.includes(token) || token.includes(pt))) {
        score += 1;
      }
    }
    return { id: bot.id, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];
  if (best && best.score >= 1 && best.score > (second?.score ?? 0)) {
    return [best.id];
  }

  if (cancelIntent) {
    const botsWithRoutines = input.bots.filter(
      (bot) => (bot.activeRoutineHints?.length ?? 0) > 0
    );
    if (botsWithRoutines.length === 1) {
      return [botsWithRoutines[0]!.id];
    }
  }

  if (
    input.lastPromptingBotId &&
    input.bots.some((bot) => bot.id === input.lastPromptingBotId)
  ) {
    return [input.lastPromptingBotId];
  }

  return [];
}
