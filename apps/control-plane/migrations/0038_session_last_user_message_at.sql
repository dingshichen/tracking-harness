-- 0038_session_last_user_message_at.sql
-- 为云端会话表新增 last_user_message_at 字段，支持普通会话按用户最后一次发送消息时间降序排列，
-- 同时保持 IM 会话（bot_dm / user_dm / group）按 updated_at 降序排列的现有口径。
-- 作者: ding.shichen

ALTER TABLE cc_cloud_sessions
  ADD COLUMN IF NOT EXISTS last_user_message_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_cc_cloud_sessions_direct_sort
  ON cc_cloud_sessions (org_id, owner_user_id, last_user_message_at DESC, created_at DESC)
  WHERE COALESCE(kind, 'direct') = 'direct';

-- 回填存量普通会话的 last_user_message_at：优先取离线快照中的 session.lastUserMessageAt，
-- 其次取快照事件流中最近一条 message.user 事件的 timestamp；无消息记录的会话保持 NULL（排序回退至 created_at）。
UPDATE cc_cloud_sessions s
SET last_user_message_at = COALESCE(
  NULLIF(snap.detail_json #>> '{session,lastUserMessageAt}', '')::TIMESTAMPTZ,
  (
    SELECT MAX((ev ->> 'timestamp')::TIMESTAMPTZ)
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(snap.detail_json -> 'events') = 'array'
          THEN snap.detail_json -> 'events'
        ELSE '[]'::JSONB
      END
    ) AS ev
    WHERE ev #>> '{event,type}' = 'message.user'
      AND NULLIF(ev ->> 'timestamp', '') IS NOT NULL
  )
)
FROM cc_cloud_session_snapshots snap
WHERE snap.session_id = s.id
  AND COALESCE(s.kind, 'direct') = 'direct'
  AND s.last_user_message_at IS NULL;
