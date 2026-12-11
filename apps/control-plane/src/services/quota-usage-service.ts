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
  UsageBreakdownItem,
  UsageDashboardStats,
  UsageHeatmapDay,
  UsageHeatmapResponse,
  UsageLogRecord,
  UsageTotals
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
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
  billing_source: BillingSource;
  call_source: "interactive" | "routine";
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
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
    billingSource: row.billing_source,
    callSource: row.call_source,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cachedInputTokens: Number(row.cached_input_tokens),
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

function periodStartIso(period: QuotaPeriod): string {
  const now = new Date();
  if (period === "daily") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0)).toISOString();
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

type UsageTimeRange = "today" | "7d" | "30d" | "custom";

/**
 * 统一解析用量统计与请求明细的时间范围窗口，确保模型聚合与请求列表使用完全一致的起止边界。
 * @author ding.shichen
 */
function resolveUsageTimeWindow(opts: {
  range?: UsageTimeRange;
  from?: string;
  to?: string;
  now?: Date;
}): { range: UsageTimeRange; fromIso: string; toIso: string } {
  const range: UsageTimeRange = opts.range ?? "7d";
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
    fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0));
  } else if (range === "30d") {
    fromDate = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  } else {
    fromDate = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  }

  return {
    range,
    fromIso: fromDate.toISOString(),
    toIso: toDate.toISOString()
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
  billingSource: BillingSource;
  callSource: "interactive" | "routine";
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  inputPricePerMtok?: number;
  outputPricePerMtok?: number;
  latencyMs: number;
  ttftMs?: number | null;
  httpStatus: number;
  status: "ok" | "error" | "quota_rejected";
  errorCode?: string | null;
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
        input.targetId.trim(),
        input.period,
        input.maxCostUsd ?? null,
        input.maxTotalTokens ?? null,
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
   * 在模型调用前执行硬配额校验：仅组织托管模型受组织配额限制，个人 BYOK 直接放行。
   * @author ding.shichen
   */
  async assertWithinQuota(input: {
    requestId: string;
    orgId: string;
    userId: string;
    workspaceId: string;
    sessionId?: string | null;
    providerId: string;
    modelId: string;
    providerType: LlmProviderId;
    modelKey: string;
    billingSource: BillingSource;
    callSource: "interactive" | "routine";
  }): Promise<void> {
    if (input.billingSource === "personal_byok") {
      return;
    }

    const rulesRes = await this.db.query<QuotaRow>(
      `SELECT * FROM cc_quotas
       WHERE org_id = $1
         AND enabled = TRUE
         AND (
           (target_type = 'org' AND target_id = $1)
           OR (target_type = 'user' AND target_id = $2)
           OR (target_type = 'model' AND target_id = $3)
         )`,
      [input.orgId, input.userId, input.modelId]
    );

    for (const row of rulesRes.rows) {
      const rule = mapQuotaRow(row);
      const usage = await this.measureQuotaUsage(rule);
      const tokenExceeded =
        rule.maxTotalTokens !== null &&
        rule.maxTotalTokens !== undefined &&
        usage.usedTokens >= rule.maxTotalTokens;
      const costExceeded =
        rule.maxCostUsd !== null &&
        rule.maxCostUsd !== undefined &&
        usage.usedCostUsd >= rule.maxCostUsd;

      if (tokenExceeded || costExceeded) {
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
          `QUOTA_EXCEEDED: ${rule.period} ${rule.targetType} quota limit reached (${tokenExceeded ? `${usage.usedTokens}/${rule.maxTotalTokens} tokens` : `$${usage.usedCostUsd.toFixed(4)}/$${rule.maxCostUsd}`}).`
        );
      }
    }
  }

  private async measureQuotaUsage(rule: QuotaRule): Promise<{ usedTokens: number; usedCostUsd: number }> {
    const startIso = periodStartIso(rule.period);
    let filterCol = "org_id";
    if (rule.targetType === "user") filterCol = "user_id";
    else if (rule.targetType === "workspace") filterCol = "workspace_id";
    else if (rule.targetType === "model") filterCol = "model_id";

    const res = await this.db.query<{ sum_tokens: unknown; sum_cost: unknown }>(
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

  async recordUsage(input: RecordUsageInput): Promise<UsageLogRecord> {
    const inputTokens = Math.max(0, Math.floor(input.inputTokens));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens));
    const cached = Math.max(0, Math.floor(input.cachedInputTokens ?? 0));
    const reasoning = Math.max(0, Math.floor(input.reasoningTokens ?? 0));
    const totalTokens = inputTokens + outputTokens;

    const inPrice = input.inputPricePerMtok ?? 0;
    const outPrice = input.outputPricePerMtok ?? 0;
    const costUsd = Number(
      ((inputTokens * inPrice) / 1_000_000 + (outputTokens * outPrice) / 1_000_000).toFixed(6)
    );

    const id = newId("ul");
    const res = await this.db.query<UsageLogRow>(
      `INSERT INTO cc_llm_usage_logs
       (id, request_id, org_id, user_id, workspace_id, session_id, run_id, provider_id, model_id,
        provider_type, model_key, billing_source, call_source, input_tokens, output_tokens,
        cached_input_tokens, reasoning_tokens, total_tokens, cost_usd, latency_ms, ttft_ms, http_status, status, error_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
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
        input.billingSource,
        input.callSource,
        inputTokens,
        outputTokens,
        cached,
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
    if (res.rows[0]) return mapUsageLogRow(res.rows[0]);
    const existing = await this.db.query<UsageLogRow>(
      "SELECT * FROM cc_llm_usage_logs WHERE request_id = $1",
      [input.requestId]
    );
    return mapUsageLogRow(existing.rows[0]!);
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
        to: query.to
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
      userId?: string;
      workspaceId?: string;
    } = {}
  ): Promise<UsageDashboardStats> {
    const { range, fromIso, toIso: toIsoStr } = resolveUsageTimeWindow({
      range: opts.range ?? "7d",
      from: opts.from,
      to: opts.to
    });

    const clauses = [
      "l.org_id = $1",
      "l.created_at >= $2::timestamptz",
      "l.created_at <= $3::timestamptz",
      billableUsageClause("l")
    ];
    const params: unknown[] = [orgId, fromIso, toIsoStr];
    if (opts.userId) {
      params.push(opts.userId);
      clauses.push(`l.user_id = $${params.length}`);
    }
    if (opts.workspaceId) {
      params.push(opts.workspaceId);
      clauses.push(`l.workspace_id = $${params.length}`);
    }
    const whereSql = `WHERE ${clauses.join(" AND ")}`;

    const totals = await this.aggregateTotals(whereSql, params);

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
      this.db.query<{ key: string; label: string; requests: unknown; total_tokens: unknown; cost_usd: unknown }>(
        `SELECT l.model_id AS key, l.model_key AS label,
                COUNT(*)::int AS requests,
                COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
                COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd
         FROM cc_llm_usage_logs l
         ${whereSql}
         GROUP BY l.model_id, l.model_key
         ORDER BY total_tokens DESC
         LIMIT 20`,
        params
      ),
      this.db.query<{ key: string; requests: unknown; total_tokens: unknown; cost_usd: unknown }>(
        `SELECT TO_CHAR(DATE_TRUNC('day', l.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS key,
                COUNT(*)::int AS requests,
                COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
                COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd
         FROM cc_llm_usage_logs l
         ${whereSql}
         GROUP BY DATE_TRUNC('day', l.created_at AT TIME ZONE 'UTC')
         ORDER BY key ASC`,
        params
      )
    ]);

    const mapBreakdown = (r: {
      key: string;
      label?: string;
      requests: unknown;
      total_tokens: unknown;
      cost_usd: unknown;
    }): UsageBreakdownItem => ({
      key: r.key,
      label: r.label ?? r.key,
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

  private async aggregateTotals(whereSql: string, params: unknown[]): Promise<UsageTotals> {
    const res = await this.db.query<{
      requests: unknown;
      input_tokens: unknown;
      output_tokens: unknown;
      total_tokens: unknown;
      cost_usd: unknown;
      org_cost_usd: unknown;
      byok_cost_usd: unknown;
      org_tokens: unknown;
      byok_tokens: unknown;
    }>(
      `SELECT COUNT(*)::int AS requests,
              COALESCE(SUM(l.input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(l.output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(l.cost_usd), 0)::numeric AS cost_usd,
              COALESCE(SUM(CASE WHEN l.billing_source = 'org' THEN l.cost_usd ELSE 0 END), 0)::numeric AS org_cost_usd,
              COALESCE(SUM(CASE WHEN l.billing_source = 'personal_byok' THEN l.cost_usd ELSE 0 END), 0)::numeric AS byok_cost_usd,
              COALESCE(SUM(CASE WHEN l.billing_source = 'org' THEN l.total_tokens ELSE 0 END), 0)::bigint AS org_tokens,
              COALESCE(SUM(CASE WHEN l.billing_source = 'personal_byok' THEN l.total_tokens ELSE 0 END), 0)::bigint AS byok_tokens
       FROM cc_llm_usage_logs l
       ${whereSql}`,
      params
    );
    const r = res.rows[0];
    return {
      requests: toNum(r?.requests),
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

  async getAdminOverview(orgId: string): Promise<AdminOverviewStats> {
    const todayStart = periodStartIso("daily");
    const monthStart = periodStartIso("monthly");

    const [usersRes, sessRes, wsRes, todayUsage, monthUsage, healthRes, quotas] = await Promise.all([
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
         WHERE org_id = $1`,
        [orgId]
      ),
      this.aggregateTotals(
        `WHERE l.org_id = $1 AND l.created_at >= $2::timestamptz AND ${billableUsageClause("l")}`,
        [orgId, todayStart]
      ),
      this.aggregateTotals(
        `WHERE l.org_id = $1 AND l.created_at >= $2::timestamptz AND ${billableUsageClause("l")}`,
        [orgId, monthStart]
      ),
      this.db.query<{
        model_id: string;
        model_key: string;
        provider_type: LlmProviderId;
        requests: unknown;
        error_cnt: unknown;
        avg_latency: unknown;
      }>(
        `SELECT model_id, model_key, provider_type,
                COUNT(*)::int AS requests,
                COUNT(*) FILTER (WHERE status <> 'ok')::int AS error_cnt,
                COALESCE(AVG(latency_ms), 0)::numeric AS avg_latency
         FROM cc_llm_usage_logs
         WHERE org_id = $1 AND created_at >= $2::timestamptz
         GROUP BY model_id, model_key, provider_type
         ORDER BY requests DESC
         LIMIT 20`,
        [orgId, todayStart]
      ),
      this.listQuotas(orgId)
    ]);

    const modelHealth: ModelHealthItem[] = healthRes.rows.map((r) => {
      const requests = toNum(r.requests);
      const errorCount = toNum(r.error_cnt);
      return {
        modelId: r.model_id,
        label: r.model_key,
        providerType: r.provider_type,
        requests,
        errorCount,
        successRate: requests > 0 ? Number(((requests - errorCount) / requests).toFixed(4)) : 1,
        avgLatencyMs: Math.round(toNum(r.avg_latency))
      };
    });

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
      quotaWarnings
    };
  }
}
