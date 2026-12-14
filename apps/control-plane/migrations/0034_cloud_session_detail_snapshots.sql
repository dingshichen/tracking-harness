-- 0034_cloud_session_detail_snapshots.sql
-- 云端普通会话详情离线快照表，用于沙箱休眠后免唤醒只读浏览历史记录与离线导出
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_cloud_session_snapshots (
  session_id TEXT PRIMARY KEY REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL DEFAULT 0,
  detail_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_cloud_session_snapshots_org
  ON cc_cloud_session_snapshots (org_id, updated_at DESC);
