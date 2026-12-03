-- 0013_bot_sharing_and_memory_isolation.sql
-- Bot 创建者归属与按需分享（私密/指定成员/全组织），以及按「Bot + 用户私聊 / 群聊会话」隔离长期记忆静态 DDL
-- 作者: ding.shichen

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS share_scope TEXT NOT NULL DEFAULT 'private'
    CHECK (share_scope IN ('private', 'users', 'org'));

CREATE TABLE IF NOT EXISTS cc_bot_shares (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_cc_bot_shares_user
  ON cc_bot_shares (user_id, bot_id);

CREATE TABLE IF NOT EXISTS cc_bot_memories (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user_dm', 'group_session')),
  scope_id TEXT NOT NULL,
  memory_content TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_id, scope_type, scope_id)
);

CREATE INDEX IF NOT EXISTS idx_cc_bot_memories_lookup
  ON cc_bot_memories (bot_id, scope_type, scope_id);

-- 回填既有 Bot 的历史长期记忆至创建者个人私聊记忆作用域，避免升级后丢失
INSERT INTO cc_bot_memories (bot_id, scope_type, scope_id, memory_content, updated_at)
SELECT id, 'user_dm', owner_user_id, memory_content, updated_at
FROM cc_bots
WHERE COALESCE(memory_content, '') <> ''
ON CONFLICT (bot_id, scope_type, scope_id) DO NOTHING;
