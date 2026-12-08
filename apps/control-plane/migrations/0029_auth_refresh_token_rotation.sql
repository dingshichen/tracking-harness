-- 0029_auth_refresh_token_rotation.sql
-- 刷新令牌族标识与已轮换旧令牌历史表（支持原子 CAS 轮换与复用吊销检测）
-- 作者: ding.shichen

ALTER TABLE cc_auth_sessions
  ADD COLUMN IF NOT EXISTS family_id TEXT;

UPDATE cc_auth_sessions
  SET family_id = id
  WHERE family_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_cc_auth_sessions_family
  ON cc_auth_sessions (family_id);

CREATE TABLE IF NOT EXISTS cc_auth_rotated_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES cc_auth_sessions(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cc_auth_rotated_rt_session
  ON cc_auth_rotated_refresh_tokens (session_id);

CREATE INDEX IF NOT EXISTS idx_cc_auth_rotated_rt_expires
  ON cc_auth_rotated_refresh_tokens (expires_at);
