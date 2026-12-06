-- 0022_user_avatars.sql
-- 成员个人头像预置形象/颜色与自上传图片存储静态 DDL（未设置时保持 NULL 退回首字圆标）
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_user_avatars (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  is_attached BOOLEAN NOT NULL DEFAULT FALSE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
  data_base64 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_user_avatars_user_created
  ON cc_user_avatars (user_id, created_at DESC);

ALTER TABLE cc_users
  ADD COLUMN IF NOT EXISTS avatar_kind TEXT
    CHECK (avatar_kind IS NULL OR avatar_kind IN ('preset', 'upload'));

ALTER TABLE cc_users
  ADD COLUMN IF NOT EXISTS avatar_preset_id TEXT;

ALTER TABLE cc_users
  ADD COLUMN IF NOT EXISTS avatar_color TEXT;

ALTER TABLE cc_users
  ADD COLUMN IF NOT EXISTS avatar_asset_id TEXT REFERENCES cc_user_avatars(id) ON DELETE SET NULL;

-- 回填既有未设置头像的成员记录为 NULL，使其展示首字圆标
UPDATE cc_users
SET avatar_kind = NULL,
    avatar_preset_id = NULL,
    avatar_color = NULL,
    avatar_asset_id = NULL
WHERE avatar_kind IS NULL
   OR avatar_kind = '';
