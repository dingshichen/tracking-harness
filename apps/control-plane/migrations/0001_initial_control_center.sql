-- 0001_initial_control_center.sql
-- Tracking Harness 中控系统初始静态 PostgreSQL DDL
-- 作者: ding.shichen

CREATE TABLE IF NOT EXISTS cc_schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cc_organizations (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  default_permission_mode TEXT NOT NULL DEFAULT 'auto' CHECK (default_permission_mode IN ('ask', 'plan', 'code', 'auto')),
  allowed_permission_modes TEXT[] NOT NULL DEFAULT ARRAY['ask', 'plan', 'code', 'auto']::TEXT[],
  max_sandboxes INTEGER NOT NULL DEFAULT 50,
  max_running_sandboxes INTEGER NOT NULL DEFAULT 20,
  sandbox_image TEXT NOT NULL DEFAULT 'tracking-harness/sandbox:latest',
  system_instructions_prefix TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cc_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  platform_role TEXT NOT NULL DEFAULT 'user' CHECK (platform_role IN ('platform_admin', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cc_org_memberships (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('org_admin', 'auditor', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_cc_org_memberships_user ON cc_org_memberships (user_id);

CREATE TABLE IF NOT EXISTS cc_auth_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('password', 'oidc')),
  issuer TEXT NOT NULL DEFAULT 'local',
  subject TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_type, issuer, subject)
);

CREATE TABLE IF NOT EXISTS cc_auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  active_org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL DEFAULT 'Web Browser',
  ip_address TEXT,
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_auth_sessions_user ON cc_auth_sessions (user_id, revoked_at);

CREATE TABLE IF NOT EXISTS cc_workspaces (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleting')),
  sandbox_id TEXT,
  sandbox_status TEXT NOT NULL DEFAULT 'stopped' CHECK (sandbox_status IN ('stopped', 'starting', 'running', 'error')),
  sandbox_image TEXT,
  internal_token_encrypted TEXT NOT NULL,
  last_active_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_workspaces_org_owner ON cc_workspaces (org_id, owner_user_id);

CREATE TABLE IF NOT EXISTS cc_providers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT REFERENCES cc_users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('org', 'personal')),
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('anthropic', 'openai', 'google-genai', 'deepseek', 'mock')),
  base_url TEXT,
  api_key_encrypted TEXT,
  api_key_masked TEXT,
  api_key_env TEXT,
  key_version INTEGER NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  remark TEXT,
  last_checked_at TIMESTAMPTZ,
  last_check_status TEXT CHECK (last_check_status IN ('ok', 'error')),
  last_check_latency_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_providers_org_scope ON cc_providers (org_id, scope, owner_user_id);

CREATE TABLE IF NOT EXISTS cc_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES cc_providers(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT REFERENCES cc_users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('org', 'personal')),
  model_key TEXT NOT NULL,
  label TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  reasoning_effort TEXT NOT NULL DEFAULT 'xhigh' CHECK (reasoning_effort IN ('low', 'medium', 'high', 'xhigh')),
  context_window_tokens INTEGER NOT NULL DEFAULT 1000000,
  max_output_tokens INTEGER NOT NULL DEFAULT 16384,
  temperature DOUBLE PRECISION NOT NULL DEFAULT 0.2,
  fallback_model_ids JSONB NOT NULL DEFAULT '[]'::JSONB,
  input_price_per_mtok NUMERIC(12, 6) NOT NULL DEFAULT 0,
  output_price_per_mtok NUMERIC(12, 6) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  visibility TEXT NOT NULL DEFAULT 'org_all' CHECK (visibility IN ('org_all', 'selected_users', 'personal_only')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_id, model_key)
);

CREATE INDEX IF NOT EXISTS idx_cc_models_org_scope ON cc_models (org_id, scope, enabled);

CREATE TABLE IF NOT EXISTS cc_model_grants (
  id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL REFERENCES cc_models(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (model_id, user_id)
);

CREATE TABLE IF NOT EXISTS cc_quotas (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('org', 'user', 'workspace', 'model')),
  target_id TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period IN ('monthly', 'daily')),
  max_cost_usd NUMERIC(12, 4),
  max_total_tokens BIGINT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, target_type, target_id, period)
);

CREATE TABLE IF NOT EXISTS cc_llm_usage_logs (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  session_id TEXT,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  provider_type TEXT NOT NULL,
  model_key TEXT NOT NULL,
  billing_source TEXT NOT NULL CHECK (billing_source IN ('org', 'personal_byok')),
  call_source TEXT NOT NULL DEFAULT 'interactive' CHECK (call_source IN ('interactive', 'routine')),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER NOT NULL DEFAULT 200,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'quota_rejected')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_usage_org_time ON cc_llm_usage_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cc_usage_user_time ON cc_llm_usage_logs (org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cc_usage_ws_time ON cc_llm_usage_logs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cc_usage_model_time ON cc_llm_usage_logs (model_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cc_routines (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES cc_workspaces(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_cron TEXT,
  webhook_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  webhook_secret_hash TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle', 'running', 'success', 'error')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_routines_ws ON cc_routines (workspace_id);

CREATE TABLE IF NOT EXISTS cc_audit_logs (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  actor_user_id TEXT,
  actor_email TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  source_ip TEXT,
  result TEXT NOT NULL CHECK (result IN ('success', 'denied', 'failed')),
  detail_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_audit_org_time ON cc_audit_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cc_audit_actor_time ON cc_audit_logs (actor_user_id, created_at DESC);
