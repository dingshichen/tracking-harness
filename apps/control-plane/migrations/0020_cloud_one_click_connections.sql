-- 0020_cloud_one_click_connections.sql
-- 云端受控一键连接（GitHub OAuth / PAT 退路）账号元数据与桌面端回调字段静态 DDL
-- 作者: ding.shichen

ALTER TABLE cc_mcp_oauth_connections
  ADD COLUMN IF NOT EXISTS provider_id TEXT;

ALTER TABLE cc_mcp_oauth_connections
  ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT 'oauth'
    CHECK (auth_method IN ('oauth', 'pat'));

ALTER TABLE cc_mcp_oauth_connections
  ADD COLUMN IF NOT EXISTS account_login TEXT;

ALTER TABLE cc_mcp_oauth_connections
  ADD COLUMN IF NOT EXISTS account_name TEXT;

ALTER TABLE cc_mcp_oauth_connections
  ADD COLUMN IF NOT EXISTS account_avatar_url TEXT;

CREATE INDEX IF NOT EXISTS idx_cc_mcp_oauth_conn_provider
  ON cc_mcp_oauth_connections (org_id, user_id, provider_id);

ALTER TABLE cc_mcp_oauth_states
  ADD COLUMN IF NOT EXISTS loopback_uri TEXT;

-- 回填既有远程 MCP OAuth 连接的认证方式
UPDATE cc_mcp_oauth_connections
SET auth_method = 'oauth'
WHERE auth_method IS NULL OR auth_method = '';
