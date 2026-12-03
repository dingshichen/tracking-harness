import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { z } from "zod";
import {
  validateCronExpression,
  type ScheduledBotRoutineSpec
} from "@tracking-harness/protocol";

/**
 * 云端 Bot 专用工具集与静默回复判定：
 * 1. `request_bot_decision`：生成仅含「批准内容 + 关键后果」的非阻塞拍板短卡片并挂起当前调用；
 * 2. `schedule_bot_routine`：承接对话中口头约定的到点办事或稍后跟进，落入现有例行任务；
 * 3. `NO_REPLY`：后台巡检无新进展或群内无需插话时保持安静。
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

  return [requestBotDecisionTool, scheduleBotRoutineTool];
}
