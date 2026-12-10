-- 0031_bot_dm_sandbox_uploads.sql
-- Bot 私聊沙箱上传附件的元数据持久化表（支持跨进程重启、蓝绿换槽与无内存淘汰上限的发送校验，不重复存储文件内容）
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_bot_dm_sandbox_uploads (
  id TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  uploader_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, id)
);

CREATE INDEX IF NOT EXISTS idx_cc_bot_dm_sandbox_uploads_lookup
  ON cc_bot_dm_sandbox_uploads (org_id, session_id, uploader_user_id, id);

CREATE INDEX IF NOT EXISTS idx_cc_bot_dm_sandbox_uploads_created
  ON cc_bot_dm_sandbox_uploads (created_at DESC);
