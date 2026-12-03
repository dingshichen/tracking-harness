import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { z } from "zod";
import {
  validateCronExpression,
  type ActiveBotRoutineSummary,
  type ScheduledBotRoutineSpec
} from "@tracking-harness/protocol";

/**
 * 云端 Bot 专用工具集与静默回复判定：
 * 1. `request_bot_decision`：生成仅含「批准内容 + 关键后果」的非阻塞拍板短卡片并挂起当前调用；
 * 2. `schedule_bot_routine`：承接对话中口头约定的到点办事或稍后跟进，落入现有例行任务；
 * 3. `cancel_bot_routine`：在原对话里承接取消/停下口头约定的定时或跟进；
 * 4. `NO_REPLY`：后台巡检无新进展或群内无需插话时保持安静。
 *
 * @author ding.shichen
 */

export const BOT_SILENT_REPLY_TOKEN = "NO_REPLY";

export interface BotDecisionInterruptPayload {
  kind: "bot_decision";
  actionSummary: string;
  consequence: string;
}

export interface BotDecisionResumePayload {
  decisionId: string;
  resolution: "approved" | "rejected";
}

const RequestBotDecisionInputSchema = z.object({
  actionSummary: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .describe("一句简明中文写清需要用户拍板批准的具体动作，不写机制说明"),
  consequence: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .describe("一句简明中文写清批准执行后的关键影响或后果")
});

const ScheduleBotRoutineInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe("简短中文任务名称，例如「每日早报检查」或「30分钟后跟进构建」"),
  prompt: z
    .string()
    .trim()
    .min(1)
    .describe("到点唤醒后要执行的具体检查或跟进指令"),
  scheduleCron: z
    .string()
    .trim()
    .optional()
    .describe("周期性任务使用的标准 5 段式 Cron 表达式，例如每天早上 9 点为 '0 9 * * *'"),
  delayMinutes: z
    .number()
    .positive()
    .max(43200)
    .optional()
    .describe("单次稍后跟进距现在的分钟数，例如半小时后再看一眼传 30"),
  runAt: z
    .string()
    .trim()
    .optional()
    .describe("单次指定时间执行的 ISO-8601 时间字符串")
});

const CancelBotRoutineInputSchema = z.object({
  routineId: z
    .string()
    .trim()
    .optional()
    .describe("明确对应当前对话中某条待执行约定的 ID；多条不确定时不要猜测"),
  targetHint: z
    .string()
    .trim()
    .optional()
    .describe("用户在对话里提到的目标描述（如「每天9点那个」「构建检查」），用于精准匹配"),
  cancelAll: z
    .boolean()
    .optional()
    .describe("仅当用户明确要求取消全部/所有待执行约定时才传 true")
});

const CANCEL_ROUTINE_VERBS_RE =
  /(取消|不用跟进了?|别跟进了?|不要跟进了?|不用再|别再|不再(?:提醒|跟进|检查|执行|做了)|停掉|停下|停止|撤掉|作废|算了)/i;
const CANCEL_ROUTINE_NOUNS_RE =
  /(跟进|定时|提醒|约定|安排|到点|例行|巡检|检查|每日|每天|每周|每月|分钟后|半小时|过一阵|稍后|这条|那条|这个|那个|它)/i;
const CANCEL_ALL_RE =
  /(全部取消|都取消|全取消|都不用跟进了?|都别跟进了?|都停掉|全部停掉|所有.*?(?:取消|停掉|停止|不用跟进))/i;
const CANCEL_SHORT_EXPLICIT_RE = /^(?:先)?(?:取消|停掉|停下|算了)(?:吧|啦|了)?[!！。.\s]*$/i;
const CANCEL_NON_ROUTINE_GUARD_RE = /(?:记住以后|不要用|别再用|取消订单|取消订阅邮件|帮我查一下)/i;

const CANCEL_HINT_STOP_BIGRAMS = new Set([
  "取消",
  "不用",
  "别再",
  "不要",
  "停掉",
  "停下",
  "停止",
  "撤掉",
  "作废",
  "算了",
  "这个",
  "那个",
  "这条",
  "那条",
  "件事",
  "事情",
  "先取",
  "把这",
  "把那",
  "一下",
  "吧先",
  "进吧",
  "跟进",
  "安排",
  "约定",
  "到点",
  "事先"
]);

/**
 * 判断用户消息是否在表达「取消/停下口头约定的定时或跟进」。
 * @author ding.shichen
 */
