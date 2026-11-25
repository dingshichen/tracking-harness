-- 0002_sso_auth_codes.sql
-- Tracking Harness 统一浏览器单点登录一次性授权码表（PKCE S256）
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_sso_auth_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  client_type TEXT NOT NULL CHECK (client_type IN ('desktop', 'web')),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256' CHECK (code_challenge_method = 'S256'),
  device_label TEXT NOT NULL DEFAULT 'Workbench Client',
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_sso_auth_codes_user ON cc_sso_auth_codes (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cc_sso_auth_codes_expires ON cc_sso_auth_codes (expires_at);
