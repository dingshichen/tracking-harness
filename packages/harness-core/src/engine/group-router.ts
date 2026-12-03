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

export interface ExplicitAddressResult {
  mentionedBotIds: string[];
  mentionedHumanCount: number;
  namedBotIds: string[];
}

const STOP_QUESTION_OR_NON_STOP_RE =
  /([?？]|记住|记一下|以后|默认|一律|统一|约定|规则|别忘|不要忘|偏好|习惯|查一下|帮我查|看看|统计|汇总|整理|分析|生成|总结|为什么|怎么|如何|多少|是否|每天|每周|每月|\d+\s*分钟后|半小时后|过一阵再看)/i;

const STOP_DIRECTIVE_RE =
  /^(?:(?:好的|好|行|请|麻烦|帮我|先把?|把)?\s*(?:这件事|这事|这个|那件事|那个|当前|手头(?:上)?|正在(?:做|办|处理|查|跑|改|发|执行)的?(?:事|事情|任务)?|它|这轮|刚才那个|刚才那事)?\s*(?:先)?(?:停一下|停下|停下来|暂停一下|暂停|停一停|停止(?:当前)?(?:任务|处理|执行|工作|吧|一下)?|别做了|先别做了|不用做了|先不用做了|不要做了|先不要做了|先别继续了|别继续了|别再做了|先别(?:查|跑|改|写|发|执行|处理|弄)了|不要(?:再)?(?:查|跑|改|写|发|执行|处理)了|取消(?:吧|这个|当前|任务|执行)?|先取消|撤回(?:吧|这个任务)?|叫停(?:吧|这个任务)?|中止(?:吧|当前|任务|执行)?|终止(?:吧|当前|任务|执行)?|算了(?:[，,\s]*(?:先)?(?:别做了|不用做了|停一下|停下|不做了))?|不做了|stop(?:\s+(?:this|it|that|now|please|working|running))?|cancel(?:\s+(?:this|it|that|now|please))?|abort(?:\s+(?:this|it|that|now|please))?))\s*[!！.。~～,，]*$/i;

const STOP_CONTAINS_RE =
  /(?:^|[，,\s])(?:先停一下|停一下|停下来|停止(?:当前)?(?:任务|处理|执行)|(?:这件事|这事|这个任务)?(?:先)?别做了|不用做了|先别(?:查|跑|改|写|发|执行|处理)了|算了(?:[，,\s]*(?:先)?(?:别做了|不用做了|停一下|停下))|叫停(?:当前)?(?:任务|这件事)?|中止(?:当前)?(?:任务|处理)|取消(?:这个|当前)?任务)(?:$|[!！.。~～，,\s])/i;

/**
 * 判断用户输入是否为“叫停 Bot 正在办理的事情”的口头指令。
 * 严格排除问句、记忆交代、定时任务约定与正常业务请求，避免误触发取消。
 * @author ding.shichen
 */
export function isBotStopDirective(text: string, botNames: readonly string[] = []): boolean {
  let normalized = text.trim();
  if (!normalized) return false;

  const sortedNames = [...botNames]
    .map((n) => n.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  // 剥离开头/任意位置的 @BotName 与句首直呼称谓
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of sortedNames) {
      const lowerName = name.toLowerCase();
      const idx = normalized.toLowerCase().indexOf(`@${lowerName}`);
      if (idx >= 0) {
        normalized = `${normalized.slice(0, idx)} ${normalized.slice(idx + 1 + name.length)}`.trim();
        changed = true;
        break;
      }
    }
  }
  for (const name of sortedNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const prefixRe = new RegExp(`^${escaped}[\\s,，:：]+`, "i");
    if (prefixRe.test(normalized)) {
      normalized = normalized.replace(prefixRe, "").trim();
      break;
    }
  }

  // 剥离通用的未匹配 @ 前缀词块（如单聊误打 @）时仅清除孤立 @ 符号
  normalized = normalized.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 40) {
    return false;
  }
  if (STOP_QUESTION_OR_NON_STOP_RE.test(normalized)) {
    return false;
  }
  return STOP_DIRECTIVE_RE.test(normalized) || STOP_CONTAINS_RE.test(normalized);
}

/**
 * 解析群消息中显式 `@点名` 或句内直呼名字的 Bot 与人类成员。
 * @author ding.shichen
 */
export function extractExplicitlyAddressedBots(
  input: GroupMessageRouteInput
): ExplicitAddressResult {
  const text = input.content.trim();
  if (!text || input.bots.length === 0) {
    return { mentionedBotIds: [], mentionedHumanCount: 0, namedBotIds: [] };
  }

  const botsByLength = [...input.bots].sort((a, b) => b.name.length - a.name.length);
  const humanNamesByLength = [...(input.humanNames ?? [])]
    .map((n) => n.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const mentionedBotSet = new Set<string>();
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
        mentionedBotSet.add(bot.id);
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

  const textLower = text.toLowerCase();
  const namedBotIds = input.bots
    .filter((bot) => {
      const name = bot.name.trim().toLowerCase();
      return name.length >= 2 && textLower.includes(name);
    })
    .map((b) => b.id);

  return {
    mentionedBotIds: input.bots.filter((b) => mentionedBotSet.has(b.id)).map((b) => b.id),
    mentionedHumanCount,
    namedBotIds
  };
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

  const addressed = extractExplicitlyAddressedBots(input);

  // 1. 显式 @ 点名扫描（按名字长度优先匹配，支持中文/空格边界）
  if (addressed.mentionedBotIds.length > 0) {
    return addressed.mentionedBotIds;
  }

  // 仅 @ 了其他人类成员而未 @ 任何 Bot 时，所有 Bot 保持沉默绝不插话
  if (addressed.mentionedHumanCount > 0) {
    return [];
  }

  // 2. 未加 @ 但直呼某个 Bot 名字（如“周报助手，帮我整理本周进展”）
  if (addressed.namedBotIds.length > 0) {
    return addressed.namedBotIds;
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
