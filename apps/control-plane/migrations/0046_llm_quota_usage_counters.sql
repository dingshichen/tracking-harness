-- 0046_llm_quota_usage_counters.sql
-- 组织托管模型配额周期用量预聚合计数器表、增量归档标记与历史流水静态回填（Issue #844）。
-- 使 reserveQuota 与配额进度查询在持行锁期间通过主键 O(1) 点查获取当期已计费 Token 与费用，
-- 读成本独立于当期 cc_llm_usage_logs 流水总量，且完全采用静态 PostgreSQL DDL（兼容外部 PG 与 PGlite）。
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_llm_quota_usage_counters (
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('org', 'user', 'workspace', 'model')),
  target_id TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('daily', 'monthly')),
  period_start TIMESTAMPTZ NOT NULL,
  used_tokens BIGINT NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
  used_cost_usd NUMERIC(14, 6) NOT NULL DEFAULT 0 CHECK (used_cost_usd >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, target_type, target_id, period, period_start)
);

ALTER TABLE cc_llm_usage_logs
  ADD COLUMN IF NOT EXISTS quota_counter_applied BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_cc_usage_logs_unapplied_quota
  ON cc_llm_usage_logs (org_id, created_at)
  WHERE quota_counter_applied = FALSE AND billing_source = 'org';

-- 历史未归档的已计费组织模型流水回填（幂等：仅累加 quota_counter_applied = FALSE 的行）
WITH billable AS (
  SELECT org_id,
         user_id,
         workspace_id,
         model_id,
         total_tokens,
         cost_usd,
         (date_trunc('day', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS day_start,
         (date_trunc('month', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS month_start
  FROM cc_llm_usage_logs
  WHERE quota_counter_applied = FALSE
    AND billing_source = 'org'
    AND (status = 'ok' OR (status = 'error' AND (total_tokens > 0 OR cost_usd > 0)))
),
expanded AS (
  SELECT org_id, 'org'::TEXT AS target_type, org_id AS target_id, 'daily'::TEXT AS period, day_start AS period_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'org'::TEXT, org_id, 'monthly'::TEXT, month_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'user'::TEXT, user_id, 'daily'::TEXT, day_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'user'::TEXT, user_id, 'monthly'::TEXT, month_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'workspace'::TEXT, workspace_id, 'daily'::TEXT, day_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'workspace'::TEXT, workspace_id, 'monthly'::TEXT, month_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'model'::TEXT, model_id, 'daily'::TEXT, day_start, total_tokens, cost_usd FROM billable
  UNION ALL
  SELECT org_id, 'model'::TEXT, model_id, 'monthly'::TEXT, month_start, total_tokens, cost_usd FROM billable
),
aggregated AS (
  SELECT org_id,
         target_type,
         target_id,
         period,
         period_start,
         COALESCE(SUM(total_tokens), 0)::BIGINT AS delta_tokens,
         COALESCE(SUM(cost_usd), 0)::NUMERIC(14, 6) AS delta_cost_usd
  FROM expanded
  GROUP BY org_id, target_type, target_id, period, period_start
  ORDER BY org_id, target_type, target_id, period, period_start
)
INSERT INTO cc_llm_quota_usage_counters
  (org_id, target_type, target_id, period, period_start, used_tokens, used_cost_usd, updated_at)
SELECT org_id, target_type, target_id, period, period_start, delta_tokens, delta_cost_usd, NOW()
FROM aggregated
WHERE delta_tokens > 0 OR delta_cost_usd > 0
ON CONFLICT (org_id, target_type, target_id, period, period_start) DO UPDATE SET
  used_tokens = cc_llm_quota_usage_counters.used_tokens + EXCLUDED.used_tokens,
  used_cost_usd = cc_llm_quota_usage_counters.used_cost_usd + EXCLUDED.used_cost_usd,
  updated_at = NOW();

UPDATE cc_llm_usage_logs
SET quota_counter_applied = TRUE
WHERE quota_counter_applied = FALSE;
