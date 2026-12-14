-- 0035_sa_triggers_group_addressing.sql
-- 扩展 sa_triggers.addressed 检查约束，支持群聊 @所有人（all）与无定向开放消息（open）
-- 历史数据无需回填，保持 Expand 阶段向后兼容
-- 作者: ding.shichen

ALTER TABLE sa_triggers
  DROP CONSTRAINT IF EXISTS sa_triggers_addressed_check;

ALTER TABLE sa_triggers
  ADD CONSTRAINT sa_triggers_addressed_check
    CHECK (addressed IN ('mention', 'direct', 'all', 'open'));
