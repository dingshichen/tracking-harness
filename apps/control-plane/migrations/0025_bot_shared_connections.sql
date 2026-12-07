-- 0025_bot_shared_connections.sql
-- 为 Bot 增加是否共享创建者云端一键连接的开关（默认开启，可按单个 Bot 按需关闭）
-- 作者: ding.shichen

ALTER TABLE cc_bots
  ADD COLUMN IF NOT EXISTS allow_owner_connections BOOLEAN NOT NULL DEFAULT TRUE;

-- 回填历史 Bot 记录，保持默认允许共享创建者连接
UPDATE cc_bots
SET allow_owner_connections = TRUE
WHERE allow_owner_connections IS NULL;
