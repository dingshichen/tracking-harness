import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BarChart3,
  Bot,
  Box,
  ChevronDown,
  Cpu,
  FileSearch,
  FolderGit2,
  Gauge,
  Globe,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Shield,
  Sliders,
  UserCircle2,
  Users,
  X
} from "lucide-react";
import type {
  AuthTokensResponse,
  AuthUser,
  OrganizationSummary,
  OrgMembershipItem,
  OrgRole
} from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  loadPersistedAdminSession,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "./api/admin-client.js";
import {
  applyThemeToDocument,
  parseThemePreference,
  resolveEffectiveTheme,
  subscribeSystemTheme,
  type ThemePreference
} from "@tracking-harness/ui/theme";
import {
  AuthDynamicBackground,
  AuthThemeSwitcher,
  Button,
  DropdownButton,
  ThemePreferenceMenuGroup
} from "@tracking-harness/ui/primitives";
import { formatOrgRoleLabel } from "./utils/labels.js";
import { AdminLoginView } from "./components/AdminLoginView.js";
import { AdminToastProvider, useAdminToast } from "./components/AdminToast.js";
import { AuditLogsView } from "./components/AuditLogsView.js";
import { BotsView } from "./components/BotsView.js";
import { MyProfileView } from "./components/MyProfileView.js";
import { MyResourcesView } from "./components/MyResourcesView.js";
import { MyUsageView } from "./components/MyUsageView.js";
import { OverviewView, type OverviewNavigateBotsTarget } from "./components/OverviewView.js";
import { PolicyView } from "./components/PolicyView.js";
import { ProvidersModelsView } from "./components/ProvidersModelsView.js";
import { QuotasUsageView } from "./components/QuotasUsageView.js";
import { RuntimeView } from "./components/RuntimeView.js";
import { parseSsoAuthorizeParams, SsoAuthorizeView, SsoStatusCard } from "./components/SsoAuthorizeView.js";
import { UsersView } from "./components/UsersView.js";
import { WebToolsView } from "./components/WebToolsView.js";
import { WorkspacesView } from "./components/WorkspacesView.js";

export type AdminTabId =
  | "my-usage"
  | "profile"
  | "my-resources"
  | "overview"
  | "users"
  | "bots"
  | "workspaces"
  | "providers"
  | "web-tools"
  | "quotas"
  | "policy"
  | "runtime"
  | "audit";

interface NavItem {
  id: AdminTabId;
  section: "personal" | "admin";
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  allowedRoles: OrgRole[];
}

const PERSONAL_NAV_ITEMS: NavItem[] = [
  { id: "my-usage", section: "personal", label: "我的用量", icon: Gauge, allowedRoles: ["org_admin", "auditor", "member"] },
  { id: "profile", section: "personal", label: "个人资料与安全", icon: UserCircle2, allowedRoles: ["org_admin", "auditor", "member"] },
  { id: "my-resources", section: "personal", label: "我的模型与策略", icon: FolderGit2, allowedRoles: ["org_admin", "auditor", "member"] }
];

const ADMIN_NAV_ITEMS: NavItem[] = [
  { id: "overview", section: "admin", label: "总览", icon: LayoutDashboard, allowedRoles: ["org_admin", "auditor"] },
  { id: "users", section: "admin", label: "用户与角色", icon: Users, allowedRoles: ["org_admin", "auditor"] },
  { id: "bots", section: "admin", label: "Bot", icon: Bot, allowedRoles: ["org_admin", "auditor"] },
  { id: "workspaces", section: "admin", label: "会话空间", icon: Box, allowedRoles: ["org_admin", "auditor"] },
  { id: "providers", section: "admin", label: "供应商与模型", icon: Cpu, allowedRoles: ["org_admin", "auditor"] },
  { id: "web-tools", section: "admin", label: "联网工具", icon: Globe, allowedRoles: ["org_admin", "auditor"] },
  { id: "quotas", section: "admin", label: "配额与用量", icon: BarChart3, allowedRoles: ["org_admin", "auditor"] },
  { id: "policy", section: "admin", label: "安全策略", icon: Sliders, allowedRoles: ["org_admin"] },
  { id: "runtime", section: "admin", label: "运行数据巡检", icon: Activity, allowedRoles: ["org_admin", "auditor"] },
  { id: "audit", section: "admin", label: "审计日志", icon: FileSearch, allowedRoles: ["org_admin", "auditor"] }
];

