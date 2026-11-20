-- 001_session_context_menu.sql (PostgreSQL)
-- 为会话增加未读、置顶、归档与分组字段，并建立自定义分组表
-- @author ding.shichen

CREATE TABLE IF NOT EXISTS th_session_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE th_sessions ADD COLUMN IF NOT EXISTS is_unread BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE th_sessions ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE th_sessions ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE th_sessions ADD COLUMN IF NOT EXISTS group_id TEXT;

CREATE INDEX IF NOT EXISTS idx_th_sessions_group_id ON th_sessions (group_id);

-- 回填既有会话记录的默认状态值
UPDATE th_sessions
SET
  is_unread = COALESCE(is_unread, FALSE),
  is_pinned = COALESCE(is_pinned, FALSE),
  is_archived = COALESCE(is_archived, FALSE)
WHERE is_unread IS NULL OR is_pinned IS NULL OR is_archived IS NULL;
