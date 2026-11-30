-- 为中控 LLM 调用流水表补充执行批次 run_id 与流式首字耗时 ttft_ms 诊断列
-- @author ding.shichen

ALTER TABLE cc_llm_usage_logs ADD COLUMN IF NOT EXISTS run_id TEXT;
ALTER TABLE cc_llm_usage_logs ADD COLUMN IF NOT EXISTS ttft_ms INTEGER;

CREATE INDEX IF NOT EXISTS idx_cc_usage_run_id ON cc_llm_usage_logs (run_id);