const ALL_NAV_ITEMS: NavItem[] = [...PERSONAL_NAV_ITEMS, ...ADMIN_NAV_ITEMS];

const ADMIN_THEME_STORAGE_KEY = "tracking-harness:admin-theme";

function loadPersistedAdminTheme(): ThemePreference {
  if (typeof window === "undefined") return "light";
  try {
    const pref = parseThemePreference(
      window.localStorage.getItem(ADMIN_THEME_STORAGE_KEY),
      "light"
    );
    applyThemeToDocument(resolveEffectiveTheme(pref));
    return pref;
  } catch {
    return "light";
  }
}

function savePersistedAdminTheme(theme: ThemePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ADMIN_THEME_STORAGE_KEY, theme);
  } catch {
    // 忽略受限存储异常
  }
}

function readLocationNavigation(): { tab: AdminTabId | null; botId: string | null } {
  if (typeof window === "undefined") return { tab: null, botId: null };
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab") as AdminTabId | null;
  const tab = rawTab && ALL_NAV_ITEMS.some((i) => i.id === rawTab) ? rawTab : null;
  const rawBotId = params.get("botId")?.trim() || null;
  return {
    tab,
    botId: tab === "bots" ? rawBotId : null
  };
}

function writeNavigationToUrl(
  nextTab: AdminTabId,
  options?: { botId?: string | null; replace?: boolean }
): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("tab", nextTab);
    if (nextTab === "bots" && options?.botId?.trim()) {
      url.searchParams.set("botId", options.botId.trim());
    } else {
      url.searchParams.delete("botId");
    }
    const nextRelative = `${url.pathname}${url.search}${url.hash}`;
    const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextRelative === currentRelative) return;
    const state = {
      tab: nextTab,
      botId: nextTab === "bots" ? (options?.botId?.trim() || null) : null
    };
    if (options?.replace) {
      window.history.replaceState(state, "", nextRelative);
    } else {
      window.history.pushState(state, "", nextRelative);
    }
  } catch {
    // 忽略受限历史记录环境异常
  }
}

/**
 * Tracking Harness 统一中控门户应用入口（全员个人中心 + 组织管理控制台 + SSO 授权页）。
 * @author ding.shichen
 */
export const App: React.FC<{
  initialClient?: AdminControlCenterClient;
  onSsoRedirect?: (targetUrl: string) => void;
}> = ({ initialClient, onSsoRedirect }) => (
  <AdminToastProvider>
    <AdminPortalRoot initialClient={initialClient} onSsoRedirect={onSsoRedirect} />
  </AdminToastProvider>
);

