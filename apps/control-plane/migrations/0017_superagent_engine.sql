-- 0017_superagent_engine.sql
-- Super-agent 双层架构领域表、聊天话题索引、行级序号计数器与模型分层静态 DDL（Expand 阶段）
-- 作者: ding.shichen

-- 1. 聊天事件行级序号计数器与话题索引（消除 MAX(seq)+1 并发竞态）
ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS last_seq INTEGER NOT NULL DEFAULT 0;

UPDATE cc_cloud_sessions s
SET last_seq = COALESCE(
  (SELECT MAX(e.seq) FROM cc_chat_events e WHERE e.session_id = s.id),
  0
);

ALTER TABLE cc_chat_events
  ADD COLUMN IF NOT EXISTS message_id TEXT;

ALTER TABLE cc_chat_events
  ADD COLUMN IF NOT EXISTS thread_root_id TEXT;

CREATE INDEX IF NOT EXISTS idx_cc_chat_events_thread
  ON cc_chat_events (session_id, thread_root_id, seq)
  WHERE thread_root_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cc_chat_events_message
  ON cc_chat_events (session_id, message_id)
  WHERE message_id IS NOT NULL;

-- 2. 群聊成员级置顶/归档与私聊唯一约束（消除群成员状态互相覆盖及并发重复建私聊）
ALTER TABLE cc_session_participants
  ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_session_participants
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cc_cloud_sessions_bot_dm
  ON cc_cloud_sessions (bot_id, owner_user_id)
  WHERE kind = 'bot_dm';

-- 3. 组织级 Router/Worker 模型分层与单 Bot 并发槽位配置
ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS bot_router_model_id TEXT REFERENCES cc_models(id) ON DELETE SET NULL;

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS bot_router_reasoning_effort TEXT
    CHECK (bot_router_reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh', 'max'));

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS bot_max_workers INTEGER NOT NULL DEFAULT 3
    CHECK (bot_max_workers BETWEEN 1 AND 16);

-- 4. Super-agent 核心领域表
CREATE TABLE IF NOT EXISTS sa_triggers (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  actor_id TEXT,
  human BOOLEAN NOT NULL,
  addressed TEXT CHECK (addressed IN ('mention', 'direct')),
  conversation_id TEXT,
  text TEXT NOT NULL,
  value JSONB NOT NULL,
  disposition JSONB NOT NULL DEFAULT '{}'::jsonb,
  at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sa_triggers_bot_at
  ON sa_triggers (bot_id, at DESC);

CREATE TABLE IF NOT EXISTS sa_trigger_threads (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  thread_key TEXT NOT NULL,
  trigger_id TEXT NOT NULL REFERENCES sa_triggers(id) ON DELETE CASCADE,
  at TIMESTAMPTZ NOT NULL,
  human BOOLEAN NOT NULL,
  PRIMARY KEY (bot_id, thread_key, trigger_id)
);

CREATE INDEX IF NOT EXISTS idx_sa_trigger_threads_lookup
  ON sa_trigger_threads (bot_id, thread_key, at ASC);

CREATE TABLE IF NOT EXISTS sa_threads (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  thread_key TEXT NOT NULL,
  pending TEXT[] NOT NULL DEFAULT '{}',
  evaluating JSONB,
  correlated TEXT[] NOT NULL DEFAULT '{}',
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_id, thread_key)
);

CREATE INDEX IF NOT EXISTS idx_sa_threads_active
  ON sa_threads (bot_id)
  WHERE cardinality(pending) > 0 OR evaluating IS NOT NULL;

CREATE TABLE IF NOT EXISTS sa_decisions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  thread_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ignore', 'accept', 'answer', 'stop', 'unavailable')),
  value JSONB NOT NULL,
  at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sa_decisions_bot_thread
  ON sa_decisions (bot_id, thread_key, at DESC);

CREATE TABLE IF NOT EXISTS sa_tickets (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  short_name TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  mandate JSONB NOT NULL,
  channels JSONB NOT NULL DEFAULT '[]'::jsonb,
  attention JSONB,
  ended JSONB,
  execution JSONB,
  delivery_error JSONB,
  follows JSONB,
  answers JSONB,
  origin JSONB NOT NULL,
  inputs JSONB NOT NULL DEFAULT '[]'::jsonb,
  undelivered TEXT[] NOT NULL DEFAULT '{}',
  is_open BOOLEAN GENERATED ALWAYS AS (ended IS NULL) STORED,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sa_tickets_open
  ON sa_tickets (bot_id, created_at DESC)
  WHERE ended IS NULL;

CREATE TABLE IF NOT EXISTS sa_assignments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES sa_tickets(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'ended')),
  report JSONB,
  delivered_at TIMESTAMPTZ,
  idle_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  ended_reason TEXT,
  UNIQUE (ticket_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_sa_assignments_ticket
  ON sa_assignments (ticket_id, seq ASC);

CREATE TABLE IF NOT EXISTS sa_subscriptions (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  thread_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES sa_tickets(id) ON DELETE CASCADE,
  context BOOLEAN NOT NULL DEFAULT FALSE,
  bound BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_id, thread_key, ticket_id)
);

CREATE INDEX IF NOT EXISTS idx_sa_subscriptions_ticket
  ON sa_subscriptions (bot_id, ticket_id);

-- 5. 持久副作用队列与发件箱（支持同 kind+key 合并、实例租约 fencing 与最大重试）
CREATE TABLE IF NOT EXISTS sa_effects (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('assessment', 'launch', 'delivery', 'relay', 'notice', 'reply', 'stop')),
  key TEXT NOT NULL,
  payload JSONB NOT NULL,
  seq BIGSERIAL,
  generation INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  due_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  PRIMARY KEY (bot_id, kind, key)
);

CREATE INDEX IF NOT EXISTS idx_sa_effects_due
  ON sa_effects (due_at ASC)
  WHERE lease_owner IS NULL;

CREATE TABLE IF NOT EXISTS sa_outbox (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  ticket_id TEXT,
  channel JSONB NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('acknowledgement', 'reply', 'attention', 'notice')),
  text TEXT NOT NULL,
  attention_id TEXT,
  question TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'dropped')),
  order_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TIMESTAMPTZ,
  dropped_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sa_outbox_pending
  ON sa_outbox (bot_id, order_key, created_at ASC)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS sa_bot_runtime (
  bot_id TEXT PRIMARY KEY REFERENCES cc_bots(id) ON DELETE CASCADE,
  router_session_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. 数据回填：为存量 Bot 初始化运行态并收敛旧引擎遗留挂起项（保留旧表以兼容蓝绿 Expand 阶段）
INSERT INTO sa_bot_runtime (bot_id, router_session_id, policy_version)
  SELECT id, 'sa-router', 'v1' FROM cc_bots
  ON CONFLICT (bot_id) DO NOTHING;

UPDATE cc_bot_inbox
SET status = 'failed', last_error = 'superseded_by_superagent', updated_at = NOW()
WHERE status IN ('pending', 'processing');

UPDATE cc_bot_decisions
SET status = 'rejected', updated_at = NOW()
WHERE status = 'pending';
