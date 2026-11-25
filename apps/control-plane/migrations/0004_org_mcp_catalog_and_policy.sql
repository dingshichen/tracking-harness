-- 0004_org_mcp_catalog_and_policy.sql
-- 新增组织推荐 MCP 连接器目录表，并在 cc_organizations 扩展云沙箱 MCP 安全策略配置字段
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS mcp_policy_json JSONB NOT NULL DEFAULT '{"allowCustomMcpInSandbox":true,"allowedTransports":["stdio","sse","streamable_http"],"allowedStdioCommands":[],"blockedStdioCommands":[],"allowedRemoteHostPatterns":[]}'::JSONB;

UPDATE cc_organizations
SET mcp_policy_json = '{"allowCustomMcpInSandbox":true,"allowedTransports":["stdio","sse","streamable_http"],"allowedStdioCommands":[],"blockedStdioCommands":[],"allowedRemoteHostPatterns":[]}'::JSONB
WHERE mcp_policy_json IS NULL;

CREATE TABLE IF NOT EXISTS cc_org_mcp_catalog (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'developer' CHECK (category IN ('docs', 'filesystem', 'developer', 'browser', 'web', 'data', 'custom')),
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'sse', 'streamable_http')),
  command TEXT,
  args_json JSONB NOT NULL DEFAULT '[]'::JSONB,
  env_encrypted TEXT,
  env_masked_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  secret_env_keys_json JSONB NOT NULL DEFAULT '[]'::JSONB,
  url TEXT,
  headers_encrypted TEXT,
  headers_masked_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  secret_header_keys_json JSONB NOT NULL DEFAULT '[]'::JSONB,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_org_mcp_catalog_org ON cc_org_mcp_catalog (org_id, enabled, created_at DESC);
