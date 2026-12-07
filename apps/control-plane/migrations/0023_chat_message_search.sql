-- 0023_chat_message_search.sql
-- 云端 Bot 私聊、群聊与成员一对一历史消息内容检索列、部分索引与存量数据回填静态 DDL
-- 作者: ding.shichen

ALTER TABLE cc_chat_events
  ADD COLUMN IF NOT EXISTS event_type TEXT;

ALTER TABLE cc_chat_events
  ADD COLUMN IF NOT EXISTS search_text TEXT;

UPDATE cc_chat_events
SET event_type = event_json->>'type'
WHERE event_type IS NULL;

UPDATE cc_chat_events
SET search_text = NULLIF(
  CONCAT_WS(
    chr(10),
    NULLIF(BTRIM(COALESCE(event_json->>'content', ''), E' \t\r\n'), ''),
    (
      SELECT NULLIF(
        STRING_AGG(NULLIF(BTRIM(COALESCE(att->>'name', ''), E' \t\r\n'), ''), ' '),
        ''
      )
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(event_json->'attachments') = 'array'
            THEN event_json->'attachments'
          ELSE '[]'::jsonb
        END
      ) AS att
    )
  ),
  ''
)
WHERE event_type IN ('message.user', 'message.completed')
  AND search_text IS NULL;

UPDATE cc_chat_events
SET search_text = NULLIF(
  CONCAT_WS(
    chr(10),
    NULLIF(BTRIM(COALESCE(event_json->'artifact'->>'title', ''), E' \t\r\n'), ''),
    NULLIF(BTRIM(COALESCE(event_json->'artifact'->>'content', ''), E' \t\r\n'), '')
  ),
  ''
)
WHERE event_type = 'artifact.emitted'
  AND COALESCE(event_json->'artifact'->>'deliveryRole', 'final') <> 'intermediate'
  AND search_text IS NULL;

CREATE INDEX IF NOT EXISTS idx_cc_chat_events_searchable
  ON cc_chat_events (session_id, seq DESC)
  WHERE search_text IS NOT NULL;
