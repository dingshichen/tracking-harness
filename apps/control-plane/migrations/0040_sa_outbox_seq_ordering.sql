-- 为 sa_outbox 增加单调递增序列号 seq，解决同事务 NOW() 相同导致保序失效的问题 (@author ding.shichen)
ALTER TABLE sa_outbox ADD COLUMN IF NOT EXISTS seq BIGSERIAL;
CREATE INDEX IF NOT EXISTS idx_sa_outbox_order_seq ON sa_outbox (bot_id, order_key, status, seq);