export function isCancelRoutineIntent(text: string, hasActiveRoutines = false): boolean {
  const cleaned = text.replace(/\[[^\]]+\]:\s*/g, "").trim();
  if (!cleaned) return false;
  if (cleaned.toLowerCase().includes("[cancel-routine]")) {
    return true;
  }
  if (CANCEL_NON_ROUTINE_GUARD_RE.test(cleaned)) {
    return false;
  }
  if (CANCEL_ALL_RE.test(cleaned)) {
    return true;
  }
  if (hasActiveRoutines && CANCEL_SHORT_EXPLICIT_RE.test(cleaned)) {
    return true;
  }
  if (
    /^(?:不用跟进了|别跟进了|不要跟进了|不用再跟进了|别再跟进了|先不用跟进了|这个到点的事先取消|这条约定先取消)[!！。.\s]*$/i.test(
      cleaned
    )
  ) {
    return true;
  }
  return CANCEL_ROUTINE_VERBS_RE.test(cleaned) && CANCEL_ROUTINE_NOUNS_RE.test(cleaned);
}

/**
 * 判断用户消息是否明确要求取消当前对话里的全部待执行约定。
 * @author ding.shichen
 */
export function isCancelAllRoutineIntent(text: string): boolean {
  const cleaned = text.replace(/\[[^\]]+\]:\s*/g, "").trim();
  return CANCEL_ALL_RE.test(cleaned);
}

function extractHourHint(text: string): number | null {
  const match = text.match(/(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*点/);
  if (!match) return null;
  let hour = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const period = match[1];
  if ((period === "下午" || period === "晚上") && hour >= 1 && hour <= 11) {
    hour += 12;
  }
  return hour;
}

function extractMatchTokens(text: string): string[] {
  const out = new Set<string>();
  const latinMatches = text.match(/[a-zA-Z0-9_-]{2,}/g) ?? [];
  for (const token of latinMatches) {
    out.add(token.toLowerCase());
  }
  const zhChunks = text.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const chunk of zhChunks) {
    if (chunk.length <= 4 && !CANCEL_HINT_STOP_BIGRAMS.has(chunk)) {
      out.add(chunk);
    }
    for (let i = 0; i <= chunk.length - 2; i += 1) {
      const bi = chunk.slice(i, i + 2);
      if (!CANCEL_HINT_STOP_BIGRAMS.has(bi)) {
        out.add(bi);
      }
    }
  }
  return Array.from(out);
}

