-- 0006_org_web_tools.sql
-- 新增组织级联网工具供应商表、调用统计日志表，并在 cc_organizations 扩展联网工具策略配置字段
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS web_tools_config_json JSONB NOT NULL DEFAULT '{"enabled":false,"searchEnabled":true,"fetchEnabled":true,"defaultSearchProviderId":null,"defaultFetchProviderId":null,"fallbackSearchProviderIds":[],"fallbackFetchProviderIds":[],"defaultSearchCount":10,"defaultLocalization":"","maxFetchContentChars":40000,"timeoutMs":20000,"allowDomainPatterns":[],"denyDomainPatterns":[]}'::JSONB;

UPDATE cc_organizations
SET web_tools_config_json = '{"enabled":false,"searchEnabled":true,"fetchEnabled":true,"defaultSearchProviderId":null,"defaultFetchProviderId":null,"fallbackSearchProviderIds":[],"fallbackFetchProviderIds":[],"defaultSearchCount":10,"defaultLocalization":"","maxFetchContentChars":40000,"timeoutMs":20000,"allowDomainPatterns":[],"denyDomainPatterns":[]}'::JSONB
WHERE web_tools_config_json IS NULL;

CREATE TABLE IF NOT EXISTS cc_web_tool_providers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('deepseek', 'tavily', 'exa', 'brave', 'jina', 'firecrawl', 'custom_http')),
  base_url TEXT,
  credential_source TEXT NOT NULL DEFAULT 'direct' CHECK (credential_source IN ('direct', 'env', 'linked_llm_provider')),
  linked_llm_provider_id TEXT REFERENCES cc_providers(id) ON DELETE SET NULL,
  api_key_encrypted TEXT,
  api_key_masked TEXT,
  api_key_env TEXT,
  extra_config_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  remark TEXT,
  last_checked_at TIMESTAMPTZ,
  last_check_status TEXT CHECK (last_check_status IN ('ok', 'error')),
  last_check_latency_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_web_tool_providers_org
  ON cc_web_tool_providers (org_id, enabled, created_at DESC);

CREATE TABLE IF NOT EXISTS cc_web_tool_usage_logs (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  session_id TEXT,
  tool_name TEXT NOT NULL CHECK (tool_name IN ('web_search', 'web_fetch')),
  provider_id TEXT,
  provider_type TEXT NOT NULL,
  query_or_domain TEXT NOT NULL DEFAULT '',
  result_count INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER NOT NULL DEFAULT 200,
  status TEXT NOT NULL CHECK (status IN ('ok', 'not_found', 'denied', 'error')),
  error_code TEXT,
  estimated_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  call_source TEXT NOT NULL DEFAULT 'interactive' CHECK (call_source IN ('interactive', 'routine')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_web_tool_usage_logs_org_created
  ON cc_web_tool_usage_logs (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cc_web_tool_usage_logs_user_created
  ON cc_web_tool_usage_logs (org_id, user_id, created_at DESC);
