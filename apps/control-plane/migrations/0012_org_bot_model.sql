-- 0012_org_bot_model.sql
-- 组织级云端 Bot 统一运行模型配置与首次建联澄清收件箱类型扩展静态 DDL
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS bot_model_id TEXT REFERENCES cc_models(id) ON DELETE SET NULL;

ALTER TABLE cc_bot_inbox
  DROP CONSTRAINT IF EXISTS cc_bot_inbox_kind_check;

ALTER TABLE cc_bot_inbox
  ADD CONSTRAINT cc_bot_inbox_kind_check
    CHECK (kind IN ('message', 'routine_due', 'decision_resume', 'onboarding'));
