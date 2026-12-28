-- 0044_disable_default_bypass_permissions.sql
-- 组织安全策略默认关闭高危的 bypass_permissions（跳过权限）模式，
-- 仅在管理员经过风险确认后显式启用；同时收口空值及未经显式确认的存量默认组织配置。
-- 作者: ding.shichen

ALTER TABLE cc_organizations
  ALTER COLUMN allowed_permission_modes
  SET DEFAULT ARRAY['auto', 'manual', 'accept_edits', 'plan']::TEXT[];

UPDATE cc_organizations
SET allowed_permission_modes = ARRAY['auto', 'manual', 'accept_edits', 'plan']::TEXT[]
WHERE allowed_permission_modes IS NULL
   OR cardinality(allowed_permission_modes) = 0;

UPDATE cc_organizations
SET allowed_permission_modes = array_remove(allowed_permission_modes, 'bypass_permissions')
WHERE default_permission_mode <> 'bypass_permissions'
  AND 'bypass_permissions' = ANY(allowed_permission_modes)
  AND cardinality(array_remove(allowed_permission_modes, 'bypass_permissions')) > 0
  AND NOT EXISTS (
    SELECT 1
    FROM cc_audit_logs a
    WHERE a.org_id = cc_organizations.id
      AND a.action = 'org.update'
      AND a.result = 'success'
      AND (a.detail_json->>'bypassPermissionsConfirmed') = 'true'
  );
