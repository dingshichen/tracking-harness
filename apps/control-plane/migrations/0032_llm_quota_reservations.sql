-- 0032_llm_quota_reservations.sql
-- 组织托管模型硬配额在途预留表：在请求放行前于数据库事务内原子占用估算额度，
-- 请求完成或失败记账时同事务原子释放，避免并发请求与单次大请求突破硬配额上限。
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_llm_quota_reservations (
  request_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  billing_source TEXT NOT NULL CHECK (billing_source IN ('org', 'personal_byok')),
  reserved_tokens BIGINT NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  reserved_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_quota_res_org_exp
  ON cc_llm_quota_reservations (org_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_cc_quota_res_user_exp
  ON cc_llm_quota_reservations (org_id, user_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_cc_quota_res_model_exp
  ON cc_llm_quota_reservations (org_id, model_id, expires_at);
