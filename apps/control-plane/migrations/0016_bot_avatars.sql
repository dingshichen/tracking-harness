-- 0016_bot_avatars.sql
-- 云端 Bot 预置形象/颜色与自上传头像静态 DDL 及历史 Bot 默认头像回填
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_bot_avatars (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  bot_id TEXT REFERENCES cc_bots(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
  data_base64 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_bot_avatars_org_bot
  ON cc_bot_avatars (org_id, bot_id);

CREATE INDEX IF NOT EXISTS idx_cc_bot_avatars_owner_unattached
  ON cc_bot_avatars (owner_user_id, created_at DESC)
  WHERE bot_id IS NULL;

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS avatar_kind TEXT NOT NULL DEFAULT 'preset'
    CHECK (avatar_kind IN ('preset', 'upload'));

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS avatar_preset_id TEXT NOT NULL DEFAULT 'spark';

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS avatar_color TEXT NOT NULL DEFAULT 'terracotta';

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS avatar_asset_id TEXT REFERENCES cc_bot_avatars(id) ON DELETE SET NULL;

-- 回填既有 Bot 的默认预置形象与颜色
UPDATE cc_bots
SET avatar_kind = COALESCE(NULLIF(avatar_kind, ''), 'preset'),
    avatar_preset_id = COALESCE(NULLIF(avatar_preset_id, ''), 'spark'),
    avatar_color = COALESCE(NULLIF(avatar_color, ''), 'terracotta')
WHERE avatar_kind IS NULL
   OR avatar_kind = ''
   OR avatar_preset_id IS NULL
   OR avatar_preset_id = ''
   OR avatar_color IS NULL
   OR avatar_color = '';
