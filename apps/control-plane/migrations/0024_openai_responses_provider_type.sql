-- 0024_openai_responses_provider_type.sql
-- 扩展 cc_providers.type 协议约束支持 'openai-responses'，并回填模型目录 suggested_provider_types。
-- 作者: ding.shichen

ALTER TABLE cc_providers
  DROP CONSTRAINT IF EXISTS cc_providers_type_check;

ALTER TABLE cc_providers
  ADD CONSTRAINT cc_providers_type_check
  CHECK (type IN ('anthropic', 'openai', 'openai-responses', 'google-genai', 'deepseek', 'mock'));

UPDATE cc_model_catalog
SET suggested_provider_types = suggested_provider_types || '["openai-responses"]'::JSONB
WHERE suggested_provider_types @> '["openai"]'::JSONB
  AND NOT (suggested_provider_types @> '["openai-responses"]'::JSONB);
