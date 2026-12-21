-- 0039_org_session_and_media_default_models.sql
-- 组织级会话任务自动模式判定模型、默认生图模型与默认生视频模型配置静态 DDL
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS auto_permission_classifier_model_id TEXT REFERENCES cc_models(id) ON DELETE SET NULL;

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS default_image_model_id TEXT REFERENCES cc_models(id) ON DELETE SET NULL;

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS default_video_model_id TEXT REFERENCES cc_models(id) ON DELETE SET NULL;
