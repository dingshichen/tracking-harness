-- 0002_model_catalog_and_capabilities.sql
-- 新增知名大模型元数据目录表、同步状态表，并为 cc_models 扩展关联目录与能力字段
-- 作者: ding.shichen

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS catalog_model_id TEXT;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS supports_vision BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS supports_reasoning BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS supported_reasoning_efforts JSONB NOT NULL DEFAULT '[]'::JSONB;

-- 存量模型回填：为常见多模态视觉与推理模型补齐初始能力标志
UPDATE cc_models
SET supports_vision = TRUE
WHERE supports_vision = FALSE
  AND (
    LOWER(model_key) LIKE '%gpt-4o%'
    OR LOWER(model_key) LIKE '%gpt-4.1%'
    OR LOWER(model_key) LIKE '%gpt-5%'
    OR LOWER(model_key) LIKE '%claude-3%'
    OR LOWER(model_key) LIKE '%claude-4%'
    OR LOWER(model_key) LIKE '%claude-sonnet-4%'
    OR LOWER(model_key) LIKE '%claude-opus-4%'
    OR LOWER(model_key) LIKE '%gemini%'
    OR LOWER(model_key) LIKE '%grok-4%'
    OR LOWER(model_key) LIKE '%grok-2-vision%'
    OR LOWER(model_key) LIKE '%qwen%vl%'
    OR LOWER(model_key) LIKE '%pixtral%'
    OR LOWER(model_key) LIKE '%glm-4v%'
  );

UPDATE cc_models
SET supports_reasoning = TRUE,
    supported_reasoning_efforts = '["low","medium","high","xhigh"]'::JSONB
WHERE supports_reasoning = FALSE
  AND (
    LOWER(model_key) LIKE '%gpt-5%'
    OR LOWER(model_key) LIKE '%claude-3-7%'
    OR LOWER(model_key) LIKE '%claude-3.7%'
    OR LOWER(model_key) LIKE '%claude-sonnet-4%'
    OR LOWER(model_key) LIKE '%claude-opus-4%'
  );

UPDATE cc_models
SET supports_reasoning = TRUE,
    supported_reasoning_efforts = '["low","medium","high"]'::JSONB
WHERE supports_reasoning = FALSE
  AND (
    LOWER(model_key) LIKE '%o1%'
    OR LOWER(model_key) LIKE '%o3%'
    OR LOWER(model_key) LIKE '%o4%'
    OR LOWER(model_key) LIKE '%gemini-2.5%'
    OR LOWER(model_key) LIKE '%grok-4%'
  );

UPDATE cc_models
SET supports_reasoning = TRUE,
    supported_reasoning_efforts = '["high"]'::JSONB
WHERE supports_reasoning = FALSE
  AND (
    LOWER(model_key) LIKE '%reasoner%'
    OR LOWER(model_key) LIKE '%deepseek-r1%'
    OR LOWER(model_key) LIKE '%qwq%'
  );

CREATE TABLE IF NOT EXISTS cc_model_catalog (
  id TEXT PRIMARY KEY,
  vendor TEXT NOT NULL,
  vendor_name TEXT NOT NULL,
  model_key TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]'::JSONB,
  suggested_provider_types JSONB NOT NULL DEFAULT '[]'::JSONB,
  supports_vision BOOLEAN NOT NULL DEFAULT FALSE,
  input_modalities JSONB NOT NULL DEFAULT '["text"]'::JSONB,
  context_window_tokens INTEGER NOT NULL DEFAULT 128000,
  max_output_tokens INTEGER NOT NULL DEFAULT 16384,
  supports_reasoning BOOLEAN NOT NULL DEFAULT FALSE,
  supported_reasoning_efforts JSONB NOT NULL DEFAULT '[]'::JSONB,
  default_reasoning_effort TEXT CHECK (default_reasoning_effort IS NULL OR default_reasoning_effort IN ('low', 'medium', 'high', 'xhigh')),
  input_price_per_mtok NUMERIC(12, 6) NOT NULL DEFAULT 0,
  output_price_per_mtok NUMERIC(12, 6) NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'builtin',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_model_catalog_vendor ON cc_model_catalog (vendor);
CREATE INDEX IF NOT EXISTS idx_cc_model_catalog_model_key ON cc_model_catalog (model_key);

CREATE TABLE IF NOT EXISTS cc_model_catalog_sync_state (
  id TEXT PRIMARY KEY,
  last_synced_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'syncing', 'ok', 'partial', 'error')),
  total_models INTEGER NOT NULL DEFAULT 0,
  sources_json JSONB NOT NULL DEFAULT '[]'::JSONB,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
