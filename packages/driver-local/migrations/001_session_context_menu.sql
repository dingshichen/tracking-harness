-- 001_session_context_menu.sql (SQLite)
-- 为会话增加未读、置顶、归档与分组字段，并建立自定义分组表
-- @author ding.shichen

CREATE TABLE IF NOT EXISTS session_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE sessions ADD COLUMN is_unread INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN group_id TEXT;

CREATE INDEX IF NOT EXISTS idx_sessions_group_id ON sessions (group_id);

-- 回填既有会话记录的默认状态值
UPDATE sessions
SET
  is_unread = COALESCE(is_unread, 0),
  is_pinned = COALESCE(is_pinned, 0),
  is_archived = COALESCE(is_archived, 0)
WHERE is_unread IS NULL OR is_pinned IS NULL OR is_archived IS NULL;
