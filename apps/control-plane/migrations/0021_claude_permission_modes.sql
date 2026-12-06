-- 0021_claude_permission_modes.sql
-- 升级执行权限模式至五档标准枚举（auto / manual / accept_edits / plan / bypass_permissions），
-- 并平滑回填存量组织安全策略与云端会话记录（ask -> manual、code -> accept_edits）。
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  DROP CONSTRAINT IF EXISTS cc_organizations_default_permission_mode_check;

UPDATE cc_organizations
SET default_permission_mode = CASE default_permission_mode
  WHEN 'ask' THEN 'manual'
  WHEN 'code' THEN 'accept_edits'
  WHEN 'auto' THEN 'auto'
  WHEN 'manual' THEN 'manual'
  WHEN 'accept_edits' THEN 'accept_edits'
  WHEN 'plan' THEN 'plan'
  WHEN 'bypass_permissions' THEN 'bypass_permissions'
  ELSE 'auto'
END
WHERE default_permission_mode IS NULL
   OR default_permission_mode NOT IN ('auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions');

UPDATE cc_organizations
SET allowed_permission_modes = COALESCE(
  (
    SELECT ARRAY(
      SELECT mode_val
      FROM (
        SELECT DISTINCT
          CASE elem
            WHEN 'ask' THEN 'manual'
            WHEN 'code' THEN 'accept_edits'
            ELSE elem
          END AS mode_val
        FROM unnest(COALESCE(cc_organizations.allowed_permission_modes, ARRAY[]::TEXT[])) AS elem
        UNION
        SELECT 'bypass_permissions' AS mode_val
        WHERE 'auto' = ANY(COALESCE(cc_organizations.allowed_permission_modes, ARRAY[]::TEXT[]))
      ) mapped
      WHERE mode_val IN ('auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions')
      ORDER BY array_position(
        ARRAY['auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions']::TEXT[],
        mode_val
      )
    )
  ),
  ARRAY['auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions']::TEXT[]
);

UPDATE cc_organizations
SET allowed_permission_modes = ARRAY['auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions']::TEXT[]
WHERE allowed_permission_modes IS NULL
   OR cardinality(allowed_permission_modes) = 0;

ALTER TABLE cc_organizations
  ALTER COLUMN default_permission_mode SET DEFAULT 'auto';

ALTER TABLE cc_organizations
  ALTER COLUMN allowed_permission_modes
  SET DEFAULT ARRAY['auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions']::TEXT[];

ALTER TABLE cc_organizations
  ADD CONSTRAINT cc_organizations_default_permission_mode_check
  CHECK (default_permission_mode IN ('auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions'));

ALTER TABLE cc_cloud_sessions
  DROP CONSTRAINT IF EXISTS cc_cloud_sessions_permission_mode_check;

UPDATE cc_cloud_sessions
SET permission_mode = CASE permission_mode
  WHEN 'ask' THEN 'manual'
  WHEN 'code' THEN 'accept_edits'
  WHEN 'auto' THEN 'auto'
  WHEN 'manual' THEN 'manual'
  WHEN 'accept_edits' THEN 'accept_edits'
  WHEN 'plan' THEN 'plan'
  WHEN 'bypass_permissions' THEN 'bypass_permissions'
  ELSE 'auto'
END
WHERE permission_mode IS NULL
   OR permission_mode NOT IN ('auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions');

ALTER TABLE cc_cloud_sessions
  ALTER COLUMN permission_mode SET DEFAULT 'auto';

ALTER TABLE cc_cloud_sessions
  ADD CONSTRAINT cc_cloud_sessions_permission_mode_check
  CHECK (permission_mode IN ('auto', 'manual', 'accept_edits', 'plan', 'bypass_permissions'));
