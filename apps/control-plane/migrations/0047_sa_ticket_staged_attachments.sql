-- 0047_sa_ticket_staged_attachments.sql
-- 记录已成功投递并落盘至各 Bot Worker 工单目录的附件路径映射，确保 Worker 通过 sa_read(trigger/...) 回读长消息时返回稳定可读的本工单路径，同时不推断未投递附件
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS sa_ticket_staged_attachments (
  bot_id TEXT NOT NULL REFERENCES cc_bots(id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES sa_tickets(id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL,
  original_path TEXT NOT NULL,
  local_path TEXT NOT NULL,
  name TEXT NOT NULL,
  mime_type TEXT,
  staged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_id, ticket_id, attachment_id, original_path)
);

CREATE INDEX IF NOT EXISTS idx_sa_ticket_staged_attachments_ticket
  ON sa_ticket_staged_attachments (bot_id, ticket_id);
