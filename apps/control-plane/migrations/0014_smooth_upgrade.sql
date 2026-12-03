-- 0014_smooth_upgrade.sql
-- 服务器零中断平滑升级与蓝绿双槽协同静态 DDL：
-- 1. 跨实例共享一次性 WS/SSE/PTY/VNC 票据表（仅存哈希）
-- 2. 分布式调度与后台巡检租约表
-- 3. 云端 Bot 收件箱执行实例归属标记
-- 4. 云端会话空间镜像摘要与平滑滚动升级状态字段
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_ws_tickets (
  ticket_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  workspace_id TEXT,
  session_id TEXT,
  terminal_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('ws', 'terminal', 'sse', 'vnc')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_ws_tickets_user_active
  ON cc_ws_tickets (user_id, consumed_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_cc_ws_tickets_expires_at
  ON cc_ws_tickets (expires_at);

CREATE TABLE IF NOT EXISTS cc_control_plane_leases (
  lease_key TEXT PRIMARY KEY,
  holder_instance_id TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE cc_bot_inbox
  ADD COLUMN IF NOT EXISTS worker_instance_id TEXT;

CREATE INDEX IF NOT EXISTS idx_cc_bot_inbox_processing_lease
  ON cc_bot_inbox (status, lease_expires_at);

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS sandbox_image_id TEXT;

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS upgrade_state TEXT NOT NULL DEFAULT 'current'
    CHECK (upgrade_state IN ('current', 'pending', 'upgrading', 'failed'));

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS upgrade_requested_at TIMESTAMPTZ;

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS upgrade_error TEXT;

CREATE INDEX IF NOT EXISTS idx_cc_cloud_sessions_upgrade_state
  ON cc_cloud_sessions (org_id, upgrade_state, space_status);
