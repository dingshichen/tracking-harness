import type {
  AdminOverviewStats,
  BillingSource,
  LlmProviderId,
  ModelHealthItem,
  MyQuotaStatusItem,
  QuotaPeriod,
  QuotaRule,
  QuotaRuleUpsertInput,
  QuotaTargetType,
  QuotaWarningItem,
  ReasoningEffort,
  UsageBreakdownItem,
  UsageDashboardStats,
  UsageHeatmapDay,
  UsageHeatmapResponse,
  UsageLogRecord,
  UsageTotals
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { HttpError, newId, toIso, toNullableNum, toNum } from "../errors.js";
import type { AuditService } from "./audit-service.js";

interface QuotaRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  target_type: QuotaTargetType;
  target_id: string;
  period: QuotaPeriod;
  max_cost_usd: unknown;
  max_total_tokens: unknown;
  enabled: boolean;
  created_at: unknown;
  updated_at: unknown;
}

interface UsageLogRow extends Record<string, unknown> {
  id: string;
  request_id: string;
  org_id: string;
  user_id: string;
  user_email?: string;
  workspace_id: string;
  session_id: string | null;
  run_id?: string | null;
  provider_id: string;
  model_id: string;
  provider_type: LlmProviderId;
  model_key: string;
  reasoning_effort?: ReasoningEffort | null;
  billing_source: BillingSource;
  call_source: "interactive" | "routine";
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: unknown;
  latency_ms: number;
  ttft_ms?: number | null;
  http_status: number;
  status: "ok" | "error" | "quota_rejected";
  error_code: string | null;
  created_at: unknown;
}

function mapQuotaRow(row: QuotaRow): QuotaRule {
  return {
    id: row.id,
    orgId: row.org_id,
    targetType: row.target_type,
    targetId: row.target_id,
    period: row.period,
    maxCostUsd: toNullableNum(row.max_cost_usd),
    maxTotalTokens: toNullableNum(row.max_total_tokens),
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapUsageLogRow(row: UsageLogRow): UsageLogRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    orgId: row.org_id,
    userId: row.user_id,
    userEmail: row.user_email,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    runId: row.run_id ?? null,
    providerId: row.provider_id,
    modelId: row.model_id,
    providerType: row.provider_type,
    modelKey: row.model_key,
    reasoningEffort: row.reasoning_effort ?? null,
    billingSource: row.billing_source,
    callSource: row.call_source,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cachedInputTokens: Number(row.cached_input_tokens),
    cacheCreationInputTokens: Number(row.cache_creation_input_tokens ?? 0),
    reasoningTokens: Number(row.reasoning_tokens),
    totalTokens: Number(row.total_tokens),
    costUsd: toNum(row.cost_usd),
    latencyMs: Number(row.latency_ms),
    ttftMs: row.ttft_ms !== null && row.ttft_ms !== undefined ? Number(row.ttft_ms) : null,
    httpStatus: Number(row.http_status),
    status: row.status,
    errorCode: row.error_code,
    createdAt: toIso(row.created_at)
  };
}

function periodStartIso(period: QuotaPeriod, now = new Date()): string {
  if (period === "daily") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0)).toISOString();
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_QUOTA_RESERVATION_TTL_SEC = 900;

type UsageTimeRange = "today" | "7d" | "30d" | "custom";

function getTimeZoneDateTimeParts(
  date: Date,
  timeZone: string
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);

  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const rawHour = read("hour");
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: read("minute"),
    second: read("second")
  };
}

function getTimeZoneOffsetMs(utcDate: Date, timeZone: string): number {
  const { year, month, day, hour, minute, second } = getTimeZoneDateTimeParts(utcDate, timeZone);
  const asUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const baseMs = Math.floor(utcDate.getTime() / 1000) * 1000;
  return asUtcMs - baseMs;
}

function zonedMidnightToUtcDate(year: number, month: number, day: number, timeZone: string): Date {
  const safeTz = resolveSafeTimeZone(timeZone);
  const guessUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  if (safeTz === "UTC") {
    return new Date(guessUtcMs);
  }
  const offset1 = getTimeZoneOffsetMs(new Date(guessUtcMs), safeTz);
  const candidate1 = guessUtcMs - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(candidate1), safeTz);
  return new Date(guessUtcMs - offset2);
}

/**
 * 计算给定时刻在目标 IANA 时区下当天 00:00:00 对应的 UTC 时间戳，与热力图和按日日志使用同一日界。
 * @author ding.shichen
 */
export function startOfDayInTimeZone(now: Date, timeZone?: string | null): Date {
  const safeTz = resolveSafeTimeZone(timeZone);
  if (safeTz === "UTC") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  }
  const { year, month, day } = getTimeZoneDateTimeParts(now, safeTz);
  return zonedMidnightToUtcDate(year, month, day, safeTz);
}

function startOfMonthInTimeZone(now: Date, timeZone?: string | null): Date {
  const safeTz = resolveSafeTimeZone(timeZone);
  if (safeTz === "UTC") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  }
  const { year, month } = getTimeZoneDateTimeParts(now, safeTz);
  return zonedMidnightToUtcDate(year, month, 1, safeTz);
}

/**
 * 统一解析用量统计与请求明细的时间范围窗口，确保模型聚合、请求列表与热力图按同一时区日界计算。
 * @author ding.shichen
 */
export function resolveUsageTimeWindow(opts: {
  range?: UsageTimeRange;
  from?: string;
  to?: string;
  timezone?: string;
  now?: Date;
}): { range: UsageTimeRange; fromIso: string; toIso: string; timezone: string } {
  const range: UsageTimeRange = opts.range ?? "7d";
  const timezone = resolveSafeTimeZone(opts.timezone);
  const now = opts.now ?? new Date();
  const toDate = opts.to ? new Date(opts.to) : now;
  if (Number.isNaN(toDate.getTime())) {
    throw new HttpError(400, "VALIDATION_ERROR", "结束时间参数无效。");
  }

  let fromDate: Date;
  if (range === "custom" && opts.from) {
    fromDate = new Date(opts.from);
    if (Number.isNaN(fromDate.getTime())) {
      throw new HttpError(400, "VALIDATION_ERROR", "起始时间参数无效。");
    }
  } else if (range === "today") {
    fromDate = startOfDayInTimeZone(now, timezone);
  } else if (range === "30d") {
    fromDate = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  } else {
    fromDate = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  }

  return {
    range,
    fromIso: fromDate.toISOString(),
    toIso: toDate.toISOString(),
    timezone
  };
}

