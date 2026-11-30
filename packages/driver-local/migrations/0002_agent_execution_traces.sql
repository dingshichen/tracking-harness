-- Agent 执行追踪运行汇总表与步骤明细表（动静分离存储，支持 FIFO 擦除大体积载荷同时保留耗时骨架）
-- @author ding.shichen

CREATE TABLE IF NOT EXISTS trace_runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  trace_level TEXT NOT NULL DEFAULT 'summary',
  status TEXT NOT NULL,
  user_prompt_preview TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  completed_at TEXT,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  active_duration_ms INTEGER NOT NULL DEFAULT 0,
  wait_duration_ms INTEGER NOT NULL DEFAULT 0,
  llm_call_count INTEGER NOT NULL DEFAULT 0,
  llm_duration_ms INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  tool_duration_ms INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT,
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_trace_runs_session_started
  ON trace_runs (session_id, started_at ASC);

CREATE TABLE IF NOT EXISTS trace_spans (
  span_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  parent_span_id TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'root',
  name TEXT NOT NULL,
  step_index INTEGER,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  approval_wait_ms INTEGER,
  status TEXT NOT NULL,
  has_full_payload INTEGER NOT NULL DEFAULT 0,
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL,
  payload_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_trace_spans_run_seq
  ON trace_spans (run_id, seq ASC);

CREATE INDEX IF NOT EXISTS idx_trace_spans_session
  ON trace_spans (session_id);

CREATE INDEX IF NOT EXISTS idx_trace_spans_payload_fifo
  ON trace_spans (started_at ASC)
  WHERE has_full_payload = 1;
