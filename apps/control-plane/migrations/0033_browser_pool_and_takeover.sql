-- 0033_browser_pool_and_takeover.sql
-- 独立弹性浏览器池租约表、加密浏览器登录态表与组织并发治理配置（静态 DDL，Expand 阶段）
-- 作者: ding.shichen

-- 1. 组织级浏览器池并发与超时治理字段
ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS max_browser_slots INTEGER NOT NULL DEFAULT 5
    CHECK (max_browser_slots BETWEEN 0 AND 100);

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS browser_lease_idle_timeout_sec INTEGER NOT NULL DEFAULT 300
    CHECK (browser_lease_idle_timeout_sec BETWEEN 30 AND 3600);

ALTER TABLE cc_organizations
  ADD COLUMN IF NOT EXISTS browser_takeover_timeout_sec INTEGER NOT NULL DEFAULT 600
    CHECK (browser_takeover_timeout_sec BETWEEN 60 AND 3600);

-- 2. 加密浏览器登录态持久化表（按组织 + 作用域隔离，AES-256-GCM 密文存储，含乐观锁版本号防止并发 LWW 覆盖）
CREATE TABLE IF NOT EXISTS cc_browser_profiles (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('bot', 'session_space', 'user_workspace')),
  scope_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES cc_users(id) ON DELETE CASCADE,
  storage_state_encrypted TEXT NOT NULL,
  cookie_count INTEGER NOT NULL DEFAULT 0 CHECK (cookie_count >= 0),
  origin_count INTEGER NOT NULL DEFAULT 0 CHECK (origin_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_takeover_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, scope_kind, scope_id)
);

-- 3. 浏览器池租约追踪表（以 PostgreSQL 为多实例/蓝绿双槽唯一权威协调点，杜绝槽位双花与孤儿泄漏）
CREATE TABLE IF NOT EXISTS cc_browser_leases (
  lease_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES cc_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('bot', 'session_space', 'user_workspace')),
  scope_id TEXT NOT NULL,
  ticket_id TEXT,
  session_id TEXT,
  slot_id TEXT NOT NULL,
  slot_container_id TEXT NOT NULL,
  slot_internal_url TEXT NOT NULL,
  slot_cdp_ws_url TEXT NOT NULL,
  slot_vnc_ws_url TEXT,
  slot_token_encrypted TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing', 'released', 'expired')),
  takeover_reason TEXT CHECK (takeover_reason IN ('captcha', 'login', 'mfa', 'manual')),
  takeover_url TEXT,
  takeover_attention_id TEXT,
  takeover_deadline_at TIMESTAMPTZ,
  takeover_screenshot_encrypted TEXT,
  transition_started_at TIMESTAMPTZ,
  profile_base_version INTEGER NOT NULL DEFAULT 0,
  skip_profile_save BOOLEAN NOT NULL DEFAULT FALSE,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at TIMESTAMPTZ
);

-- 同一槽位同一时刻最多仅允许一条未释放租约（跨进程/蓝绿实例物理互斥）
CREATE UNIQUE INDEX IF NOT EXISTS uq_cc_browser_leases_active_slot
  ON cc_browser_leases (slot_id)
  WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing');

CREATE INDEX IF NOT EXISTS idx_cc_browser_leases_org_active
  ON cc_browser_leases (org_id, status)
  WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover');

CREATE INDEX IF NOT EXISTS idx_cc_browser_leases_expires
  ON cc_browser_leases (expires_at)
  WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing');