/**
 * 计入配额与用量汇总的流水筛选条件：
 * 正常完成（status = 'ok'）始终计入；
 * 流式中断或流内报错（status = 'error'）保留错误状态供排查，但已产生的 token 或费用仍计入配额与用量统计；
 * 配额拦截（status = 'quota_rejected'）及未产生用量的失败请求不计入。
 * @author ding.shichen
 */
function billableUsageClause(alias?: string): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("status")} = 'ok' OR (${col("status")} = 'error' AND (${col("total_tokens")} > 0 OR ${col("cost_usd")} > 0)))`;
}

/**
 * 校验并规范化 IANA 时区标识；无效值统一回退为 UTC，防止数据库 AT TIME ZONE 报错。
 * @author ding.shichen
 */
export function resolveSafeTimeZone(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "UTC";
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return trimmed;
  } catch {
    return "UTC";
  }
}

export interface QuotaReservationInput {
  requestId: string;
  orgId: string;
  userId: string;
  workspaceId: string;
  sessionId?: string | null;
  providerId: string;
  modelId: string;
  providerType: LlmProviderId;
  modelKey: string;
  reasoningEffort?: ReasoningEffort | null;
  billingSource: BillingSource;
  callSource: "interactive" | "routine";
  /** 请求估算的输入 Token 数（至少 1） */
  estimatedInputTokens?: number;
  /** 请求期望的最大输出 Token 数（显式 max_tokens 或模型上限） */
  desiredOutputTokens?: number;
  /** 当前协议允许的最小输出 Token 下限（OpenAI Responses 默认为 16，其余协议为 1） */
  minOutputTokens?: number;
  inputPricePerMtok?: number;
  outputPricePerMtok?: number;
  /** 预留超时秒数（防进程异常退出导致配额永久占用） */
  reservationTtlSec?: number;
}

export interface QuotaReservationResult {
  reserved: boolean;
  reservedTokens: number;
  reservedCostUsd: number;
  /** 当剩余硬配额低于请求期望输出上限时，返回收敛后的安全输出上限供网关限幅 */
  effectiveMaxOutputTokens: number | null;
}

export interface RecordUsageInput {
  requestId: string;
  orgId: string;
  userId: string;
  workspaceId: string;
  sessionId?: string | null;
  runId?: string | null;
  providerId: string;
  modelId: string;
  providerType: LlmProviderId;
  modelKey: string;
  reasoningEffort?: ReasoningEffort | null;
  billingSource: BillingSource;
  callSource: "interactive" | "routine";
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
  inputPricePerMtok?: number;
  outputPricePerMtok?: number;
  latencyMs: number;
  ttftMs?: number | null;
  httpStatus: number;
  status: "ok" | "error" | "quota_rejected";
  errorCode?: string | null;
}

/** 各模型供应商的提示词缓存读写单价倍率（相对标准输入单价）。 */
export interface CachePricingMultipliers {
  /** 缓存命中读取倍率（如 Anthropic/DeepSeek/Gemini 2.5 为 0.1x，OpenAI GPT-4o 为 0.5x）。 */
  cacheReadMultiplier: number;
  /** 缓存写入倍率（如 Anthropic 5m ephemeral 为 1.25x，其余默认 1.0x）。 */
  cacheWriteMultiplier: number;
}

/**
 * 解析指定供应商与模型在标准输入单价基础上的提示词缓存读写倍率。
 * @author ding.shichen
 */
export function resolveCachePricingMultipliers(
  providerType: LlmProviderId,
  modelKey: string
): CachePricingMultipliers {
  const lowerModel = modelKey.trim().toLowerCase();
  if (providerType === "anthropic") {
    return { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 };
  }
  if (providerType === "deepseek") {
    return { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 };
  }
  if (providerType === "google-genai") {
    if (/(?:^|[-/])gemini-2\.0\b/.test(lowerModel)) {
      return { cacheReadMultiplier: 0.25, cacheWriteMultiplier: 1.0 };
    }
    return { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 };
  }
  if (providerType === "openai" || providerType === "openai-responses") {
    if (/(?:^|[-/])gpt-5\b/.test(lowerModel)) {
      return { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 };
    }
    if (/(?:^|[-/])(?:gpt-4\.1|o4-mini)\b/.test(lowerModel)) {
      return { cacheReadMultiplier: 0.25, cacheWriteMultiplier: 1.0 };
    }
    return { cacheReadMultiplier: 0.5, cacheWriteMultiplier: 1.0 };
  }
  return { cacheReadMultiplier: 1.0, cacheWriteMultiplier: 1.0 };
}

/**
 * 结合提示词缓存读取折扣与缓存写入加价计算单次 LLM 调用费用（USD）。
 * 约定 `inputTokens` 为包含未缓存、缓存命中与缓存写入在内的总输入 Token 数。
 * @author ding.shichen
 */
export function calculateLlmUsageCostUsd(params: {
  providerType: LlmProviderId;
  modelKey: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  inputPricePerMtok?: number;
  outputPricePerMtok?: number;
}): number {
  const inputTokens = Math.max(0, Math.floor(params.inputTokens));
  const outputTokens = Math.max(0, Math.floor(params.outputTokens));
  const rawCachedRead = Math.max(0, Math.floor(params.cachedInputTokens ?? 0));
  const rawCacheWrite = Math.max(0, Math.floor(params.cacheCreationInputTokens ?? 0));
  const inPrice = Math.max(0, params.inputPricePerMtok ?? 0);
  const outPrice = Math.max(0, params.outputPricePerMtok ?? 0);

  const cachedRead = Math.min(inputTokens, rawCachedRead);
  const cacheWrite = Math.min(Math.max(0, inputTokens - cachedRead), rawCacheWrite);
  const uncachedInput = Math.max(0, inputTokens - cachedRead - cacheWrite);

  const { cacheReadMultiplier, cacheWriteMultiplier } = resolveCachePricingMultipliers(
    params.providerType,
    params.modelKey
  );
  const effectiveInputTokens =
    uncachedInput + cachedRead * cacheReadMultiplier + cacheWrite * cacheWriteMultiplier;

  return Number(
    ((effectiveInputTokens * inPrice) / 1_000_000 + (outputTokens * outPrice) / 1_000_000).toFixed(6)
  );
}

/**
 * 实时配额检查、模型调用流水记账与多维度用量统计服务。
 * 个人 BYOK 调用不扣减组织预算配额，但独立计入流水与个人用量汇总。
 * @author ding.shichen
 */
export class QuotaUsageService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService
  ) {}

  async listQuotas(orgId: string): Promise<QuotaRule[]> {
    const res = await this.db.query<QuotaRow>(
      "SELECT * FROM cc_quotas WHERE org_id = $1 ORDER BY target_type ASC, period ASC, created_at DESC",
      [orgId]
    );
    return res.rows.map(mapQuotaRow);
  }

  /**
   * 获取当前用户适用的本人及所属组织配额使用进度（严格限定本人与本组织范围）。
   * @author ding.shichen
   */
  async getUserQuotaStatuses(orgId: string, userId: string): Promise<MyQuotaStatusItem[]> {
    const res = await this.db.query<QuotaRow>(
      `SELECT * FROM cc_quotas
       WHERE org_id = $1
         AND enabled = TRUE
         AND (
           (target_type = 'user' AND target_id = $2)
           OR (target_type = 'org' AND target_id = $1)
         )
       ORDER BY CASE WHEN target_type = 'user' THEN 0 ELSE 1 END ASC, period ASC`,
      [orgId, userId]
    );

    const items: MyQuotaStatusItem[] = [];
    for (const row of res.rows) {
      const rule = mapQuotaRow(row);
      const usage = await this.measureQuotaUsage(rule);
      const tokenRatio =
        rule.maxTotalTokens && rule.maxTotalTokens > 0 ? usage.usedTokens / rule.maxTotalTokens : 0;
      const costRatio =
        rule.maxCostUsd && rule.maxCostUsd > 0 ? usage.usedCostUsd / rule.maxCostUsd : 0;
      items.push({
        quotaId: rule.id,
        targetType: rule.targetType === "user" ? "user" : "org",
        targetId: rule.targetId,
        period: rule.period,
        periodTimeZone: "UTC",
        usedCostUsd: usage.usedCostUsd,
        maxCostUsd: rule.maxCostUsd,
        usedTokens: usage.usedTokens,
        maxTotalTokens: rule.maxTotalTokens,
        utilizationRatio: Number(Math.max(tokenRatio, costRatio).toFixed(4))
      });
    }
    return items;
  }

  async upsertQuota(
    orgId: string,
    input: QuotaRuleUpsertInput,
    actor: { userId: string; email: string; sourceIp?: string }
  ): Promise<QuotaRule> {
    if ((input.targetType as string) === "workspace") {
      throw new HttpError(
        400,
        "WORKSPACE_QUOTA_UNSUPPORTED",
        "不支持按工作区维度配置配额，请按组织、成员或模型配置。"
      );
    }
    const maxCostUsd = input.maxCostUsd ?? null;
    const maxTotalTokens = input.maxTotalTokens ?? null;
    if (maxCostUsd === null && maxTotalTokens === null) {
      throw new HttpError(
        400,
        "QUOTA_LIMIT_REQUIRED",
        "费用上限与 Token 上限至少需要填写一项。"
      );
    }
    const targetId = input.targetId.trim();
    if (!targetId) {
      throw new HttpError(400, "INVALID_QUOTA_TARGET", "配额目标对象不能为空。");
    }
    if (input.targetType === "org") {
      if (targetId !== orgId) {
        throw new HttpError(
          400,
          "QUOTA_TARGET_ORG_MISMATCH",
          "组织配额的目标对象必须为当前组织。"
        );
      }
    } else if (input.targetType === "user") {
      const memberRes = await this.db.query<{ user_id: string }>(
        `SELECT user_id FROM cc_org_memberships WHERE org_id = $1 AND user_id = $2 LIMIT 1`,
        [orgId, targetId]
      );
      if (memberRes.rows.length === 0) {
        throw new HttpError(
          404,
          "QUOTA_TARGET_USER_NOT_FOUND",
          "指定的成员不存在或不属于当前组织。"
        );
      }
    } else if (input.targetType === "model") {
      const modelRes = await this.db.query<{ id: string }>(
        `SELECT id FROM cc_models WHERE org_id = $1 AND scope = 'org' AND id = $2 LIMIT 1`,
        [orgId, targetId]
      );
      if (modelRes.rows.length === 0) {
        throw new HttpError(
          404,
          "QUOTA_TARGET_MODEL_NOT_FOUND",
          "指定的模型不存在或不属于当前组织。"
        );
      }
    }
    const id = input.id?.trim() || newId("quota");
    const res = await this.db.query<QuotaRow>(
      `INSERT INTO cc_quotas
       (id, org_id, target_type, target_id, period, max_cost_usd, max_total_tokens, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (org_id, target_type, target_id, period) DO UPDATE SET
         max_cost_usd = EXCLUDED.max_cost_usd,
         max_total_tokens = EXCLUDED.max_total_tokens,
         enabled = EXCLUDED.enabled,
         updated_at = NOW()
       RETURNING *`,
      [
        id,
        orgId,
        input.targetType,
        targetId,
        input.period,
        maxCostUsd,
        maxTotalTokens,
        input.enabled ?? true
      ]
    );

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "quota.upsert",
      targetType: "quota",
      targetId: res.rows[0]!.id,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: input as unknown as Record<string, unknown>
    });

    return mapQuotaRow(res.rows[0]!);
  }

  async deleteQuota(
    orgId: string,
    quotaId: string,
    actor: { userId: string; email: string; sourceIp?: string }
  ): Promise<boolean> {
    const res = await this.db.query("DELETE FROM cc_quotas WHERE id = $1 AND org_id = $2", [
      quotaId,
      orgId
    ]);
    if ((res.rowCount ?? 0) > 0) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "quota.delete",
        targetType: "quota",
        targetId: quotaId,
        sourceIp: actor.sourceIp,
        result: "success"
      });
      return true;
    }
    return false;
  }

  /**
   * 在模型调用前于数据库事务内原子执行硬配额校验与额度预留（SELECT ... FOR UPDATE 锁住匹配规则）：
   * - 仅组织托管模型受组织配额限制，个人 BYOK 直接放行；
   * - 同时计入已落库用量与在途预留（cc_llm_quota_reservations），防止并发请求基于同一快照突破硬上限；
   * - 单次请求的输入估算 + 最小输出（1 Token）超出剩余额度时立即以 402 QUOTA_EXCEEDED 拒绝；
   * - 剩余额度不足以满足请求期望输出上限时，按剩余额度预留并返回 effectiveMaxOutputTokens 供出站限幅。
   * @author ding.shichen
   */
  async reserveQuota(input: QuotaReservationInput): Promise<QuotaReservationResult> {
    if (input.billingSource === "personal_byok") {
      return {
        reserved: false,
        reservedTokens: 0,
        reservedCostUsd: 0,
        effectiveMaxOutputTokens: null
      };
    }

    const estimatedInputTokens = Math.max(1, Math.floor(input.estimatedInputTokens ?? 1));
    const minOutputTokens = Math.max(
      1,
      Math.floor(
        input.minOutputTokens ?? (input.providerType === "openai-responses" ? 16 : 1)
      )
    );
    const desiredOutputTokens = Math.max(
      minOutputTokens,
      Math.floor(input.desiredOutputTokens ?? minOutputTokens)
    );
    const inPrice = Math.max(0, input.inputPricePerMtok ?? 0);
    const outPrice = Math.max(0, input.outputPricePerMtok ?? 0);
    const ttlSec = Math.max(30, Math.floor(input.reservationTtlSec ?? DEFAULT_QUOTA_RESERVATION_TTL_SEC));

    type TxDecision =
      | { allowed: true; result: QuotaReservationResult }
      | {
          allowed: false;
          rule: QuotaRule;
          tokenExceeded: boolean;
          usedTokens: number;
          usedCostUsd: number;
          requiredTokens: number;
          requiredCostUsd: number;
        };

    const decision = await this.db.transaction<TxDecision>(async (tx) => {
      const rulesRes = await tx.query<QuotaRow>(
        `SELECT * FROM cc_quotas
         WHERE org_id = $1
           AND enabled = TRUE
           AND (
             (target_type = 'org' AND target_id = $1)
             OR (target_type = 'user' AND target_id = $2)
             OR (target_type = 'model' AND target_id = $3)
           )
         ORDER BY id ASC
         FOR UPDATE`,
        [input.orgId, input.userId, input.modelId]
      );

      if (rulesRes.rows.length === 0) {
        return {
          allowed: true,
          result: {
            reserved: false,
            reservedTokens: 0,
            reservedCostUsd: 0,
            effectiveMaxOutputTokens: null
          }
        };
      }

      // 惰性清理已过期的在途预留，防止异常崩溃残留占用额度
      await tx.query(
        "DELETE FROM cc_llm_quota_reservations WHERE org_id = $1 AND expires_at <= NOW()",
        [input.orgId]
      );

      let allowedMaxOutputTokens = Number.POSITIVE_INFINITY;
      const estimatedInputCostUsd = (estimatedInputTokens * inPrice) / 1_000_000;
      const minRequiredTokens = estimatedInputTokens + minOutputTokens;
      const minRequiredCostUsd =
        (estimatedInputTokens * inPrice + minOutputTokens * outPrice) / 1_000_000;

      for (const row of rulesRes.rows) {
        const rule = mapQuotaRow(row);
        const committed = await this.measureQuotaUsage(rule, tx);
        const inFlight = await this.measureInFlightReservations(rule, tx);
        const usedTokens = committed.usedTokens + inFlight.reservedTokens;
        const usedCostUsd = committed.usedCostUsd + inFlight.reservedCostUsd;

        if (rule.maxTotalTokens !== null && rule.maxTotalTokens !== undefined) {
          const remainingTokens = rule.maxTotalTokens - usedTokens;
          if (remainingTokens <= 0 || remainingTokens < minRequiredTokens) {
            return {
              allowed: false,
              rule,
              tokenExceeded: true,
              usedTokens,
              usedCostUsd,
              requiredTokens: minRequiredTokens,
              requiredCostUsd: minRequiredCostUsd
            };
          }
          const maxOutputByTokens = remainingTokens - estimatedInputTokens;
          allowedMaxOutputTokens = Math.min(allowedMaxOutputTokens, maxOutputByTokens);
        }

        if (rule.maxCostUsd !== null && rule.maxCostUsd !== undefined) {
          const remainingCostUsd = rule.maxCostUsd - usedCostUsd;
          if (remainingCostUsd <= 0 || minRequiredCostUsd > remainingCostUsd + 1e-9) {
            return {
              allowed: false,
              rule,
              tokenExceeded: false,
              usedTokens,
              usedCostUsd,
              requiredTokens: minRequiredTokens,
              requiredCostUsd: minRequiredCostUsd
            };
          }
          if (outPrice > 0) {
            const maxOutputByCost = Math.floor(
              ((remainingCostUsd - estimatedInputCostUsd) * 1_000_000) / outPrice + 1e-9
            );
            if (maxOutputByCost < minOutputTokens) {
              return {
                allowed: false,
                rule,
                tokenExceeded: false,
                usedTokens,
                usedCostUsd,
                requiredTokens: minRequiredTokens,
                requiredCostUsd: minRequiredCostUsd
              };
            }
            allowedMaxOutputTokens = Math.min(allowedMaxOutputTokens, maxOutputByCost);
          }
        }
      }

      const cappedOutput =
        Number.isFinite(allowedMaxOutputTokens) && allowedMaxOutputTokens < desiredOutputTokens
          ? Math.max(minOutputTokens, Math.floor(allowedMaxOutputTokens))
          : null;
      const reservedOutputTokens = cappedOutput ?? desiredOutputTokens;
      const reservedTokens = estimatedInputTokens + reservedOutputTokens;
      const reservedCostUsd = Number(
        ((estimatedInputTokens * inPrice + reservedOutputTokens * outPrice) / 1_000_000).toFixed(6)
      );

      await tx.query(
        `INSERT INTO cc_llm_quota_reservations
         (request_id, org_id, user_id, workspace_id, model_id, billing_source, reserved_tokens, reserved_cost_usd, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() + ($9::int * INTERVAL '1 second'))
         ON CONFLICT (request_id) DO UPDATE SET
           reserved_tokens = EXCLUDED.reserved_tokens,
           reserved_cost_usd = EXCLUDED.reserved_cost_usd,
           expires_at = EXCLUDED.expires_at`,
        [
          input.requestId,
          input.orgId,
          input.userId,
          input.workspaceId,
          input.modelId,
          input.billingSource,
          reservedTokens,
          reservedCostUsd,
          ttlSec
        ]
      );

      return {
        allowed: true,
        result: {
          reserved: true,
          reservedTokens,
          reservedCostUsd,
          effectiveMaxOutputTokens: cappedOutput
        }
      };
    });

    if (!decision.allowed) {
      const { rule, tokenExceeded, usedTokens, usedCostUsd } = decision;
      await this.recordUsage({
        requestId: input.requestId,
        orgId: input.orgId,
        userId: input.userId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        providerId: input.providerId,
        modelId: input.modelId,
        providerType: input.providerType,
        modelKey: input.modelKey,
        reasoningEffort: input.reasoningEffort ?? null,
        billingSource: input.billingSource,
        callSource: input.callSource,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
        httpStatus: 402,
        status: "quota_rejected",
        errorCode: "QUOTA_EXCEEDED"
      });
      throw new HttpError(
        402,
        "QUOTA_EXCEEDED",
        `QUOTA_EXCEEDED: ${rule.period} ${rule.targetType} quota limit reached (${tokenExceeded ? `${usedTokens}/${rule.maxTotalTokens} tokens` : `$${usedCostUsd.toFixed(4)}/$${rule.maxCostUsd}`}).`
      );
    }

    return decision.result;
  }

  /**
   * 兼容既有调用入口：执行原子配额校验与预留。
   * @author ding.shichen
   */
  async assertWithinQuota(input: QuotaReservationInput): Promise<void> {
    await this.reserveQuota(input);
  }

  /**
   * 显式释放未完成记账的在途配额预留（如调用上游前发生本地异常）。
   * @author ding.shichen
   */
  async releaseQuotaReservation(requestId: string): Promise<void> {
    await this.db.query("DELETE FROM cc_llm_quota_reservations WHERE request_id = $1", [requestId]);
  }

  private resolveRuleFilterCol(rule: QuotaRule): string {
    if (rule.targetType === "user") return "user_id";
    if (rule.targetType === "workspace") return "workspace_id";
    if (rule.targetType === "model") return "model_id";
    return "org_id";
  }

  private async measureQuotaUsage(
    rule: QuotaRule,
    runner: PgQueryable = this.db
  ): Promise<{ usedTokens: number; usedCostUsd: number }> {
    const startIso = periodStartIso(rule.period);
    const filterCol = this.resolveRuleFilterCol(rule);

    const res = await runner.query<{ sum_tokens: unknown; sum_cost: unknown }>(
      `SELECT COALESCE(SUM(total_tokens), 0)::bigint AS sum_tokens,
              COALESCE(SUM(cost_usd), 0)::numeric AS sum_cost
       FROM cc_llm_usage_logs
       WHERE org_id = $1
         AND ${filterCol} = $2
         AND billing_source = 'org'
         AND ${billableUsageClause()}
         AND created_at >= $3::timestamptz`,
      [rule.orgId, rule.targetId, startIso]
    );

    return {
      usedTokens: toNum(res.rows[0]?.sum_tokens),
      usedCostUsd: toNum(res.rows[0]?.sum_cost)
    };
  }

  private async measureInFlightReservations(
    rule: QuotaRule,
    runner: PgQueryable = this.db
  ): Promise<{ reservedTokens: number; reservedCostUsd: number }> {
    const filterCol = this.resolveRuleFilterCol(rule);
    const res = await runner.query<{ sum_tokens: unknown; sum_cost: unknown }>(
      `SELECT COALESCE(SUM(reserved_tokens), 0)::bigint AS sum_tokens,
              COALESCE(SUM(reserved_cost_usd), 0)::numeric AS sum_cost
       FROM cc_llm_quota_reservations
       WHERE org_id = $1
         AND ${filterCol} = $2
         AND billing_source = 'org'
         AND expires_at > NOW()`,
      [rule.orgId, rule.targetId]
    );
    return {
      reservedTokens: toNum(res.rows[0]?.sum_tokens),
      reservedCostUsd: toNum(res.rows[0]?.sum_cost)
    };
  }

  async recordUsage(input: RecordUsageInput): Promise<UsageLogRecord> {
    const inputTokens = Math.max(0, Math.floor(input.inputTokens));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens));
    const cached = Math.max(0, Math.floor(input.cachedInputTokens ?? 0));
    const cacheCreation = Math.max(0, Math.floor(input.cacheCreationInputTokens ?? 0));
    const reasoning = Math.max(0, Math.floor(input.reasoningTokens ?? 0));
    const totalTokens = inputTokens + outputTokens;

    const costUsd = calculateLlmUsageCostUsd({
      providerType: input.providerType,
      modelKey: input.modelKey,
      inputTokens,
      outputTokens,
      cachedInputTokens: cached,
      cacheCreationInputTokens: cacheCreation,
      inputPricePerMtok: input.inputPricePerMtok,
      outputPricePerMtok: input.outputPricePerMtok
    });

    const id = newId("ul");
    return this.db.transaction(async (tx) => {
      const res = await tx.query<UsageLogRow>(
        `INSERT INTO cc_llm_usage_logs
         (id, request_id, org_id, user_id, workspace_id, session_id, run_id, provider_id, model_id,
          provider_type, model_key, reasoning_effort, billing_source, call_source, input_tokens, output_tokens,
          cached_input_tokens, cache_creation_input_tokens, reasoning_tokens, total_tokens, cost_usd, latency_ms, ttft_ms, http_status, status, error_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
         ON CONFLICT (request_id) DO NOTHING
         RETURNING *`,
        [
          id,
          input.requestId,
          input.orgId,
          input.userId,
          input.workspaceId,
          input.sessionId ?? null,
          input.runId ?? null,
          input.providerId,
          input.modelId,
          input.providerType,
          input.modelKey,
          input.reasoningEffort ?? null,
          input.billingSource,
          input.callSource,
          inputTokens,
          outputTokens,
          cached,
          cacheCreation,
          reasoning,
          totalTokens,
          costUsd,
          Math.max(0, Math.floor(input.latencyMs)),
          input.ttftMs !== undefined && input.ttftMs !== null ? Math.max(0, Math.floor(input.ttftMs)) : null,
          input.httpStatus,
          input.status,
          input.errorCode ?? null
        ]
      );
      await tx.query("DELETE FROM cc_llm_quota_reservations WHERE request_id = $1", [input.requestId]);
      if (res.rows[0]) return mapUsageLogRow(res.rows[0]);
      const existing = await tx.query<UsageLogRow>(
        "SELECT * FROM cc_llm_usage_logs WHERE request_id = $1",
        [input.requestId]
      );
      return mapUsageLogRow(existing.rows[0]!);
    });
  }

  async listUsageLogs(query: {
    orgId: string;
    userId?: string;
    workspaceId?: string;
    billingSource?: BillingSource;
    status?: "ok" | "error" | "quota_rejected";
    query?: string;
    date?: string;
    timezone?: string;
    range?: UsageTimeRange;
    from?: string;
    to?: string;
    now?: Date;
    limit?: number;
    offset?: number;
  }): Promise<{ items: UsageLogRecord[]; total: number }> {
    const clauses = ["l.org_id = $1"];
    const params: unknown[] = [query.orgId];

    if (query.userId) {
      params.push(query.userId);
      clauses.push(`l.user_id = $${params.length}`);
    }
    if (query.workspaceId) {
      params.push(query.workspaceId);
      clauses.push(`l.workspace_id = $${params.length}`);
    }
    if (query.billingSource) {
      params.push(query.billingSource);
      clauses.push(`l.billing_source = $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      clauses.push(`l.status = $${params.length}`);
    }
    if (query.date?.trim()) {
      const dateStr = query.date.trim();
      if (!DATE_KEY_RE.test(dateStr)) {
        throw new HttpError(400, "VALIDATION_ERROR", "日期参数格式必须为 YYYY-MM-DD。");
      }
      const tz = resolveSafeTimeZone(query.timezone);
      params.push(dateStr, tz);
      const dateParam = `$${params.length - 1}`;
      const tzParam = `$${params.length}`;
      clauses.push(
        `l.created_at >= ((${dateParam}::text)::date::timestamp AT TIME ZONE ${tzParam}::text) AND l.created_at < (((${dateParam}::text)::date + INTERVAL '1 day')::timestamp AT TIME ZONE ${tzParam}::text)`
      );
    } else if (query.range) {
      const { fromIso, toIso } = resolveUsageTimeWindow({
        range: query.range,
        from: query.from,
        to: query.to,
        timezone: query.timezone,
        now: query.now
      });
      params.push(fromIso, toIso);
      clauses.push(
        `l.created_at >= $${params.length - 1}::timestamptz AND l.created_at <= $${params.length}::timestamptz`
      );
    } else {
      if (query.from) {
        const fromDate = new Date(query.from);
        if (Number.isNaN(fromDate.getTime())) {
          throw new HttpError(400, "VALIDATION_ERROR", "起始时间参数无效。");
        }
        params.push(fromDate.toISOString());
        clauses.push(`l.created_at >= $${params.length}::timestamptz`);
      }
      if (query.to) {
        const toDate = new Date(query.to);
        if (Number.isNaN(toDate.getTime())) {
          throw new HttpError(400, "VALIDATION_ERROR", "结束时间参数无效。");
        }
        params.push(toDate.toISOString());
        clauses.push(`l.created_at <= $${params.length}::timestamptz`);
      }
    }
    if (query.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(query.query.trim())}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(l.model_key ILIKE ${p} ESCAPE '\\' OR COALESCE(u.email, l.user_id) ILIKE ${p} ESCAPE '\\' OR COALESCE(l.error_code, '') ILIKE ${p} ESCAPE '\\')`
      );
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM cc_llm_usage_logs l
       LEFT JOIN cc_users u ON u.id = l.user_id
       ${whereSql}`,
      params
    );
    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 50, maxLimit: 200 }
    );
    params.push(limit, offset);

    const rowsRes = await this.db.query<UsageLogRow>(
      `SELECT l.*, u.email AS user_email
       FROM cc_llm_usage_logs l
       LEFT JOIN cc_users u ON u.id = l.user_id
       ${whereSql}
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      items: rowsRes.rows.map(mapUsageLogRow),
      total: Number(countRes.rows[0]?.cnt ?? 0)
    };
  }

  async getUsageDashboard(
    orgId: string,
    opts: {
      range?: UsageTimeRange;
      from?: string;
      to?: string;
      timezone?: string;
      userId?: string;
      workspaceId?: string;
      now?: Date;
    } = {}
  ): Promise<UsageDashboardStats> {
    const {
      range,
      fromIso,
      toIso: toIsoStr,
      timezone
    } = resolveUsageTimeWindow({
      range: opts.range ?? "7d",
      from: opts.from,
      to: opts.to,
      timezone: opts.timezone,
      now: opts.now
    });

    const baseClauses = [
      "l.org_id = $1",
      "l.created_at >= $2::timestamptz",
      "l.created_at <= $3::timestamptz"
    ];
    const params: unknown[] = [orgId, fromIso, toIsoStr];
    if (opts.userId) {
      params.push(opts.userId);
      baseClauses.push(`l.user_id = $${params.length}`);
    }
    if (opts.workspaceId) {
      params.push(opts.workspaceId);
      baseClauses.push(`l.workspace_id = $${params.length}`);
    }
    const baseWhereSql = `WHERE ${baseClauses.join(" AND ")}`;
    const whereSql = `WHERE ${[...baseClauses, billableUsageClause("l")].join(" AND ")}`;

    const totals = await this.aggregateWindowTotals(baseWhereSql, params);
    const byDayParams = [...params, timezone];
    const tzParam = `$${byDayParams.length}`;

    const [byUserRes, byModelRes, byDayRes] = await Promise.all([
      this.db.query<{ key: string; label: string; requests: unknown; total_tokens: unknown; cost_usd: unknown }>(
        `SELECT l.user_id AS key, COALESCE(u.email, l.user_id) AS label,
                COUNT(*)::int AS requests,
                COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
                COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd
         FROM cc_llm_usage_logs l
         LEFT JOIN cc_users u ON u.id = l.user_id
         ${whereSql}
         GROUP BY l.user_id, u.email
         ORDER BY total_tokens DESC
         LIMIT 20`,
        params
      ),
      this.db.query<{
        key: string;
        label: string;
        display_label: string;
        provider_name: string | null;
        has_active_model: unknown;
        requests: unknown;
        total_tokens: unknown;
        cost_usd: unknown;
      }>(
        `SELECT l.model_key AS key,
                l.model_key AS label,
                COALESCE(MAX(m.label), l.model_key) AS display_label,
                CASE WHEN COUNT(DISTINCT p.name) = 1 THEN MAX(p.name) ELSE NULL END AS provider_name,
                COALESCE(MAX(CASE WHEN m.id IS NOT NULL THEN 1 ELSE 0 END), 0)::int AS has_active_model,
                COUNT(*)::int AS requests,
                COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
                COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd
         FROM cc_llm_usage_logs l
         LEFT JOIN cc_models m ON m.id = l.model_id
         LEFT JOIN cc_providers p ON p.id = l.provider_id
         ${whereSql}
         GROUP BY l.model_key
         ORDER BY total_tokens DESC
         LIMIT 20`,
        params
      ),
      this.db.query<{ key: string; requests: unknown; total_tokens: unknown; cost_usd: unknown }>(
        `SELECT TO_CHAR((l.created_at AT TIME ZONE ${tzParam}::text)::date, 'YYYY-MM-DD') AS key,
                COUNT(*)::int AS requests,
                COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
                COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd
         FROM cc_llm_usage_logs l
         ${whereSql}
         GROUP BY (l.created_at AT TIME ZONE ${tzParam}::text)::date
         ORDER BY key ASC`,
        byDayParams
      )
    ]);

    const mapBreakdown = (r: {
      key: string;
      label?: string;
      display_label?: string;
      provider_name?: string | null;
      has_active_model?: unknown;
      requests: unknown;
      total_tokens: unknown;
      cost_usd: unknown;
    }): UsageBreakdownItem => ({
      key: r.key,
      label: r.label ?? r.key,
      ...(r.display_label ? { displayLabel: r.display_label } : {}),
      ...(r.provider_name ? { providerName: r.provider_name } : {}),
      ...(r.has_active_model !== undefined ? { isActive: toNum(r.has_active_model) > 0 } : {}),
      requests: toNum(r.requests),
      totalTokens: toNum(r.total_tokens),
      costUsd: toNum(r.cost_usd)
    });

    return {
      range,
      from: fromIso,
      to: toIsoStr,
      totals,
      byUser: byUserRes.rows.map(mapBreakdown),
      byModel: byModelRes.rows.map(mapBreakdown),
      byWorkspace: [],
      byDay: byDayRes.rows.map(mapBreakdown)
    };
  }

  /**
   * 按请求时区聚合当前用户在所属组织下的全历史每日 Token 消耗与缓存命中，供热力图分段展示与跨年统一色阶对比。
   * @author ding.shichen
   */
  async getUserUsageHeatmap(
    orgId: string,
    userId: string,
    opts: { timezone?: string } = {}
  ): Promise<UsageHeatmapResponse> {
    const timezone = resolveSafeTimeZone(opts.timezone);
    const res = await this.db.query<{
      day_key: string;
      requests: unknown;
      input_tokens: unknown;
      output_tokens: unknown;
      cached_input_tokens: unknown;
      reasoning_tokens: unknown;
      total_tokens: unknown;
      real_tokens: unknown;
      cost_usd: unknown;
    }>(
      `SELECT TO_CHAR((l.created_at AT TIME ZONE $3::text)::date, 'YYYY-MM-DD') AS day_key,
              COUNT(*)::int AS requests,
              COALESCE(SUM(l.input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(l.output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(l.cached_input_tokens), 0)::bigint AS cached_input_tokens,
              COALESCE(SUM(l.reasoning_tokens), 0)::bigint AS reasoning_tokens,
              COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(GREATEST(0, l.total_tokens - l.cached_input_tokens)), 0)::bigint AS real_tokens,
              COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd
       FROM cc_llm_usage_logs l
       WHERE l.org_id = $1
         AND l.user_id = $2
         AND ${billableUsageClause("l")}
       GROUP BY (l.created_at AT TIME ZONE $3::text)::date
       ORDER BY day_key ASC`,
      [orgId, userId, timezone]
    );

    const days: UsageHeatmapDay[] = res.rows.map((r) => ({
      date: r.day_key,
      requests: toNum(r.requests),
      inputTokens: toNum(r.input_tokens),
      outputTokens: toNum(r.output_tokens),
      cachedInputTokens: toNum(r.cached_input_tokens),
      reasoningTokens: toNum(r.reasoning_tokens),
      totalTokens: toNum(r.total_tokens),
      realTokens: toNum(r.real_tokens),
      costUsd: toNum(r.cost_usd)
    }));

    return {
      timezone,
      earliestDate: days[0]?.date ?? null,
      days
    };
  }

  /**
   * 聚合时间窗口内的计费请求统计与全量流水计数（含失败与配额拦截条数），确保看板 KPI 与流水表口径可核对。
   * @author ding.shichen
   */
  private async aggregateWindowTotals(baseWhereSql: string, params: unknown[]): Promise<UsageTotals> {
    const billable = billableUsageClause("l");
    const res = await this.db.query<{
      requests: unknown;
      total_requests: unknown;
      error_requests: unknown;
      quota_rejected_requests: unknown;
      input_tokens: unknown;
      output_tokens: unknown;
      total_tokens: unknown;
      cost_usd: unknown;
      org_cost_usd: unknown;
      byok_cost_usd: unknown;
      org_tokens: unknown;
      byok_tokens: unknown;
    }>(
      `SELECT COUNT(*) FILTER (WHERE ${billable})::int AS requests,
              COUNT(*)::int AS total_requests,
              COUNT(*) FILTER (WHERE l.status = 'error')::int AS error_requests,
              COUNT(*) FILTER (WHERE l.status = 'quota_rejected')::int AS quota_rejected_requests,
              COALESCE(SUM(l.input_tokens) FILTER (WHERE ${billable}), 0)::bigint AS input_tokens,
              COALESCE(SUM(l.output_tokens) FILTER (WHERE ${billable}), 0)::bigint AS output_tokens,
              COALESCE(SUM(l.total_tokens) FILTER (WHERE ${billable}), 0)::bigint AS total_tokens,
              COALESCE(SUM(l.cost_usd) FILTER (WHERE ${billable}), 0)::numeric AS cost_usd,
              COALESCE(SUM(CASE WHEN l.billing_source = 'org' THEN l.cost_usd ELSE 0 END) FILTER (WHERE ${billable}), 0)::numeric AS org_cost_usd,
              COALESCE(SUM(CASE WHEN l.billing_source = 'personal_byok' THEN l.cost_usd ELSE 0 END) FILTER (WHERE ${billable}), 0)::numeric AS byok_cost_usd,
              COALESCE(SUM(CASE WHEN l.billing_source = 'org' THEN l.total_tokens ELSE 0 END) FILTER (WHERE ${billable}), 0)::bigint AS org_tokens,
              COALESCE(SUM(CASE WHEN l.billing_source = 'personal_byok' THEN l.total_tokens ELSE 0 END) FILTER (WHERE ${billable}), 0)::bigint AS byok_tokens
       FROM cc_llm_usage_logs l
       ${baseWhereSql}`,
      params
    );
    const r = res.rows[0];
    return {
      requests: toNum(r?.requests),
      totalRequests: toNum(r?.total_requests),
      errorRequests: toNum(r?.error_requests),
      quotaRejectedRequests: toNum(r?.quota_rejected_requests),
      inputTokens: toNum(r?.input_tokens),
      outputTokens: toNum(r?.output_tokens),
      totalTokens: toNum(r?.total_tokens),
      costUsd: toNum(r?.cost_usd),
      orgCostUsd: toNum(r?.org_cost_usd),
      personalByokCostUsd: toNum(r?.byok_cost_usd),
      orgTokens: toNum(r?.org_tokens),
      personalByokTokens: toNum(r?.byok_tokens)
    };
  }

  private async queryModelHealth(orgId: string, sinceIso: string): Promise<ModelHealthItem[]> {
    const res = await this.db.query<{
      model_id: string;
      model_key: string;
      display_label: string;
      provider_type: LlmProviderId;
      requests: unknown;
      error_cnt: unknown;
      avg_latency: unknown;
    }>(
      `SELECT MAX(l.model_id) AS model_id,
              l.model_key,
              COALESCE(MAX(m.label), l.model_key) AS display_label,
              l.provider_type,
              COUNT(*)::int AS requests,
              COUNT(*) FILTER (WHERE l.status <> 'ok')::int AS error_cnt,
              COALESCE(AVG(l.latency_ms), 0)::numeric AS avg_latency
       FROM cc_llm_usage_logs l
       LEFT JOIN cc_models m ON m.id = l.model_id
       WHERE l.org_id = $1 AND l.created_at >= $2::timestamptz
       GROUP BY l.model_key, l.provider_type
       ORDER BY requests DESC
       LIMIT 20`,
      [orgId, sinceIso]
    );
    return res.rows.map((r) => {
      const requests = toNum(r.requests);
      const errorCount = toNum(r.error_cnt);
      return {
        modelId: r.model_id,
        label: r.display_label || r.model_key,
        providerType: r.provider_type,
        requests,
        errorCount,
        successRate: requests > 0 ? Number(((requests - errorCount) / requests).toFixed(4)) : 1,
        avgLatencyMs: Math.round(toNum(r.avg_latency))
      };
    });
  }

  async getAdminOverview(orgId: string, opts: { timezone?: string } = {}): Promise<AdminOverviewStats> {
    const now = new Date();
    const todayStart = startOfDayInTimeZone(now, opts.timezone).toISOString();
    const monthStart = startOfMonthInTimeZone(now, opts.timezone).toISOString();

    const [usersRes, sessRes, wsRes, todayUsage, monthUsage, todayHealth, quotas] = await Promise.all([
      this.db.query<{ active_cnt: unknown; total_cnt: unknown }>(
        `SELECT
           COUNT(*) FILTER (WHERE u.status = 'active' AND m.status = 'active')::int AS active_cnt,
           COUNT(*)::int AS total_cnt
         FROM cc_org_memberships m
         JOIN cc_users u ON u.id = m.user_id
         WHERE m.org_id = $1`,
        [orgId]
      ),
      this.db.query<{ cnt: unknown }>(
        `SELECT COUNT(*)::int AS cnt
         FROM cc_auth_sessions
         WHERE active_org_id = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
        [orgId]
      ),
      this.db.query<{ total_cnt: unknown; running_cnt: unknown; error_cnt: unknown }>(
        `SELECT
           COUNT(*) FILTER (WHERE space_status <> 'purged')::int AS total_cnt,
           COUNT(*) FILTER (WHERE space_status = 'running')::int AS running_cnt,
           COUNT(*) FILTER (WHERE space_status = 'error')::int AS error_cnt
         FROM cc_cloud_sessions
         WHERE org_id = $1 AND space_id IS NOT NULL`,
        [orgId]
      ),
      this.aggregateWindowTotals(
        "WHERE l.org_id = $1 AND l.created_at >= $2::timestamptz",
        [orgId, todayStart]
      ),
      this.aggregateWindowTotals(
        "WHERE l.org_id = $1 AND l.created_at >= $2::timestamptz",
        [orgId, monthStart]
      ),
      this.queryModelHealth(orgId, todayStart),
      this.listQuotas(orgId)
    ]);

    let modelHealth = todayHealth;
    let modelHealthPeriod: "today" | "month" = "today";
    if (modelHealth.length === 0 && (monthUsage.totalRequests ?? monthUsage.requests) > 0) {
      modelHealth = await this.queryModelHealth(orgId, monthStart);
      if (modelHealth.length > 0) {
        modelHealthPeriod = "month";
      }
    }

    const quotaWarnings: QuotaWarningItem[] = [];
    for (const q of quotas) {
      if (!q.enabled) continue;
      const usage = await this.measureQuotaUsage(q);
      const tokenRatio =
        q.maxTotalTokens && q.maxTotalTokens > 0 ? usage.usedTokens / q.maxTotalTokens : 0;
      const costRatio = q.maxCostUsd && q.maxCostUsd > 0 ? usage.usedCostUsd / q.maxCostUsd : 0;
      const utilizationRatio = Number(Math.max(tokenRatio, costRatio).toFixed(4));
      if (utilizationRatio >= 0.5) {
        quotaWarnings.push({
          quotaId: q.id,
          targetType: q.targetType,
          targetId: q.targetId,
          targetLabel: q.targetId,
          period: q.period,
          usedCostUsd: usage.usedCostUsd,
          maxCostUsd: q.maxCostUsd,
          usedTokens: usage.usedTokens,
          maxTotalTokens: q.maxTotalTokens,
          utilizationRatio
        });
      }
    }

    const retainedSessionSpaces = toNum(wsRes.rows[0]?.total_cnt);
    const runningSessionSpaces = toNum(wsRes.rows[0]?.running_cnt);
    const errorSessionSpaces = toNum(wsRes.rows[0]?.error_cnt);

    return {
      activeUsers: toNum(usersRes.rows[0]?.active_cnt),
      totalUsers: toNum(usersRes.rows[0]?.total_cnt),
      activeLoginSessions: toNum(sessRes.rows[0]?.cnt),
      runningSessionSpaces,
      retainedSessionSpaces,
      errorSessionSpaces,
      totalWorkspaces: retainedSessionSpaces,
      runningSandboxes: runningSessionSpaces,
      errorSandboxes: errorSessionSpaces,
      todayUsage,
      monthUsage,
      modelHealth,
      modelHealthPeriod,
      quotaWarnings
    };
  }
}
