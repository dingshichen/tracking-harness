-- 0010_cloud_session_spaces.sql
-- 云端按会话隔离空间，取消工作区与工作目录依赖，组织限额改挂会话空间并发与保留维度
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS max_running_session_spaces INTEGER NOT NULL DEFAULT 20;

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS max_retained_session_spaces INTEGER NOT NULL DEFAULT 50;

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS session_space_retention_days INTEGER NOT NULL DEFAULT 30;

UPDATE cc_organizations
  SET max_running_session_spaces = GREATEST(1, COALESCE(max_running_sandboxes, 20)),
      max_retained_session_spaces = GREATEST(
        GREATEST(1, COALESCE(max_running_sandboxes, 20)),
        COALESCE(max_sandboxes, 50)
      );

CREATE TABLE IF NOT EXISTS cc_cloud_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新对话',
  session_status TEXT NOT NULL DEFAULT 'idle',
  permission_mode TEXT NOT NULL DEFAULT 'auto',
  model_id TEXT,
  reasoning_effort TEXT,
  group_id TEXT,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  is_unread BOOLEAN NOT NULL DEFAULT FALSE,
  is_ephemeral BOOLEAN NOT NULL DEFAULT FALSE,
  space_id TEXT NOT NULL UNIQUE,
  space_status TEXT NOT NULL DEFAULT 'stopped'
    CHECK (space_status IN ('stopped', 'starting', 'running', 'error', 'purged')),
  sandbox_id TEXT,
  sandbox_image TEXT,
  internal_token_encrypted TEXT NOT NULL,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_cloud_sessions_org_owner
  ON cc_cloud_sessions (org_id, owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_cc_cloud_sessions_org_status
  ON cc_cloud_sessions (org_id, space_status);

CREATE TABLE IF NOT EXISTS cc_cloud_session_groups (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  system_instructions TEXT,
  references_json JSONB NOT NULL DEFAULT '[]'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cc_cloud_session_groups_org_owner
  ON cc_cloud_session_groups (org_id, owner_user_id, created_at ASC);

CREATE TABLE IF NOT EXISTS cc_user_cloud_preferences (
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  last_active_session_id TEXT,
  last_session_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, user_id)
);

INSERT INTO cc_user_cloud_preferences (
  org_id,
  user_id,
  last_active_session_id,
  last_session_updated_at
)
SELECT DISTINCT ON (w.org_id, w.owner_user_id)
  w.org_id,
  w.owner_user_id,
  w.last_active_session_id,
  w.last_session_updated_at
FROM cc_workspaces w
WHERE w.last_active_session_id IS NOT NULL
  AND w.status <> 'deleting'
ORDER BY w.org_id, w.owner_user_id, w.last_session_updated_at DESC NULLS LAST, w.updated_at DESC
ON CONFLICT (org_id, user_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS cc_user_cloud_settings (
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  settings_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, user_id)
);

ALTER TABLE cc_routines
  ALTER COLUMN workspace_id DROP NOT NULL;

ALTER TABLE cc_routines
  ADD COLUMN IF NOT EXISTS session_id TEXT;
