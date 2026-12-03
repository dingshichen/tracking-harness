-- 0015_model_media_gen_max_effort_and_bot_effort.sql
-- 扩展推理强度支持 'max'（「最高」）、模型生图/生视频能力与默认参数字段，以及组织级 Bot 推理强度配置
-- 作者: ding.shichen

ALTER TABLE cc_models DROP CONSTRAINT IF EXISTS cc_models_reasoning_effort_check;
ALTER TABLE cc_models
  ADD CONSTRAINT cc_models_reasoning_effort_check
  CHECK (reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh', 'max'));

ALTER TABLE cc_model_catalog DROP CONSTRAINT IF EXISTS cc_model_catalog_default_reasoning_effort_check;
ALTER TABLE cc_model_catalog
  ADD CONSTRAINT cc_model_catalog_default_reasoning_effort_check
  CHECK (
    default_reasoning_effort IS NULL
    OR default_reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh', 'max')
  );

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS supports_image_generation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS image_generation_config JSONB;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS supports_video_generation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS video_generation_config JSONB;

ALTER TABLE cc_model_catalog
  ADD COLUMN IF NOT EXISTS supports_image_generation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_model_catalog
  ADD COLUMN IF NOT EXISTS supports_video_generation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS bot_reasoning_effort TEXT;

ALTER TABLE cc_organizations DROP CONSTRAINT IF EXISTS cc_organizations_bot_reasoning_effort_check;
ALTER TABLE cc_organizations
  ADD CONSTRAINT cc_organizations_bot_reasoning_effort_check
  CHECK (
    bot_reasoning_effort IS NULL
    OR bot_reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh', 'max')
  );
