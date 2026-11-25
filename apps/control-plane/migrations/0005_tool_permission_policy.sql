-- 0005_tool_permission_policy.sql
-- 新增组织级强制工具黑名单列并扩展 reasoning_effort 枚举约束（支持 'off' 快速模式）
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS denied_tools TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE cc_organizations
SET denied_tools = ARRAY[]::TEXT[]
WHERE denied_tools IS NULL;

ALTER TABLE cc_models DROP CONSTRAINT IF EXISTS cc_models_reasoning_effort_check;
ALTER TABLE cc_models
  ADD CONSTRAINT cc_models_reasoning_effort_check
  CHECK (reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh'));

ALTER TABLE cc_model_catalog DROP CONSTRAINT IF EXISTS cc_model_catalog_default_reasoning_effort_check;
ALTER TABLE cc_model_catalog
  ADD CONSTRAINT cc_model_catalog_default_reasoning_effort_check
  CHECK (
    default_reasoning_effort IS NULL
    OR default_reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh')
  );
