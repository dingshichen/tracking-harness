-- 0022_chat_session_mute.sql
-- 为群聊、成员一对一与 Bot 私聊参与者增加个人级免打扰开关（is_muted）
-- 作者: ding.shichen

ALTER TABLE cc_session_participants
  ADD COLUMN IF NOT EXISTS is_muted BOOLEAN NOT NULL DEFAULT FALSE;
