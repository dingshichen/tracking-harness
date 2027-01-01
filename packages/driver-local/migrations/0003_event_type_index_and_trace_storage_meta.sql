-- 事件类型倒序索引与执行追踪载荷空间记账表及触发器（静态 DDL，无动态 SQL）
-- @author ding.shichen

CREATE INDEX IF NOT EXISTS idx_event_log_session_type_seq
  ON event_log (
    session_id,
    (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END),
    seq DESC
  );

DROP INDEX IF EXISTS idx_trace_spans_payload_fifo;
CREATE INDEX idx_trace_spans_payload_fifo
  ON trace_spans (started_at ASC, seq ASC, span_id ASC)
  WHERE has_full_payload = 1;

CREATE TABLE IF NOT EXISTS trace_storage_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  full_span_count INTEGER NOT NULL DEFAULT 0,
  total_payload_bytes INTEGER NOT NULL DEFAULT 0
);

INSERT INTO trace_storage_meta (id, full_span_count, total_payload_bytes)
SELECT 1, agg.full_span_count, agg.total_payload_bytes
FROM (
  SELECT
    COUNT(*) AS full_span_count,
    COALESCE(SUM(payload_bytes), 0) AS total_payload_bytes
  FROM trace_spans
  WHERE has_full_payload = 1
) AS agg
WHERE NOT EXISTS (SELECT 1 FROM trace_storage_meta WHERE id = 1);

CREATE TRIGGER IF NOT EXISTS trg_trace_spans_payload_ai
AFTER INSERT ON trace_spans
WHEN NEW.has_full_payload = 1
BEGIN
  UPDATE trace_storage_meta
  SET full_span_count = MAX(0, full_span_count + 1),
      total_payload_bytes = MAX(0, total_payload_bytes + NEW.payload_bytes)
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_trace_spans_payload_au
AFTER UPDATE OF has_full_payload, payload_bytes ON trace_spans
WHEN OLD.has_full_payload <> NEW.has_full_payload OR OLD.payload_bytes <> NEW.payload_bytes
BEGIN
  UPDATE trace_storage_meta
  SET full_span_count = MAX(
        0,
        full_span_count
          + (CASE WHEN NEW.has_full_payload = 1 THEN 1 ELSE 0 END)
          - (CASE WHEN OLD.has_full_payload = 1 THEN 1 ELSE 0 END)
      ),
      total_payload_bytes = MAX(
        0,
        total_payload_bytes
          + (CASE WHEN NEW.has_full_payload = 1 THEN NEW.payload_bytes ELSE 0 END)
          - (CASE WHEN OLD.has_full_payload = 1 THEN OLD.payload_bytes ELSE 0 END)
      )
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_trace_spans_payload_ad
AFTER DELETE ON trace_spans
WHEN OLD.has_full_payload = 1
BEGIN
  UPDATE trace_storage_meta
  SET full_span_count = MAX(0, full_span_count - 1),
      total_payload_bytes = MAX(0, total_payload_bytes - OLD.payload_bytes)
  WHERE id = 1;
END;
