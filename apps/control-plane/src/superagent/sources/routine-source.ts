import { Cron } from "croner";
import {
  resolveRoutineTimezone,
  validateCronExpression,
  validateCronTimezone,
  type RoutineDefinition
} from "@tracking-harness/protocol";
import { key, type Trigger } from "@tracking-harness/superagent-core";
import type { ControlPlaneDatabase } from "../../db/client.js";
import { newId } from "../../errors.js";

/**
 * 例行任务信源（RoutineSource）：
 * - 例行任务到点时生成指向 `routine:<routineId>` 话题的 Trigger，首次由 Router 接单后，后续到点经订阅直通同一 Worker；
 * - 提供给 Router 工具 `sa_routine_schedule` / `sa_routine_cancel` 的持久化方法；
 * - 修复原实现中提前把 last_status 写成 success、session_id 语义错位及 runAt 缺少校验的缺陷。
 * @author ding.shichen
 */
export interface RoutineDuePayload {
  routineId: string;
  orgId: string;
  ownerUserId: string;
  botId: string;
  targetSessionId: string;
  name: string;
  prompt: string;
  oneShot: boolean;
}

export function buildRoutineTrigger(input: RoutineDuePayload, firedAt = new Date().toISOString()): Trigger {
  return {
    id: key("routine", input.routineId, firedAt),
    source: "routine",
    threads: [{ source: "routine", id: input.routineId }],
    actor: { source: "routine", id: input.ownerUserId, name: "例行调度" },
    human: false,
    addressed: "direct",
    at: firedAt,
    text: `[例行任务「${input.name}」到点触发]\n${input.prompt}`,
    channel: {
      source: "chat",
      thread: `routine:${input.routineId}`,
      address: {
        sessionId: input.targetSessionId
      }
    },
    conversation: {
      id: input.targetSessionId,
      kind: "routine",
      label: `例行任务「${input.name}」`
    },
    meta: {
      routineId: input.routineId,
      routineName: input.name,
      oneShot: input.oneShot,
      targetSessionId: input.targetSessionId
    }
  };
}

export async function scheduleSuperagentRoutine(deps: {
  db: ControlPlaneDatabase;
  orgId: string;
  ownerUserId: string;
  botId: string;
  targetSessionId: string;
  name: string;
  prompt: string;
  scheduleCron?: string;
  scheduleTimezone?: string;
  delayMinutes?: number;
  runAt?: string;
  onRoutineCreated?: (orgId: string, ownerUserId: string, routine: RoutineDefinition) => Promise<void> | void;
}): Promise<RoutineDefinition> {
  const scheduleCron = deps.scheduleCron?.trim() || undefined;
  let scheduleTimezone: string | undefined;
  let runAtIso: string | undefined;
  let oneShot = false;

  if (scheduleCron) {
    scheduleTimezone = resolveRoutineTimezone(deps.scheduleTimezone);
    if (!validateCronTimezone(scheduleTimezone).valid) {
      throw new Error(`无效的时区标识：${scheduleTimezone}`);
    }
    if (!validateCronExpression(scheduleCron, scheduleTimezone).valid) {
      throw new Error(`无效的 Cron 表达式：${scheduleCron}`);
    }
    let probe: Cron | undefined;
    try {
      probe = new Cron(scheduleCron, { timezone: scheduleTimezone, paused: true });
      if (!probe.nextRun()) {
        throw new Error(`无效的 Cron 表达式：${scheduleCron}`);
      }
    } catch {
      throw new Error(`无效的 Cron 表达式：${scheduleCron}`);
    } finally {
      probe?.stop();
    }
  } else if (deps.runAt?.trim()) {
    const parsedMs = Date.parse(deps.runAt.trim());
    if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
      throw new Error("指定的触发时间 run_at 无效或早于当前时间。");
    }
    runAtIso = new Date(parsedMs).toISOString();
    oneShot = true;
  } else if (deps.delayMinutes !== undefined) {
    if (!Number.isFinite(deps.delayMinutes) || deps.delayMinutes <= 0) {
      throw new Error("指定的延迟分钟数 delay_minutes 必须为正数。");
    }
    const targetMs = Date.now() + Math.round(deps.delayMinutes * 60_000);
    if (!Number.isFinite(targetMs) || Number.isNaN(new Date(targetMs).getTime())) {
      throw new Error("指定的延迟分钟数 delay_minutes 超出有效时间范围。");
    }
    runAtIso = new Date(targetMs).toISOString();
    oneShot = true;
  } else {
    throw new Error("请提供 schedule_cron、delay_minutes 或 run_at 之一。");
  }

  const id = newId("rtn");
  const nowIso = new Date().toISOString();
  await deps.db.query(
    `INSERT INTO cc_routines (
       id, org_id, owner_user_id, session_id, bot_id, target_session_id,
       name, prompt, schedule_cron, schedule_timezone, run_at, one_shot, webhook_enabled, webhook_secret_hash, enabled, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12, FALSE, NULL, TRUE, $13::timestamptz, $13::timestamptz)`,
    [
      id,
      deps.orgId,
      deps.ownerUserId,
      deps.targetSessionId,
      deps.botId,
      deps.targetSessionId,
      deps.name.trim(),
      deps.prompt.trim(),
      scheduleCron ?? null,
      scheduleTimezone ?? null,
      runAtIso ?? null,
      oneShot,
      nowIso
    ]
  );

  const def: RoutineDefinition = {
    id,
    name: deps.name.trim(),
    prompt: deps.prompt.trim(),
    ...(scheduleCron ? { scheduleCron } : {}),
    ...(scheduleTimezone ? { scheduleTimezone } : {}),
    ...(runAtIso ? { runAt: runAtIso } : {}),
    oneShot,
    botId: deps.botId,
    targetSessionId: deps.targetSessionId,
    workspaceId: `bot_rt_${deps.botId}`,
    webhookEnabled: false,
    enabled: true,
    lastStatus: "idle"
  };
  await deps.onRoutineCreated?.(deps.orgId, deps.ownerUserId, def);
  return def;
}

export async function cancelSuperagentRoutine(deps: {
  db: ControlPlaneDatabase;
  botId: string;
  routineId: string;
  onRoutinesDisabled?: (routineIds: string[]) => void;
}): Promise<{ cancelled: boolean; name?: string }> {
  const res = await deps.db.query<{ id: string; name: string }>(
    `UPDATE cc_routines
     SET enabled = FALSE, updated_at = NOW()
     WHERE id = $1 AND bot_id = $2 AND enabled = TRUE
     RETURNING id, name`,
    [deps.routineId, deps.botId]
  );
  const row = res.rows[0];
  if (!row) return { cancelled: false };
  deps.onRoutinesDisabled?.([row.id]);
  return { cancelled: true, name: row.name };
}
