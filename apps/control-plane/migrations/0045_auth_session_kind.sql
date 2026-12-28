-- 0045_auth_session_kind.sql
-- 为登录会话表增加 session_kind 属性（standard / bootstrap），并将历史英文引导来源回填为简体中文。
-- 作者: ding.shichen

ALTER TABLE cc_auth_sessions
  ADD COLUMN IF NOT EXISTS session_kind TEXT NOT NULL DEFAULT 'standard';

UPDATE cc_auth_sessions
SET session_kind = 'bootstrap',
    device_label = '初始化引导控制台'
WHERE device_label = 'Bootstrap Console';
