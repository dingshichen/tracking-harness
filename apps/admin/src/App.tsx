import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  Box,
  Cpu,
  FileSearch,
  LayoutDashboard,
  Loader2,
  LogOut,
  Moon,
  Shield,
  ShieldAlert,
  Sliders,
  Sun,
  Users
} from "lucide-react";
import type {
  AuthTokensResponse,
  AuthUser,
  OrganizationSummary,
  OrgRole
} from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  loadPersistedAdminSession,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "./api/admin-client.js";
import { AdminLoginView } from "./components/AdminLoginView.js";
import { AuditLogsView } from "./components/AuditLogsView.js";
import { StatusBadge } from "./components/AdminPrimitives.js";
import { OverviewView } from "./components/OverviewView.js";
import { PolicyView } from "./components/PolicyView.js";
import { ProvidersModelsView } from "./components/ProvidersModelsView.js";
import { QuotasUsageView } from "./components/QuotasUsageView.js";
import { RuntimeView } from "./components/RuntimeView.js";
import { UsersView } from "./components/UsersView.js";
import { WorkspacesView } from "./components/WorkspacesView.js";

export type AdminTabId =
  | "overview"
  | "users"
  | "workspaces"
  | "providers"
  | "quotas"
  | "policy"
  | "runtime"
  | "audit";

interface NavItem {
  id: AdminTabId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  allowedRoles: OrgRole[];
}

const NAV_ITEMS: NavItem[] = [
  { id: "overview", label: "总览 Overview", icon: LayoutDashboard, allowedRoles: ["org_admin", "auditor"] },
  { id: "users", label: "用户与角色", icon: Users, allowedRoles: ["org_admin", "auditor"] },
  { id: "workspaces", label: "工作区与沙箱", icon: Box, allowedRoles: ["org_admin", "auditor"] },
  { id: "providers", label: "供应商与模型", icon: Cpu, allowedRoles: ["org_admin", "auditor"] },
  { id: "quotas", label: "配额与用量", icon: BarChart3, allowedRoles: ["org_admin", "auditor"] },
  { id: "policy", label: "安全策略", icon: Sliders, allowedRoles: ["org_admin"] },
  { id: "runtime", label: "运行数据巡检", icon: Activity, allowedRoles: ["org_admin", "auditor"] },
  { id: "audit", label: "审计日志", icon: FileSearch, allowedRoles: ["org_admin", "auditor"] }
];

/**
 * Tracking Harness 独立中控管理控制台应用入口。
 * @author ding.shichen
 */
