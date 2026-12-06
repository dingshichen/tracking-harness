-- 0019_bot_admin_status.sql
-- 云端 Bot 组织级停用状态与管理员处置元信息静态 DDL（Expand 阶段）
-- 作者: ding.shichen

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'disabled'));

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS disabled_by_user_id TEXT REFERENCES cc_users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_cc_bots_org_status_created
  ON cc_bots (org_id, status, created_at DESC, id DESC);
