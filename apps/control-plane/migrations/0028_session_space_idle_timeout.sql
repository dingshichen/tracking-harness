-- 0028_session_space_idle_timeout.sql
-- 组织级云端会话空间闲置自动停机时长配置与运行中空间活跃时间索引
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS session_space_idle_timeout_minutes INTEGER NOT NULL DEFAULT 30;

CREATE INDEX IF NOT EXISTS idx_cc_cloud_sessions_running_active
  ON cc_cloud_sessions (space_status, last_active_at)
  WHERE space_id IS NOT NULL AND space_status = 'running';
