-- 0043_increase_attachment_upload_limit.sql
-- 将聊天附件表与 Bot 私聊沙箱上传元数据表的单文件体积上限从 10 MB 扩大至 100 MB
-- 作者: ding.shichen

ALTER TABLE cc_chat_attachments
  DROP CONSTRAINT IF EXISTS cc_chat_attachments_byte_size_check;

ALTER TABLE cc_chat_attachments
  ADD CONSTRAINT cc_chat_attachments_byte_size_check
  CHECK (byte_size > 0 AND byte_size <= 104857600);

ALTER TABLE cc_bot_dm_sandbox_uploads
  DROP CONSTRAINT IF EXISTS cc_bot_dm_sandbox_uploads_byte_size_check;

ALTER TABLE cc_bot_dm_sandbox_uploads
  ADD CONSTRAINT cc_bot_dm_sandbox_uploads_byte_size_check
  CHECK (byte_size > 0 AND byte_size <= 104857600);
