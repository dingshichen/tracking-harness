-- 0042_llm_usage_reasoning_effort.sql
-- 为 LLM 调用流水记录实际生效的推理强度档位，历史记录保持 NULL
-- 作者: ding.shichen

ALTER TABLE cc_llm_usage_logs
  ADD COLUMN IF NOT EXISTS reasoning_effort TEXT
  CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh', 'max'));