export const App: React.FC<{ initialClient?: AdminControlCenterClient }> = ({ initialClient }) => {
  const [ccUrl] = useState(resolveDefaultAdminControlCenterUrl);
  const [authState, setAuthState] = useState<"checking" | "unauthenticated" | "authenticated">("checking");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [activeOrg, setActiveOrg] = useState<OrganizationSummary | null>(null);
  const [orgRole, setOrgRole] = useState<OrgRole>("member");
  const [activeTab, setActiveTab] = useState<AdminTabId>("overview");
  const [inspectWorkspaceId, setInspectWorkspaceId] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [authError, setAuthError] = useState<string | null>(null);

  const client = useMemo(
    () =>
      initialClient ??
      new AdminControlCenterClient(ccUrl, {
        onTokensUpdated: (tokens) => {
          savePersistedAdminSession({
            controlCenterUrl: ccUrl,
            refreshToken: tokens.refreshToken
          });
          setUser(tokens.user);
          setActiveOrg(tokens.activeOrg);
          setOrgRole(tokens.orgRole);
        },
        onAuthExpired: () => {
          savePersistedAdminSession(null);
          setUser(null);
          setActiveOrg(null);
          setAuthState("unauthenticated");
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [initialClient]
  );

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  const applyTokens = (tokens: AuthTokensResponse, baseUrl?: string) => {
    const resolvedUrl = (baseUrl ?? ccUrl).replace(/\/+$/, "");
    client.setBaseUrl(resolvedUrl);
    client.setTokens(tokens.accessToken, tokens.refreshToken);
    savePersistedAdminSession({
      controlCenterUrl: resolvedUrl,
      refreshToken: tokens.refreshToken
    });
    setUser(tokens.user);
    setActiveOrg(tokens.activeOrg);
    setOrgRole(tokens.orgRole);
    setAuthState("authenticated");
  };

  useEffect(() => {
    if (authState === "authenticated") return;
    let cancelled = false;
    const boot = async () => {
      const saved = loadPersistedAdminSession();
      if (!saved) {
        if (!cancelled) setAuthState("unauthenticated");
        return;
      }
      const savedCcUrl = saved.controlCenterUrl.trim().replace(/\/+$/, "");
      if (savedCcUrl && savedCcUrl !== ccUrl) {
        savePersistedAdminSession(null);
        if (!cancelled) {
          setAuthError(null);
          setAuthState("unauthenticated");
        }
        return;
      }
      client.setBaseUrl(ccUrl);
      try {
        const tokens = await client.refreshWithToken(saved.refreshToken);
        if (!cancelled) {
          applyTokens(tokens, ccUrl);
        }
      } catch (err) {
        savePersistedAdminSession(null);
        if (!cancelled) {
          setAuthError(err instanceof Error ? err.message : null);
          setAuthState("unauthenticated");
        }
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  const handleLogout = async () => {
    try {
      await client.logout();
    } catch {
      // 忽略网络异常，强制清除本地凭据
    }
    savePersistedAdminSession(null);
    client.setTokens(null, null);
    setUser(null);
    setActiveOrg(null);
    setAuthState("unauthenticated");
  };

  if (authState === "checking") {
    return (
      <div
        className="flex h-screen w-screen items-center justify-center gap-2 text-xs"
        style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-secondary)" }}
      >
        <Loader2 className="h-4 w-4 animate-spin" style={{ color: "var(--accent)" }} />
        <span>正在校验中控台管理员会话...</span>
      </div>
    );
  }

  if (authState === "unauthenticated") {
    return (
      <AdminLoginView
        client={client}
        controlCenterUrl={ccUrl}
        onAuthenticated={(tokens) => applyTokens(tokens)}
        initialError={authError}
      />
    );
  }

  const hasAdminAccess =
    orgRole === "org_admin" || orgRole === "auditor" || user?.platformRole === "platform_admin";
  const canWrite = orgRole === "org_admin" || user?.platformRole === "platform_admin";

  if (!hasAdminAccess) {
    return (
      <div
        data-testid="admin-forbidden-view"
        className="flex min-h-screen w-screen items-center justify-center p-6"
        style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
      >
        <div
          className="max-w-md space-y-4 rounded-2xl p-6 text-center shadow-lg"
          style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-strong)" }}
        >
          <ShieldAlert className="mx-auto h-8 w-8 text-red-500" />
          <h1 className="font-editorial text-lg font-semibold">无权访问中控管理控制台</h1>
          <p className="text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            当前账号 <strong>{user?.email}</strong> 在组织 <strong>{activeOrg?.name}</strong> 中的角色为{" "}
            <code className="font-code">{orgRole}</code>。仅 <code className="font-code">org_admin</code>{" "}
            与只读 <code className="font-code">auditor</code> 允许登录管理后台。
          </p>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="rounded-xl px-4 py-2 text-xs font-medium text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            退出并切换管理员账号
          </button>
        </div>
      </div>
    );
  }

  const effectiveRole: OrgRole =
    user?.platformRole === "platform_admin" || orgRole === "org_admin" ? "org_admin" : orgRole;
  const visibleNavItems = NAV_ITEMS.filter((item) => item.allowedRoles.includes(effectiveRole));
  const currentTab = visibleNavItems.some((n) => n.id === activeTab)
    ? activeTab
    : (visibleNavItems[0]?.id ?? "overview");

  return (
    <div
      data-testid="admin-console-shell"
      className="flex h-screen w-screen overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      <aside
        aria-label="Admin Navigation Sidebar"
        className="flex w-64 shrink-0 flex-col justify-between p-3"
        style={{ backgroundColor: "var(--bg-sidebar)", borderRight: "1px solid var(--border-subtle)" }}
      >
        <div className="space-y-4">
          <div className="flex items-center gap-2.5 px-2 pt-1">
            <div
              className="flex h-8 w-8 items-center justify-center rounded-xl"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
            >
              <Shield className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold">中控管理控制台</div>
              <div className="truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                {activeOrg?.name ?? "Organization"}
              </div>
            </div>
          </div>

          <nav aria-label="Control Center Sections" className="space-y-1">
            {visibleNavItems.map((item) => {
              const Icon = item.icon;
              const active = currentTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: active ? "var(--bg-active)" : "transparent",
                    color: active ? "var(--text-primary)" : "var(--text-secondary)"
                  }}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="space-y-2 pt-3" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <div className="px-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium">{user?.displayName}</span>
              <StatusBadge
                tone={canWrite ? "accent" : "neutral"}
                label={canWrite ? effectiveRole : "auditor (只读)"}
              />
            </div>
            <div className="font-code truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
              {user?.email}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              className="flex flex-1 items-center justify-center gap-1 rounded-xl px-2.5 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
              style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
            >
              {theme === "light" ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
              <span>{theme === "light" ? "深色" : "浅色"}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="flex items-center justify-center gap-1 rounded-xl bg-red-500/10 px-3 py-1.5 text-xs text-red-500 hover:bg-red-500/20"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>退出</span>
            </button>
          </div>
        </div>
      </aside>

      <main className="slim-scroll min-w-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-6xl">
          {currentTab === "overview" && <OverviewView client={client} />}
          {currentTab === "users" && <UsersView client={client} canWrite={canWrite} />}
          {currentTab === "workspaces" && (
            <WorkspacesView
              client={client}
              canWrite={canWrite}
              onInspectRuntime={(wsId) => {
                setInspectWorkspaceId(wsId);
                setActiveTab("runtime");
              }}
            />
          )}
          {currentTab === "providers" && <ProvidersModelsView client={client} canWrite={canWrite} />}
          {currentTab === "quotas" && (
            <QuotasUsageView
              client={client}
              canWrite={canWrite}
              orgId={activeOrg?.id ?? ""}
            />
          )}
          {currentTab === "policy" && <PolicyView client={client} canWrite={canWrite} />}
          {currentTab === "runtime" && (
            <RuntimeView
              client={client}
              canWrite={canWrite}
              initialWorkspaceId={inspectWorkspaceId}
            />
          )}
          {currentTab === "audit" && <AuditLogsView client={client} />}
        </div>
      </main>
    </div>
  );
};
