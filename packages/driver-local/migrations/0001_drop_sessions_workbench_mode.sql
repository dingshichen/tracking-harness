-- 融合 Cowork 与 Code 工作台模式：移除 sessions 表中的历史模式列
-- @author ding.shichen
ALTER TABLE sessions DROP COLUMN workbench_mode;