function parseCronHour(cron?: string): number | null {
  if (!cron) return null;
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const hour = Number(parts[1]);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

/**
 * 根据用户在对话中的指代线索，从当前活跃的 Bot 口头约定中精准匹配目标条目。
 * 仅在唯一高分或序数明确时返回结果；存在歧义或匹配不上时返回 `ambiguous: true`，避免误删。
 * @author ding.shichen
 */
export function matchActiveBotRoutines(
  routines: ActiveBotRoutineSummary[],
  hint: string
): { matched: ActiveBotRoutineSummary[]; ambiguous: boolean } {
  if (routines.length === 0) {
    return { matched: [], ambiguous: false };
  }
  if (routines.length === 1) {
    return { matched: [routines[0]!], ambiguous: false };
  }

  const cleanedHint = hint.replace(/\[[^\]]+\]/g, "").trim();
  if (!cleanedHint) {
    return { matched: [], ambiguous: true };
  }

  if (/(?:第[一1]条?|最早一条?)/.test(cleanedHint) && routines[0]) {
    return { matched: [routines[0]], ambiguous: false };
  }
  if (/(?:第[二2]条?)/.test(cleanedHint) && routines[1]) {
    return { matched: [routines[1]], ambiguous: false };
  }
  if (/(?:第[三3]条?)/.test(cleanedHint) && routines[2]) {
    return { matched: [routines[2]], ambiguous: false };
  }
  if (/(?:最后一条?|最新一条?|刚才那条?|刚刚那条?)/.test(cleanedHint)) {
    return { matched: [routines[routines.length - 1]!], ambiguous: false };
  }

  const hintHour = extractHourHint(cleanedHint);
  const asksPeriodic = /(?:每天|每周|每月|周期|定期)/.test(cleanedHint);
  const asksOneShot = /(?:稍后|过一阵|分钟后|半小时|单次|一次性)/.test(cleanedHint);
  const hintTokens = extractMatchTokens(cleanedHint);

  const scored = routines.map((routine) => {
    let score = 0;
    const targetText = `${routine.name} ${routine.prompt}`.toLowerCase();
    const cronHour = parseCronHour(routine.scheduleCron);

    if (hintHour !== null) {
      if (cronHour === hintHour) {
        score += 5;
      } else if (
        targetText.includes(`${hintHour}:`) ||
        targetText.includes(`${hintHour}点`) ||
        targetText.includes(`${hintHour} 点`)
      ) {
        score += 5;
      }
    }

    if (asksPeriodic && routine.scheduleCron) {
      score += 2;
    }
    if (asksOneShot && routine.oneShot) {
      score += 2;
    }

    const delayMinMatch = cleanedHint.match(/(\d+)\s*分钟后/);
    if (delayMinMatch && targetText.includes(`${delayMinMatch[1]}分钟`)) {
      score += 4;
    }

    for (const token of hintTokens) {
      if (targetText.includes(token.toLowerCase())) {
        score += 3;
      }
    }

    return { routine, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];
  if (best && best.score > 0 && best.score > (second?.score ?? 0)) {
    return { matched: [best.routine], ambiguous: false };
  }

  return { matched: [], ambiguous: true };
}

function summarizeCandidateLabel(
  candidate: Pick<ActiveBotRoutineSummary, "name" | "prompt">,
  hasDuplicateName: boolean
): string {
  const cleanName = candidate.name.trim();
  if (!hasDuplicateName) {
    return `「${cleanName}」`;
  }
  const cleanPrompt = candidate.prompt.replace(/\s+/g, " ").trim().slice(0, 18);
  return cleanPrompt ? `「${cleanName}（${cleanPrompt}）」` : `「${cleanName}」`;
}

/**
 * 格式化简短克制的中文确认短问（绝不展示内部 ID、Cron 表达式、长表或机制说明）。
 * @author ding.shichen
 */
export function formatActiveRoutineCandidatesPrompt(
  candidates: Array<Pick<ActiveBotRoutineSummary, "name" | "prompt">>
): string {
  if (candidates.length === 0) {
    return "当前对话里没有待执行的定时或跟进约定。";
  }
  if (candidates.length === 1) {
    return `你是要取消「${candidates[0]!.name}」这条约定吗？`;
  }
  const nameCounts = new Map<string, number>();
  for (const item of candidates) {
    const k = item.name.trim();
    nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
  }
  const visible = candidates.slice(0, 4);
  const labels = visible.map((c) =>
    summarizeCandidateLabel(c, (nameCounts.get(c.name.trim()) ?? 0) > 1)
  );
  if (labels.length === 2) {
    return `你想取消哪一条，是${labels[0]}还是${labels[1]}？`;
  }
  const head = labels.slice(0, -1).join("、");
  const tail = labels[labels.length - 1]!;
  return candidates.length > visible.length
    ? `你想取消哪一条，是${head}、${tail}，还是其它约定？`
    : `你想取消哪一条，是${head}还是${tail}？`;
}

/**
 * 判断 Bot 的回复是否属于“无事保持安静”的静默标记。
 * @author ding.shichen
 */
export function isSilentBotReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return (
    trimmed === BOT_SILENT_REPLY_TOKEN ||
    trimmed === `[${BOT_SILENT_REPLY_TOKEN}]` ||
    trimmed === `<${BOT_SILENT_REPLY_TOKEN}>`
  );
}

function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * 创建绑定到当次云端 Bot 调用上下文的原生工具列表。
 * @author ding.shichen
 */
export function createCloudBotTools(
  collector: {
    scheduledRoutines: ScheduledBotRoutineSpec[];
    cancelledRoutineIds: string[];
    activeRoutines: ActiveBotRoutineSummary[];
  },
  signal?: AbortSignal
) {
  const requestBotDecisionTool = tool(
    async (input) => {
      if (signal?.aborted) {
        throw makeAbortError();
      }
      const payload: BotDecisionInterruptPayload = {
        kind: "bot_decision",
        actionSummary: input.actionSummary,
        consequence: input.consequence
      };
      const resumed = interrupt(payload) as BotDecisionResumePayload | string | undefined;
      if (signal?.aborted) {
        throw makeAbortError();
      }
      const resolution =
        typeof resumed === "object" && resumed !== null && "resolution" in resumed
          ? resumed.resolution
          : resumed === "approved"
            ? "approved"
            : "rejected";
      return JSON.stringify({
        status: resolution,
        message:
          resolution === "approved"
            ? "用户已同意，请继续完成该事项并简洁告知结果。"
            : "用户已拒绝该操作，请停止执行该动作并简短回应。"
      });
    },
    {
      name: "request_bot_decision",
      description:
        "当操作具有不可逆影响、对外发送或需要人拍板决定时调用。出一张只写清要批准什么和关键后果的短卡片等待同意或拒绝。",
      schema: RequestBotDecisionInputSchema
    }
  );

  const scheduleBotRoutineTool = tool(
    async (input) => {
      if (signal?.aborted) {
        throw makeAbortError();
      }
      const cron = input.scheduleCron?.trim() || undefined;
      if (cron) {
        const check = validateCronExpression(cron);
        if (!check.valid) {
          return JSON.stringify({
            ok: false,
            error: `无效的 Cron 表达式：${check.error ?? cron}`
          });
        }
      }
      let runAt = input.runAt?.trim() || undefined;
      if (!cron && !runAt && input.delayMinutes) {
        runAt = new Date(Date.now() + Math.round(input.delayMinutes * 60_000)).toISOString();
      }
      if (!cron && !runAt) {
        return JSON.stringify({
          ok: false,
          error: "请提供 scheduleCron（周期定时）或 delayMinutes / runAt（单次定时跟进）。"
        });
      }

      const spec: ScheduledBotRoutineSpec = {
        name: input.name.trim(),
        prompt: input.prompt.trim(),
        ...(cron ? { scheduleCron: cron } : {}),
        ...(runAt ? { runAt } : {}),
        ...(input.delayMinutes ? { delayMinutes: input.delayMinutes } : {}),
        oneShot: !cron
      };
      collector.scheduledRoutines.push(spec);
      return JSON.stringify({
        ok: true,
        scheduled: spec,
        guidance: "已进入例行任务。只用一句简短自然的中文答应用户即可，不要罗列技术参数。"
      });
    },
    {
      name: "schedule_bot_routine",
      description:
        "当用户在对话中口头约定「到点做某事」（周期或指定时间）或「过一阵再看一眼 / 稍后跟进」时调用，将约定写入现有例行任务。",
      schema: ScheduleBotRoutineInputSchema
    }
  );

  const cancelBotRoutineTool = tool(
    async (input) => {
      if (signal?.aborted) {
        throw makeAbortError();
      }
      const remaining = collector.activeRoutines.filter(
        (r) => !collector.cancelledRoutineIds.includes(r.id)
      );
      if (collector.activeRoutines.length === 0 || remaining.length === 0) {
        return JSON.stringify({
          ok: false,
          reason: "empty",
          error: "当前对话里没有待执行的定时或跟进约定。"
        });
      }

      if (input.cancelAll) {
        const idsToCancel = remaining.map((r) => r.id);
        for (const id of idsToCancel) {
          if (!collector.cancelledRoutineIds.includes(id)) {
            collector.cancelledRoutineIds.push(id);
          }
        }
        return JSON.stringify({
          ok: true,
          cancelled: remaining.map((r) => ({ id: r.id, name: r.name })),
          guidance: "已取消这些约定。只用一句简短自然的中文确认即可，不要列清单或机制说明。"
        });
      }

      const explicitId = input.routineId?.trim();
      if (explicitId) {
        const hit = remaining.find((r) => r.id === explicitId);
        if (hit) {
          collector.cancelledRoutineIds.push(hit.id);
          return JSON.stringify({
            ok: true,
            cancelled: [{ id: hit.id, name: hit.name }],
            guidance: "已取消该约定。只用一句简短自然的中文确认即可，不要列清单或机制说明。"
          });
        }
        const alreadyCancelled = collector.activeRoutines.find(
          (r) => r.id === explicitId && collector.cancelledRoutineIds.includes(r.id)
        );
        if (alreadyCancelled) {
          return JSON.stringify({
            ok: true,
            cancelled: [{ id: alreadyCancelled.id, name: alreadyCancelled.name }],
            guidance: "已取消该约定。只用一句简短自然的中文确认即可。"
          });
        }
        return JSON.stringify({
          ok: false,
          reason: "not_found",
          error: "未找到对应的待执行约定，可能已结束或已被取消。"
        });
      }

      if (remaining.length === 1) {
        const target = remaining[0]!;
        collector.cancelledRoutineIds.push(target.id);
        return JSON.stringify({
          ok: true,
          cancelled: [{ id: target.id, name: target.name }],
          guidance: "已取消该约定。只用一句简短自然的中文确认即可，不要列清单或机制说明。"
        });
      }

      const matchRes = matchActiveBotRoutines(remaining, input.targetHint ?? "");
      if (matchRes.matched.length === 1) {
        const target = matchRes.matched[0]!;
        collector.cancelledRoutineIds.push(target.id);
        return JSON.stringify({
          ok: true,
          cancelled: [{ id: target.id, name: target.name }],
          guidance: "已取消该约定。只用一句简短自然的中文确认即可，不要列清单或机制说明。"
        });
      }

      return JSON.stringify({
        ok: false,
        ambiguous: true,
        candidates: remaining.map((r) => ({
          id: r.id,
          name: r.name,
          prompt: r.prompt
        })),
        guidance:
          "当前有多条待执行约定且无法唯一对上，请只用一句简短自然的中文追问用户要取消哪一条，不要列长表或展示内部参数。"
      });
    },
    {
      name: "cancel_bot_routine",
      description:
        "当用户在原对话里口头取消或停下之前约定的定时任务或稍后跟进时调用；能唯一对上时传入 routineId 或 targetHint，无法确定是哪一条时不要猜测。",
      schema: CancelBotRoutineInputSchema
    }
  );

  return [requestBotDecisionTool, scheduleBotRoutineTool, cancelBotRoutineTool];
}
