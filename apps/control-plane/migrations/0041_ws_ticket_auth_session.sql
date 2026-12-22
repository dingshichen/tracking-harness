-- 0041_ws_ticket_auth_session.sql
-- 为一次性 WS/SSE/PTY/VNC 票据补充登录会话绑定，支持按登录会话精准清理票据与断开长连接
-- 作者: ding.shichen

ALTER TABLE cc_ws_tickets
  ADD COLUMN IF NOT EXISTS auth_session_id TEXT;

CREATE INDEX IF NOT EXISTS idx_cc_ws_tickets_user_auth_session
  ON cc_ws_tickets (user_id, auth_session_id)
  WHERE consumed_at IS NULL;