const AdminPortalRoot: React.FC<{
  initialClient?: AdminControlCenterClient;
  onSsoRedirect?: (targetUrl: string) => void;
}> = ({ initialClient, onSsoRedirect }) => {
  const toast = useAdminToast();
  const [ccUrl] = useState(resolveDefaultAdminControlCenterUrl);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [authState, setAuthState] = useState<"checking" | "unauthenticated" | "authenticated">("checking");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [activeOrg, setActiveOrg] = useState<OrganizationSummary | null>(null);
  const [orgRole, setOrgRole] = useState<OrgRole>("member");
  const [organizations, setOrganizations] = useState<OrgMembershipItem[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<AdminTabId | null>(() => readLocationNavigation().tab);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(() => readLocationNavigation().botId);
  const [inspectWorkspaceId, setInspectWorkspaceId] = useState<string | null>(null);
  const [botOwnerFilter, setBotOwnerFilter] = useState<{
    userId: string;
    displayName: string;
    email: string;
  } | null>(null);
  const [botsInitialTarget, setBotsInitialTarget] = useState<OverviewNavigateBotsTarget | null>(null);
  const [usersInitialStatus, setUsersInitialStatus] = useState<"" | "active" | "disabled">("");
  const [workspacesInitialStatus, setWorkspacesInitialStatus] = useState<"all" | "running" | "stopped" | "starting" | "error">("all");
  const [quotasInitialTarget, setQuotasInitialTarget] = useState<{ range?: "today" | "7d" | "30d"; query?: string } | null>(null);
  const [navResetVersion, setNavResetVersion] = useState(0);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() =>
    loadPersistedAdminTheme()
  );
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const refreshTokenRef = useRef<string | null>(null);
  const [ssoAuthorizing, setSsoAuthorizing] = useState(false);
  const [ssoCompleted, setSsoCompleted] = useState(false);
  const [ssoAllowedRedirectOrigins, setSsoAllowedRedirectOrigins] = useState<string[] | undefined>(
    undefined
  );

  const isSsoRoutePath = useMemo(() => {
    if (typeof window === "undefined") return false;
    const sp = new URLSearchParams(window.location.search);
    return window.location.pathname === "/sso/authorize" || sp.get("sso") === "1";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeof window !== "undefined" ? window.location.pathname + window.location.search : ""]);

  const [ssoPolicyLoaded, setSsoPolicyLoaded] = useState(() => !isSsoRoutePath);

  const ssoParsed = useMemo(() => {
    if (typeof window === "undefined") {
      return { isSsoRoute: false, params: null, parseError: null };
    }
    return parseSsoAuthorizeParams(window.location, {
      currentOrigin: window.location.origin,
      allowedRedirectOrigins: ssoAllowedRedirectOrigins
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    typeof window !== "undefined" ? window.location.pathname + window.location.search : "",
    ssoAllowedRedirectOrigins
  ]);

  const redirectTo = useRef<(url: string) => void>((url) => {
    window.location.assign(url);
  });
  redirectTo.current = onSsoRedirect ?? ((url: string) => window.location.assign(url));

  const client = useMemo(
    () =>
      initialClient ??
      new AdminControlCenterClient(ccUrl, {
        onTokensUpdated: (tokens) => {
          refreshTokenRef.current = tokens.refreshToken;
          savePersistedAdminSession({
            controlCenterUrl: ccUrl,
            refreshToken: tokens.refreshToken
          });
          setUser(tokens.user);
          setActiveOrg(tokens.activeOrg);
          setOrgRole(tokens.orgRole);
          setOrganizations(tokens.organizations);
        },
        onAuthExpired: () => {
          refreshTokenRef.current = null;
          savePersistedAdminSession(null);
          setUser(null);
          setActiveOrg(null);
          setOrganizations([]);
          setCurrentSessionId(null);
          setActiveTab(null);
          setSelectedBotId(null);
          setInspectWorkspaceId(null);
          setBotOwnerFilter(null);
          setMobileNavOpen(false);
          setAuthState("unauthenticated");
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [initialClient]
  );

  useLayoutEffect(() => {
    applyThemeToDocument(resolveEffectiveTheme(themePreference));
    savePersistedAdminTheme(themePreference);
  }, [themePreference]);

  useEffect(() => {
    if (themePreference !== "system") return;
    return subscribeSystemTheme(applyThemeToDocument);
  }, [themePreference]);

  const applyTokens = (tokens: AuthTokensResponse, baseUrl?: string) => {
    const resolvedUrl = (baseUrl ?? ccUrl).replace(/\/+$/, "");
    refreshTokenRef.current = tokens.refreshToken;
    client.setBaseUrl(resolvedUrl);
    client.setTokens(tokens.accessToken, tokens.refreshToken);
    savePersistedAdminSession({
      controlCenterUrl: resolvedUrl,
      refreshToken: tokens.refreshToken
    });
    setUser(tokens.user);
    setActiveOrg(tokens.activeOrg);
    setOrgRole(tokens.orgRole);
    setOrganizations(tokens.organizations ?? []);
    setAuthState("authenticated");
  };

  useEffect(() => {
    if (!isSsoRoutePath) {
      setSsoPolicyLoaded(true);
      return;
    }
    let cancelled = false;
    setSsoPolicyLoaded(false);
    void client
      .getAuthStatus()
      .then((status) => {
        if (!cancelled) {
          setSsoAllowedRedirectOrigins(status?.ssoAllowedRedirectOrigins);
          setSsoPolicyLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSsoAllowedRedirectOrigins(undefined);
          setSsoPolicyLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, isSsoRoutePath]);

  useEffect(() => {
    if (authState !== "authenticated" || ssoParsed.isSsoRoute) return;
    let cancelled = false;
    void client
      .getMe()
      .then((me) => {
        if (!cancelled && me?.currentSessionId) {
          setCurrentSessionId(me.currentSessionId);
        }
      })
      .catch(() => {
        // 忽略测试 mock 未实现 getMe 的场景
      });
    return () => {
      cancelled = true;
    };
  }, [authState, client, ssoParsed.isSsoRoute, activeOrg?.id]);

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

  useEffect(() => {
    if (typeof window === "undefined" || ssoParsed.isSsoRoute) return;
    const handlePopState = () => {
      const next = readLocationNavigation();
      setActiveTab(next.tab);
      setSelectedBotId(next.botId);
      if (next.tab !== "bots") {
        setBotOwnerFilter(null);
        setBotsInitialTarget(null);
      }
      if (next.tab !== "runtime") {
        setInspectWorkspaceId(null);
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [ssoParsed.isSsoRoute]);

  useEffect(() => {
    if (!mobileNavOpen || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [mobileNavOpen]);

  const navigateToTab = (
    nextTab: AdminTabId,
    options?: { botId?: string | null; replace?: boolean }
  ) => {
    const nextBotId = nextTab === "bots" ? (options?.botId?.trim() || null) : null;
    setActiveTab(nextTab);
    setSelectedBotId(nextBotId);
    if (nextTab !== "runtime") {
      setInspectWorkspaceId(null);
    }
    if (!ssoParsed.isSsoRoute) {
      writeNavigationToUrl(nextTab, { botId: nextBotId, replace: options?.replace });
    }
  };

  const handleLogout = async () => {
    try {
      await client.logout();
    } catch {
      // 忽略网络异常，强制清除本地凭据
    }
    refreshTokenRef.current = null;
    savePersistedAdminSession(null);
    client.setTokens(null, null);
    setUser(null);
    setActiveOrg(null);
    setOrganizations([]);
    setCurrentSessionId(null);
    setActiveTab(null);
    setSelectedBotId(null);
    setInspectWorkspaceId(null);
    setBotOwnerFilter(null);
    setMobileNavOpen(false);
    setAuthState("unauthenticated");
  };

  const handleInteractiveAuthenticated = async (
    tokens: AuthTokensResponse,
    meta?: { isBootstrap?: boolean }
  ) => {
    applyTokens(tokens);
    if (ssoParsed.isSsoRoute && ssoParsed.params) {
      setSsoAuthorizing(true);
      setAuthError(null);
      try {
        const authRes = await client.authorizeSso({
          clientType: ssoParsed.params.clientType,
          redirectUri: ssoParsed.params.redirectUri,
          codeChallenge: ssoParsed.params.codeChallenge,
          codeChallengeMethod: ssoParsed.params.codeChallengeMethod,
          state: ssoParsed.params.state,
          deviceLabel: ssoParsed.params.deviceLabel,
          orgId: tokens.activeOrg.id
        });
        // SSO 首次初始化引导完成后自动撤销一次性引导会话，避免长期残留活跃引导设备
        if (meta?.isBootstrap) {
          await client.logout().catch(() => {});
          savePersistedAdminSession(null);
          refreshTokenRef.current = null;
          client.setTokens(null, null);
        }
        const callbackUrl = new URL(authRes.redirectUri);
        callbackUrl.searchParams.set("code", authRes.code);
        callbackUrl.searchParams.set("state", authRes.state);
        setSsoCompleted(true);
        redirectTo.current(callbackUrl.toString());
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : String(err));
      } finally {
        setSsoAuthorizing(false);
      }
    }
  };

  const hasAdminAccess =
    orgRole === "org_admin" || orgRole === "auditor" || user?.platformRole === "platform_admin";
  const canWrite = orgRole === "org_admin" || user?.platformRole === "platform_admin";
  const effectiveRole: OrgRole =
    user?.platformRole === "platform_admin" || orgRole === "org_admin" ? "org_admin" : orgRole;

  const visiblePersonalItems = PERSONAL_NAV_ITEMS;
  const visibleAdminItems = hasAdminAccess
    ? ADMIN_NAV_ITEMS.filter((item) => item.allowedRoles.includes(effectiveRole))
    : [];
  const allVisibleItems = [...visiblePersonalItems, ...visibleAdminItems];
  const defaultTab: AdminTabId = hasAdminAccess ? "overview" : "my-usage";
  const currentTab: AdminTabId =
    activeTab && allVisibleItems.some((n) => n.id === activeTab) ? activeTab : defaultTab;

  const handleSwitchOrganization = async (orgId: string, notify = false) => {
    const saved = loadPersistedAdminSession();
    const effectiveRefreshToken =
      saved?.refreshToken?.trim() ||
      refreshTokenRef.current?.trim() ||
      client.getRefreshToken?.()?.trim() ||
      null;
    if (!effectiveRefreshToken) {
      const missingErr = new Error("当前会话凭证不可用，请重新登录后再切换组织。");
      if (notify) {
        toast.error(missingErr.message);
      }
      throw missingErr;
    }
    setSwitchingOrgId(orgId);
    try {
      const nextTokens = await client.refreshWithToken(effectiveRefreshToken, orgId);
      const nextHasAdminAccess =
        nextTokens.orgRole === "org_admin" ||
        nextTokens.orgRole === "auditor" ||
        nextTokens.user.platformRole === "platform_admin";
      const nextEffectiveRole: OrgRole =
        nextTokens.user.platformRole === "platform_admin" || nextTokens.orgRole === "org_admin"
          ? "org_admin"
          : nextTokens.orgRole;
      const nextVisibleItems = [
        ...PERSONAL_NAV_ITEMS,
        ...(nextHasAdminAccess
          ? ADMIN_NAV_ITEMS.filter((item) => item.allowedRoles.includes(nextEffectiveRole))
          : [])
      ];
      const nextDefaultTab: AdminTabId = nextHasAdminAccess ? "overview" : "my-usage";
      const resolvedNextTab: AdminTabId =
        currentTab && nextVisibleItems.some((item) => item.id === currentTab)
          ? currentTab
          : nextDefaultTab;

      setBotOwnerFilter(null);
      setBotsInitialTarget(null);
      setSelectedBotId(null);
      setInspectWorkspaceId(null);
      setMobileNavOpen(false);
      if (resolvedNextTab !== activeTab && (activeTab !== null || resolvedNextTab !== currentTab)) {
        setActiveTab(resolvedNextTab);
      }
      if (!ssoParsed.isSsoRoute && typeof window !== "undefined") {
        writeNavigationToUrl(resolvedNextTab, { botId: null, replace: true });
      }
      applyTokens(nextTokens);
      toast.clearAll();
      if (notify) {
        toast.success(`已切换至组织「${nextTokens.activeOrg.name}」`);
      }
    } catch (err) {
      if (notify) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      setSwitchingOrgId(null);
    }
  };

  // 若地址栏携带了无权限或已失效的 tab/botId 参数，登录后修正为当前实际展示菜单，保证刷新后不指错页面 (#589)
  useEffect(() => {
    if (authState !== "authenticated" || ssoParsed.isSsoRoute || typeof window === "undefined") {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const urlTab = params.get("tab");
    const urlBotId = params.get("botId")?.trim() || null;
    const expectedBotId = currentTab === "bots" ? selectedBotId : null;
    if ((urlTab !== null && urlTab !== currentTab) || (urlBotId !== null && urlBotId !== expectedBotId)) {
      writeNavigationToUrl(currentTab, { botId: expectedBotId, replace: true });
    }
  }, [authState, ssoParsed.isSsoRoute, currentTab, selectedBotId]);

  if (authState === "checking" || ssoAuthorizing || (isSsoRoutePath && !ssoPolicyLoaded)) {
    return (
      <div
        className="relative flex h-screen w-screen items-center justify-center overflow-hidden bg-canvas text-xs text-fg-secondary"
      >
        <AuthDynamicBackground />
        <div className="relative z-10 flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          <span>{ssoAuthorizing ? "正在签发单点登录授权并返回应用..." : "正在校验中控中心会话..."}</span>
        </div>
      </div>
    );
  }

  const goHomeFromSso = () => {
    window.history.replaceState({}, "", "/");
    window.location.reload();
  };

  // SSO 授权参数错误页
  if (ssoParsed.isSsoRoute && ssoParsed.parseError) {
    return (
      <SsoStatusCard
        kind="error"
        testId="sso-invalid-request"
        title="无效的单点登录请求"
        description={ssoParsed.parseError}
        onGoHome={goHomeFromSso}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
      />
    );
  }

  if (ssoCompleted) {
    return (
      <SsoStatusCard
        kind="completed"
        testId="sso-authorize-completed"
        title="授权已完成，正在返回应用"
        description="如果您从桌面端发起登录，可切换回客户端或返回中控首页。"
        onGoHome={goHomeFromSso}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
      />
    );
  }

  if (authState === "unauthenticated") {
    const ssoContext =
      ssoParsed.isSsoRoute && ssoParsed.params
        ? {
            clientType: ssoParsed.params.clientType,
            deviceLabel: ssoParsed.params.deviceLabel,
            redirectOrigin: (() => {
              try {
                return new URL(ssoParsed.params.redirectUri).origin;
              } catch {
                return ssoParsed.params.redirectUri;
              }
            })()
          }
        : null;

    return (
      <AdminLoginView
        client={client}
        controlCenterUrl={ccUrl}
        onAuthenticated={(tokens, meta) => void handleInteractiveAuthenticated(tokens, meta)}
        initialError={authError}
        ssoContext={ssoContext}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
      />
    );
  }

  // 浏览器已处于登录态访问 /sso/authorize：展示「以当前账号继续 / 切换账号」一键确认页
  if (ssoParsed.isSsoRoute && ssoParsed.params && user && activeOrg) {
    return (
      <SsoAuthorizeView
        client={client}
        params={ssoParsed.params}
        user={user}
        activeOrg={activeOrg}
        orgRole={orgRole}
        organizations={organizations}
        allowedRedirectOrigins={ssoAllowedRedirectOrigins}
        onSwitchAccount={handleLogout}
        onRedirect={(url) => redirectTo.current(url)}
        onGoHome={goHomeFromSso}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
      />
    );
  }

  const accountDisplayName = user?.displayName?.trim() || user?.email || "账户";
  const accountInitial = Array.from(accountDisplayName)[0]?.toUpperCase() || "账";
  const accountRoleLabel = formatOrgRoleLabel(orgRole);
  const accountTriggerLabel = activeOrg?.name
    ? `${accountDisplayName} · ${accountRoleLabel} · ${activeOrg.name}`
    : `${accountDisplayName} · ${accountRoleLabel}`;
  const hasMultipleNavGroups = visiblePersonalItems.length > 0 && visibleAdminItems.length > 0;

  const currentNavItem = allVisibleItems.find((item) => item.id === currentTab);

  const renderNavButton = (item: NavItem) => {
    const Icon = item.icon;
    const active = currentTab === item.id;
    return (
      <Button
        key={item.id}
        variant="ghost"
        size="md"
        fullWidth
        active={active}
        disableTransition
        aria-current={active ? "page" : undefined}
        onClick={() => {
          if (item.id === "bots") {
            setBotOwnerFilter(null);
            setBotsInitialTarget(null);
          } else if (item.id === "users") {
            setUsersInitialStatus("");
          } else if (item.id === "workspaces") {
            setWorkspacesInitialStatus("all");
          } else if (item.id === "quotas") {
            setQuotasInitialTarget(null);
          }
          setInspectWorkspaceId(null);
          setMobileNavOpen(false);
          setNavResetVersion((v) => v + 1);
          navigateToTab(item.id, { botId: null });
        }}
        className={`justify-start gap-2.5 px-3 ${
          active
            ? "bg-accent-soft/80 font-medium text-fg"
            : "text-fg-secondary hover:text-fg"
        }`}
      >
        <Icon className={`h-4 w-4 shrink-0 ${active ? "text-accent" : "text-fg-muted"}`} />
        <span className="truncate">{item.label}</span>
      </Button>
    );
  };

  return (
    <div
      data-testid="admin-console-shell"
      className="relative flex h-screen w-screen overflow-hidden bg-canvas text-fg"
    >
      {mobileNavOpen && (
        <div
          data-testid="admin-sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileNavOpen(false)}
          className="fixed inset-0 z-40 bg-black/35 lg:hidden"
        />
      )}

      <aside
        id="admin-sidebar-nav"
        aria-label="中控导航栏"
        data-mobile-open={mobileNavOpen ? "true" : "false"}
        className={`fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col justify-between border-r border-subtle bg-sidebar p-2.5 transition-transform duration-200 lg:static lg:z-auto lg:w-48 lg:translate-x-0 xl:w-64 xl:p-3 ${
          mobileNavOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="space-y-4 overflow-y-auto slim-scroll pr-0.5">
          <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1">
              {organizations.length > 1 ? (
                <DropdownButton
                  data-testid="admin-sidebar-brand"
                  menuTestId="sidebar-org-switcher-menu"
                  title={`切换组织：${activeOrg?.name ?? "未命名组织"}`}
                  aria-label={`切换组织，当前组织：${activeOrg?.name ?? "未命名组织"}`}
                  menuAriaLabel="切换所属组织"
                  variant="ghost"
                  size="sm"
                  fullWidth
                  disabled={switchingOrgId !== null}
                  placement="bottom-start"
                  matchTriggerWidth
                  triggerClassName="justify-between gap-2 px-2 py-1.5 text-left text-fg"
                  items={organizations.map((org) => ({
                    id: org.orgId,
                    label: org.orgName,
                    description: formatOrgRoleLabel(org.role),
                    selected: org.orgId === activeOrg?.id,
                    disabled: org.orgId === activeOrg?.id || switchingOrgId !== null,
                    testId: `sidebar-org-option-${org.orgId}`,
                    onSelect: () => {
                      void handleSwitchOrganization(org.orgId, true).catch(() => {});
                    }
                  }))}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
                      <Shield className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-semibold leading-tight">
                      {activeOrg?.name ?? "未命名组织"}
                    </span>
                  </span>
                </DropdownButton>
              ) : (
                <div
                  data-testid="admin-sidebar-brand"
                  title={activeOrg?.name ?? "未命名组织"}
                  className="flex items-center gap-2.5 px-2 pt-1"
                >
                  <div
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"
                  >
                    <Shield className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1 truncate text-xs font-semibold leading-tight">
                    {activeOrg?.name ?? "未命名组织"}
                  </div>
                </div>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="关闭导航菜单"
              data-testid="admin-sidebar-close-btn"
              onClick={() => setMobileNavOpen(false)}
              className="shrink-0 lg:hidden"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <nav aria-label="中控台导航" className="space-y-3">
            <div className="space-y-1">
              {hasMultipleNavGroups && (
                <div
                  data-testid="sidebar-nav-group-personal"
                  className="px-3 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-muted"
                >
                  个人中心
                </div>
              )}
              {visiblePersonalItems.map(renderNavButton)}
            </div>

            {visibleAdminItems.length > 0 && (
              <div
                data-testid="sidebar-nav-group-admin"
                className="space-y-1 border-t border-subtle pt-3"
              >
                <div
                  className="px-3 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-muted"
                >
                  组织管理
                </div>
                {visibleAdminItems.map(renderNavButton)}
              </div>
            )}
          </nav>
        </div>

        <div className="relative flex items-center gap-1 pt-2 border-t border-subtle">
          <DropdownButton
            data-testid="sidebar-account-trigger"
            title={accountTriggerLabel}
            aria-label={`账户菜单：${accountTriggerLabel}`}
            menuAriaLabel="账户菜单"
            variant="ghost"
            size="sm"
            hideChevron
            open={accountMenuOpen}
            onOpenChange={setAccountMenuOpen}
            placement="top-start"
            triggerClassName="min-w-0 flex-1 justify-start gap-2.5 px-1.5 py-1.5 text-left text-fg"
            menuClassName="w-68 p-2"
            renderMenu={({ close }) => (
              <div className="space-y-2 text-xs">
                <div
                  data-testid="sidebar-account-identity"
                  className="px-2 py-1 border-b border-subtle"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="truncate font-semibold text-fg">
                      {user?.displayName}
                    </div>
                    <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">
                      {accountRoleLabel}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-fg-muted">
                    {user?.email}{activeOrg?.name ? ` · ${activeOrg.name}` : ""}
                  </div>
                </div>

                <ThemePreferenceMenuGroup
                  value={themePreference}
                  onChange={setThemePreference}
                />

                <div className="border-t border-subtle pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      close();
                      void handleLogout();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-danger transition hover:bg-danger/10"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>退出登录</span>
                  </button>
                </div>
              </div>
            )}
          >
            <span
              data-testid="sidebar-account-avatar"
              aria-hidden="true"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent"
            >
              {accountInitial}
            </span>
            <span className="min-w-0 flex-1 text-left leading-tight">
              <span
                data-testid="sidebar-account-name"
                className="block truncate text-xs font-medium text-fg"
              >
                {accountDisplayName}
              </span>
              <span
                data-testid="sidebar-account-role"
                className="block truncate text-[11px] text-fg-muted"
              >
                {accountRoleLabel}
              </span>
            </span>
            <ChevronDown className="h-3 w-3 shrink-0 text-fg-muted" />
          </DropdownButton>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle bg-sidebar px-3 py-2 lg:hidden">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="admin-sidebar-toggle"
              aria-label={mobileNavOpen ? "关闭导航菜单" : "打开导航菜单"}
              aria-expanded={mobileNavOpen}
              aria-controls="admin-sidebar-nav"
              onClick={() => setMobileNavOpen((prev) => !prev)}
            >
              <Menu className="h-4 w-4" />
            </Button>
            <span className="truncate text-xs font-semibold text-fg">
              {currentNavItem?.label ?? activeOrg?.name ?? "中控门户"}
            </span>
          </div>
          {activeOrg?.name && (
            <span className="truncate text-[11px] text-fg-muted">{activeOrg.name}</span>
          )}
        </header>

        <main className="slim-scroll min-w-0 flex-1 overflow-y-auto p-4 xl:p-6">
        <div key={activeOrg?.id ?? "no-org"} className="mx-auto max-w-6xl">
          {currentTab === "my-usage" && <MyUsageView client={client} />}
          {currentTab === "profile" && user && activeOrg && (
            <MyProfileView
              client={client}
              user={user}
              activeOrg={activeOrg}
              orgRole={orgRole}
              organizations={organizations}
              currentSessionId={currentSessionId}
              onUserUpdated={(next) => setUser(next)}
              onSwitchOrganization={(orgId) => handleSwitchOrganization(orgId, false)}
            />
          )}
          {currentTab === "my-resources" && <MyResourcesView client={client} />}
          {hasAdminAccess && currentTab === "overview" && (
            <OverviewView
              client={client}
              onNavigateBots={(target) => {
                setBotOwnerFilter(null);
                setBotsInitialTarget(target ?? null);
                setNavResetVersion((v) => v + 1);
                navigateToTab("bots", { botId: null });
              }}
              onNavigateUsers={(target) => {
                setUsersInitialStatus(target?.statusFilter ?? "");
                setNavResetVersion((v) => v + 1);
                navigateToTab("users", { botId: null });
              }}
              onNavigateWorkspaces={(target) => {
                setWorkspacesInitialStatus(target?.statusFilter ?? "all");
                setNavResetVersion((v) => v + 1);
                navigateToTab("workspaces", { botId: null });
              }}
              onNavigateQuotas={(target) => {
                setQuotasInitialTarget(target ?? null);
                setNavResetVersion((v) => v + 1);
                navigateToTab("quotas", { botId: null });
              }}
            />
          )}
          {hasAdminAccess && currentTab === "users" && (
            <UsersView
              client={client}
              canWrite={canWrite}
              currentUserId={user?.id}
              isPlatformAdmin={user?.platformRole === "platform_admin"}
              initialStatusFilter={usersInitialStatus}
              resetVersion={navResetVersion}
              onInspectUserBots={(member) => {
                setBotsInitialTarget(null);
                setBotOwnerFilter({
                  userId: member.userId,
                  displayName: member.displayName,
                  email: member.email
                });
                setNavResetVersion((v) => v + 1);
                navigateToTab("bots", { botId: null });
              }}
            />
          )}
          {hasAdminAccess && currentTab === "bots" && (
            <BotsView
              client={client}
              canWrite={canWrite}
              initialOwner={botOwnerFilter}
              initialViewMode={botsInitialTarget?.viewMode}
              initialRuntimeFilter={botsInitialTarget?.runtimeFilter}
              initialTicketStateGroup={botsInitialTarget?.ticketStateGroup}
              resetVersion={navResetVersion}
              selectedBotId={selectedBotId}
              onSelectedBotIdChange={(nextBotId, opts) => {
                setSelectedBotId(nextBotId);
                if (!ssoParsed.isSsoRoute) {
                  writeNavigationToUrl("bots", { botId: nextBotId, replace: opts?.replace });
                }
              }}
            />
          )}
          {hasAdminAccess && currentTab === "workspaces" && (
            <WorkspacesView
              client={client}
              canWrite={canWrite}
              initialStatusFilter={workspacesInitialStatus}
              resetVersion={navResetVersion}
              onInspectRuntime={(wsId) => {
                setInspectWorkspaceId(wsId);
                navigateToTab("runtime");
              }}
            />
          )}
          {hasAdminAccess && currentTab === "providers" && (
            <ProvidersModelsView client={client} canWrite={canWrite} />
          )}
          {hasAdminAccess && currentTab === "web-tools" && (
            <WebToolsView client={client} canWrite={canWrite} />
          )}
          {hasAdminAccess && currentTab === "quotas" && (
            <QuotasUsageView
              client={client}
              canWrite={canWrite}
              orgId={activeOrg?.id ?? ""}
              orgName={activeOrg?.name}
              initialRange={quotasInitialTarget?.range}
              initialLogsQuery={quotasInitialTarget?.query}
              resetVersion={navResetVersion}
            />
          )}
          {canWrite && currentTab === "policy" && (
            <PolicyView
              client={client}
              canWrite={canWrite}
              isPlatformAdmin={user?.platformRole === "platform_admin"}
            />
          )}
          {hasAdminAccess && currentTab === "runtime" && (
            <RuntimeView
              client={client}
              canWrite={canWrite}
              initialWorkspaceId={inspectWorkspaceId}
            />
          )}
          {hasAdminAccess && currentTab === "audit" && <AuditLogsView client={client} />}
        </div>
        </main>
      </div>
    </div>
  );
};
