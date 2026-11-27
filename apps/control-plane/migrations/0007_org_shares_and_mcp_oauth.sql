-- 0007_org_shares_and_mcp_oauth.sql
-- 新增组织内受控只读分享快照表与远程 MCP OAuth 2.0 加密托管连接/状态表
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_org_shares (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  creator_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  creator_email TEXT NOT NULL,
  creator_display_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'artifact')),
  title TEXT NOT NULL,
  source_workspace_id TEXT,
  source_session_id TEXT,
  source_artifact_id TEXT,
  snapshot_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by_user_id TEXT REFERENCES cc_users(id) ON DELETE SET NULL,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_viewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_org_shares_org_created
  ON cc_org_shares (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cc_org_shares_creator
  ON cc_org_shares (org_id, creator_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cc_mcp_oauth_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  mcp_server_id TEXT NOT NULL,
  server_name TEXT NOT NULL,
  server_url TEXT NOT NULL,
  authorization_url TEXT NOT NULL,
  token_url TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret_encrypted TEXT,
  scopes_json JSONB NOT NULL DEFAULT '[]'::JSONB,
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  token_type TEXT NOT NULL DEFAULT 'Bearer',
  token_masked TEXT,
  expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'connected', 'expired', 'revoked', 'error')),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, user_id, mcp_server_id)
);

CREATE INDEX IF NOT EXISTS idx_cc_mcp_oauth_conn_org_user
  ON cc_mcp_oauth_connections (org_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS cc_mcp_oauth_states (
  state TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES cc_mcp_oauth_connections(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  mcp_server_id TEXT NOT NULL,
  code_verifier_encrypted TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'desktop')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_mcp_oauth_states_expires
  ON cc_mcp_oauth_states (expires_at);
