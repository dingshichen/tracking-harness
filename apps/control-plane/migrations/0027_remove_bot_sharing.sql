-- 0027_remove_bot_sharing.sql
-- 永久移除 Bot 分享与非所属人一对一私聊：
-- 1. 遵循 Expand-Contract 蓝绿兼容，清空 cc_bot_shares 并将 cc_bots.share_scope 统一归位为 private（暂保留列与表结构）
-- 2. 硬删除历史上非所属人与他人 Bot 产生的 bot_dm 会话及关联指针、运行态记录与非所属人隔离记忆
-- 作者: ding.shichen

-- 1. 清空指定成员分享名单，并将所有 Bot 的分享范围重置为仅所属人可用
DELETE FROM cc_bot_shares;

UPDATE cc_bots
SET share_scope = 'private',
    updated_at = NOW()
WHERE share_scope <> 'private';

-- 2. 清理指向非所属人 bot_dm 会话的最近活跃会话指针
UPDATE cc_user_cloud_preferences
SET last_active_session_id = NULL,
    last_session_updated_at = NULL,
    updated_at = NOW()
WHERE last_active_session_id IN (
  SELECT s.id
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
);

UPDATE cc_workspaces
SET last_active_session_id = NULL,
    last_session_updated_at = NULL,
    updated_at = NOW()
WHERE last_active_session_id IN (
  SELECT s.id
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
);

-- 3. 清理非所属人 bot_dm 关联的 Super-agent 副作用、发件箱、订阅、工单、决策、话题与触发器
DELETE FROM sa_effects
WHERE EXISTS (
  SELECT 1
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
    AND sa_effects.bot_id = s.bot_id
    AND (
      sa_effects.payload->>'sessionId' = s.id
      OR sa_effects.payload->>'threadKey' = 'chat:' || s.id
      OR sa_effects.payload->>'threadKey' LIKE 'chat:' || s.id || ':%'
      OR sa_effects.payload->'channel'->'address'->>'sessionId' = s.id
      OR sa_effects.payload->'channel'->>'thread' = 'chat:' || s.id
      OR sa_effects.payload->'channel'->>'thread' LIKE 'chat:' || s.id || ':%'
    )
);

DELETE FROM sa_outbox
WHERE EXISTS (
  SELECT 1
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
    AND sa_outbox.bot_id = s.bot_id
    AND (
      sa_outbox.channel->'address'->>'sessionId' = s.id
      OR sa_outbox.channel->>'thread' = 'chat:' || s.id
      OR sa_outbox.channel->>'thread' LIKE 'chat:' || s.id || ':%'
    )
);

DELETE FROM sa_subscriptions
WHERE EXISTS (
  SELECT 1
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
    AND sa_subscriptions.bot_id = s.bot_id
    AND (
      sa_subscriptions.thread_key = 'chat:' || s.id
      OR sa_subscriptions.thread_key LIKE 'chat:' || s.id || ':%'
    )
);

DELETE FROM sa_tickets
WHERE EXISTS (
  SELECT 1
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
    AND sa_tickets.bot_id = s.bot_id
    AND (
      sa_tickets.origin->'channel'->'address'->>'sessionId' = s.id
      OR sa_tickets.origin->'channel'->>'thread' = 'chat:' || s.id
      OR sa_tickets.origin->'channel'->>'thread' LIKE 'chat:' || s.id || ':%'
      OR EXISTS (
        SELECT 1
        FROM sa_triggers tr
        WHERE tr.id = sa_tickets.origin->>'triggerId'
          AND tr.conversation_id = s.id
      )
    )
);

DELETE FROM sa_decisions
WHERE EXISTS (
  SELECT 1
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
    AND sa_decisions.bot_id = s.bot_id
    AND (
      sa_decisions.thread_key = 'chat:' || s.id
      OR sa_decisions.thread_key LIKE 'chat:' || s.id || ':%'
    )
);

DELETE FROM sa_threads
WHERE EXISTS (
  SELECT 1
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
    AND sa_threads.bot_id = s.bot_id
    AND (
      sa_threads.thread_key = 'chat:' || s.id
      OR sa_threads.thread_key LIKE 'chat:' || s.id || ':%'
    )
);

DELETE FROM sa_triggers
WHERE conversation_id IN (
  SELECT s.id
  FROM cc_cloud_sessions s
  JOIN cc_bots b ON b.id = s.bot_id
  WHERE s.kind = 'bot_dm'
    AND s.owner_user_id <> b.owner_user_id
);

-- 4. 硬删除非所属人的 Bot 私聊隔离记忆（保留所属人私聊记忆与群聊记忆）
DELETE FROM cc_bot_memories m
USING cc_bots b
WHERE m.bot_id = b.id
  AND m.scope_type = 'user_dm'
  AND m.scope_id <> b.owner_user_id;

-- 5. 硬删除历史上所有非所属人的 bot_dm 私聊会话（外键 ON DELETE CASCADE 自动清理参与者、事件、附件与收件箱）
DELETE FROM cc_cloud_sessions s
USING cc_bots b
WHERE s.bot_id = b.id
  AND s.kind = 'bot_dm'
  AND s.owner_user_id <> b.owner_user_id;
