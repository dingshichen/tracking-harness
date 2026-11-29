-- 0008_workspace_last_session.sql
-- 为工作区记录跨设备可恢复的最近活跃云端会话 ID 及更新时间
-- 作者: ding.shichen

ALTER TABLE cc_workspaces
  ADD COLUMN IF NOT EXISTS last_active_session_id TEXT;

ALTER TABLE cc_workspaces
  ADD COLUMN IF NOT EXISTS last_session_updated_at TIMESTAMPTZ;

UPDATE cc_workspaces
  SET last_session_updated_at = NULL
  WHERE last_active_session_id IS NULL AND last_session_updated_at IS NOT NULL;
