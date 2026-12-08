-- 0030_oauth_state_opener_origin.sql
-- 为 OAuth 回调状态表补充发起授权的工作台来源（opener_origin），用于严格约束 postMessage targetOrigin
-- 作者: ding.shichen

ALTER TABLE cc_mcp_oauth_states
  ADD COLUMN IF NOT EXISTS opener_origin TEXT;
