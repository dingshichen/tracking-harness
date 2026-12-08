-- 0026_routine_schedule_timezone.sql
-- 为例行任务 cc_routines 增加 schedule_timezone 字段，并回填存量 Cron 任务为北京时间（Asia/Shanghai）
-- 作者: ding.shichen

ALTER TABLE cc_routines
  ADD COLUMN IF NOT EXISTS schedule_timezone TEXT;

-- 回填存量已配置 Cron 表达式的例行任务，统一绑定默认北京时间，确保跨容器时区行为确定
UPDATE cc_routines
SET schedule_timezone = 'Asia/Shanghai'
WHERE schedule_cron IS NOT NULL
  AND (schedule_timezone IS NULL OR btrim(schedule_timezone) = '');
