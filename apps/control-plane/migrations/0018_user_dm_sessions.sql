-- 0018_user_dm_sessions.sql
-- 云端人与人一对一即时通讯会话（user_dm）、参与者个人隐藏/清空水位与无沙箱聊天附件持久化静态 DDL
-- 作者: ding.shichen

-- 1. 扩展会话形态约束以支持人与人一对一即时通讯（user_dm）
ALTER TABLE cc_cloud_sessions
  DROP CONSTRAINT IF EXISTS cc_cloud_sessions_kind_check;

ALTER TABLE cc_cloud_sessions
  ADD CONSTRAINT cc_cloud_sessions_kind_check
  CHECK (kind IN ('direct', 'bot_dm', 'user_dm', 'group'));

-- 2. 为 user_dm 增加确定性配对键与组织内唯一约束（消除并发重复创建）
ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS dm_pair_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cc_cloud_sessions_user_dm_pair
  ON cc_cloud_sessions (org_id, dm_pair_key)
  WHERE kind = 'user_dm' AND dm_pair_key IS NOT NULL;

-- 3. 参与者个人隐藏标记与历史清空水位（单向删除对话记录不影响对方历史）
ALTER TABLE cc_session_participants
  ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_session_participants
  ADD COLUMN IF NOT EXISTS cleared_before_seq INTEGER NOT NULL DEFAULT 0;

-- 4. 无 Bot 聊天会话（如 user_dm 与纯人类群聊）附件持久化表
CREATE TABLE IF NOT EXISTS cc_chat_attachments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  uploader_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  data_base64 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_chat_attachments_session
  ON cc_chat_attachments (session_id, created_at DESC);
