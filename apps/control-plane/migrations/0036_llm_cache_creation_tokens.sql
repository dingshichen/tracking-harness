-- 0036_llm_cache_creation_tokens.sql
-- 为 LLM 调用用量日志表增加缓存写入 Token 列，用于精确区分缓存命中折扣、缓存写入加价与未缓存输入成本
-- 作者: ding.shichen

ALTER TABLE cc_llm_usage_logs
  ADD COLUMN IF NOT EXISTS cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0;
