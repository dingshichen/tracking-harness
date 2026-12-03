-- 0011_bots_groups_and_inbox.sql
-- 云端 Bot 身份与长期记忆、人与多 Bot 群聊成员及权威会话日志、收件箱调度与非阻塞拍板短卡片静态 DDL
-- 作者: ding.shichen

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'direct'
    CHECK (kind IN ('direct', 'bot_dm', 'group'));

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS bot_id TEXT;

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS last_message_preview TEXT;

ALTER TABLE cc_cloud_sessions
  ALTER COLUMN space_id DROP NOT NULL;

ALTER TABLE cc_cloud_sessions
  ALTER COLUMN internal_token_encrypted DROP NOT NULL;

ALTER TABLE cc_routines
  ADD COLUMN IF NOT EXISTS bot_id TEXT;

ALTER TABLE cc_routines
  ADD COLUMN IF NOT EXISTS target_session_id TEXT;

ALTER TABLE cc_routines
  ADD COLUMN IF NOT EXISTS run_at TIMESTAMPTZ;

ALTER TABLE cc_routines
  ADD COLUMN IF NOT EXISTS one_shot BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS cc_bots (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  memory_content TEXT NOT NULL DEFAULT '',
  dm_session_id TEXT NOT NULL,
  runtime_space_id TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_bots_org_owner
  ON cc_bots (org_id, owner_user_id, created_at ASC);

CREATE TABLE IF NOT EXISTS cc_session_participants (
  session_id TEXT NOT NULL REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  participant_type TEXT NOT NULL CHECK (participant_type IN ('user', 'bot')),
  participant_id TEXT NOT NULL,
  added_by_user_id TEXT REFERENCES cc_users(id) ON DELETE SET NULL,
  is_unread BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, participant_type, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_cc_session_participants_lookup
  ON cc_session_participants (participant_type, participant_id, session_id);

CREATE TABLE IF NOT EXISTS cc_chat_events (
  session_id TEXT NOT NULL REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_json JSONB NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_cc_chat_events_session_seq
  ON cc_chat_events (session_id, seq ASC);

CREATE TABLE IF NOT EXISTS cc_bot_inbox (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  trigger_user_id TEXT,
  invocation_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'routine_due', 'decision_resume')),
  payload_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_bot_inbox_pending
  ON cc_bot_inbox (status, available_at ASC);

CREATE INDEX IF NOT EXISTS idx_cc_bot_inbox_bot_session
  ON cc_bot_inbox (bot_id, session_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS cc_bot_decisions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES cc_cloud_sessions(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  bot_name TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  action_summary TEXT NOT NULL,
  consequence TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  reminded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_bot_decisions_session_recipient
  ON cc_bot_decisions (session_id, recipient_user_id, status);
