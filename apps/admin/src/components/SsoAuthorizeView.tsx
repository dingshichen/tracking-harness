import React, { useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, Globe, Laptop, Loader2, LogOut, ShieldAlert, X } from "lucide-react";
import type {
  OrganizationSummary,
  OrgMembershipItem,
  OrgRole,
  AuthUser,
  SsoClientType
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  AuthDynamicBackground,
  AuthThemeSwitcher,
  Button,
  Select
} from "@tracking-harness/ui/primitives";
import type { ThemePreference } from "@tracking-harness/ui/theme";
import { formatOrgRoleLabel, formatPlatformRoleLabel } from "../utils/labels.js";
import { StatusBadge } from "./AdminPrimitives.js";

export interface SsoAuthorizeParams {
  clientType: SsoClientType;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state: string;
  deviceLabel?: string;
}

export interface SsoRedirectValidationOptions {
  currentOrigin?: string;
  allowedRedirectOrigins?: string[];
}

/**
 * 校验 SSO redirect_uri 安全性（防止开放重定向与凭据注入），口径与控制面 AuthService.validateSsoRedirectUri 保持一致。
 * 合法返回 null，不合法返回面向用户的中文错误提示。
 * @author ding.shichen
 */
export function validateSsoRedirectUri(
  clientType: SsoClientType,
  redirectUri: string,
  options?: SsoRedirectValidationOptions
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return "回调地址格式不正确。";
  }

  if (parsed.username || parsed.password) {
    return "回调地址不能包含用户名或密码凭据。";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "无效的回调地址协议，仅支持 HTTP 或 HTTPS。";
  }
  if (parsed.pathname !== "/auth/callback") {
    return "回调路径必须严格匹配 /auth/callback。";
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  const origin = parsed.origin.replace(/\/+$/, "");
  const allowedOrigins = (options?.allowedRedirectOrigins ?? [])
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  if (clientType === "desktop") {
    if ((isLoopback && parsed.protocol === "http:") || allowedOrigins.includes(origin)) {
      return null;
    }
    return "桌面端登录回调地址仅允许本地回环地址或已配置白名单来源。";
  }

  if (allowedOrigins.length > 0) {
    if (allowedOrigins.includes(origin)) {
      return null;
    }
    return "Web 端登录回调地址来源不在允许的白名单中。";
  }

  if (isLoopback) {
    return null;
  }

  const rawCurrentOrigin =
    options?.currentOrigin ??
    (typeof window !== "undefined" && window.location?.origin ? window.location.origin : undefined);
  if (rawCurrentOrigin) {
    try {
      const currentUrl = new URL(rawCurrentOrigin);
      const currentHost = currentUrl.hostname.toLowerCase();
      if (
        host === currentHost &&
        (parsed.protocol === "https:" || parsed.protocol === currentUrl.protocol)
      ) {
        return null;
      }
    } catch {
      // 忽略无效的当前页面 origin
    }
  }

  return "Web 端登录回调地址来源不被允许。";
}

export function parseSsoAuthorizeParams(
  loc: Pick<Location, "pathname" | "search"> & Partial<Pick<Location, "origin">>,
  options?: SsoRedirectValidationOptions
): {
  isSsoRoute: boolean;
  params: SsoAuthorizeParams | null;
  parseError: string | null;
} {
  const sp = new URLSearchParams(loc.search);
  const isSsoRoute = loc.pathname === "/sso/authorize" || sp.get("sso") === "1";
  if (!isSsoRoute) {
    return { isSsoRoute: false, params: null, parseError: null };
  }

  const clientRaw = sp.get("client") ?? sp.get("clientType");
  const redirectUri = sp.get("redirect_uri")?.trim() ?? "";
  const codeChallenge = sp.get("code_challenge")?.trim() ?? "";
  const method = sp.get("code_challenge_method")?.trim() || "S256";
  const state = sp.get("state")?.trim() ?? "";
  const deviceLabel = sp.get("device_label")?.trim() || undefined;

  if (clientRaw !== "desktop" && clientRaw !== "web") {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "缺少或无效的客户端类型，仅支持桌面端或 Web 端登录请求。"
    };
  }
  if (!redirectUri || !codeChallenge || !state) {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "单点登录授权请求参数不完整，请重新从应用发起登录。"
    };
  }
  if (method !== "S256") {
    return {
      isSsoRoute: true,
      params: null,
      parseError: "仅支持 PKCE S256 安全校验方式。"
    };
  }

  const redirectError = validateSsoRedirectUri(clientRaw, redirectUri, {
    currentOrigin: options?.currentOrigin ?? loc.origin,
    allowedRedirectOrigins: options?.allowedRedirectOrigins
  });
  if (redirectError) {
    return {
      isSsoRoute: true,
      params: null,
      parseError: redirectError
    };
  }

  return {
    isSsoRoute: true,
    params: {
      clientType: clientRaw,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: "S256",
      state,
      deviceLabel
    },
    parseError: null
  };
}

/**
 * 统一的 SSO 授权结果/错误状态卡片：与登录页保持一致的图标底托与全宽主按钮，并提供返回中控首页兜底入口。
 * @author ding.shichen
 */
export const SsoStatusCard: React.FC<{
  kind: "error" | "completed";
  title: string;
  description?: string;
  testId: string;
  onGoHome: () => void;
  themePreference?: ThemePreference;
  onThemePreferenceChange?: (next: ThemePreference) => void;
}> = ({
  kind,
  title,
  description,
  testId,
  onGoHome,
  themePreference,
  onThemePreferenceChange
}) => {
  const isError = kind === "error";
  return (
    <div
      data-testid={testId}
      className="relative flex min-h-screen w-screen items-center justify-center overflow-x-hidden p-6 bg-canvas text-fg"
    >
      <AuthDynamicBackground />
      {themePreference && onThemePreferenceChange && (
        <div className="absolute right-4 top-4 z-10">
          <AuthThemeSwitcher
            value={themePreference}
            onChange={onThemePreferenceChange}
          />
        </div>
      )}
      <div className="auth-glass-card relative z-10 w-full max-w-md space-y-5 rounded-2xl p-6 text-center border border-strong">
        <div
          data-testid="sso-status-icon-badge"
          className={`mx-auto flex h-10 w-10 items-center justify-center rounded-xl ${
            isError
              ? "bg-danger/10 text-danger"
              : "bg-status-success-bg text-status-success-fg"
          }`}
        >
          {isError ? (
            <ShieldAlert className="h-5 w-5" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
          )}
        </div>
        <div className="space-y-1.5">
          <h1 className="font-editorial text-lg font-semibold">{title}</h1>
          {description && (
            <p className="text-xs leading-relaxed text-fg-secondary">{description}</p>
          )}
        </div>
        <Button
          type="button"
          variant={isError ? "primary" : "secondary"}
          size="md"
          fullWidth
          data-testid="sso-go-home-btn"
          onClick={onGoHome}
        >
          前往中控首页
        </Button>
      </div>
    </div>
  );
};

/**
 * 浏览器已登录态下的 SSO 一键授权确认页面（支持多组织选择、切换账号与拒绝授权）。
 * @author ding.shichen
 */
export const SsoAuthorizeView: React.FC<{
  client: AdminControlCenterClient;
  params: SsoAuthorizeParams;
  user: AuthUser;
  activeOrg: OrganizationSummary;
  orgRole: OrgRole;
  organizations: OrgMembershipItem[];
  onSwitchAccount: () => Promise<void>;
  onRedirect: (targetUrl: string) => void;
  onGoHome?: () => void;
  allowedRedirectOrigins?: string[];
  themePreference?: ThemePreference;
  onThemePreferenceChange?: (next: ThemePreference) => void;
}> = ({
  client,
  params,
  user,
  activeOrg,
  orgRole,
  organizations,
  onSwitchAccount,
  onRedirect,
  onGoHome,
  allowedRedirectOrigins,
  themePreference,
  onThemePreferenceChange
}) => {
  const [selectedOrgId, setSelectedOrgId] = useState(activeOrg.id);
  const [submitting, setSubmitting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const redirectUriError = useMemo(
    () =>
      validateSsoRedirectUri(params.clientType, params.redirectUri, {
        allowedRedirectOrigins
      }),
    [params.clientType, params.redirectUri, allowedRedirectOrigins]
  );

  const selectedMembership =
    organizations.find((o) => o.orgId === selectedOrgId) ?? organizations[0];
  const displayRole = selectedMembership?.role ?? orgRole;

  const handleConfirm = async () => {
    if (redirectUriError) {
      setError(redirectUriError);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const authRes = await client.authorizeSso({
        clientType: params.clientType,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: params.codeChallengeMethod,
        state: params.state,
        deviceLabel: params.deviceLabel,
        orgId: selectedOrgId
      });
      const callbackUrl = new URL(authRes.redirectUri);
      callbackUrl.searchParams.set("code", authRes.code);
      callbackUrl.searchParams.set("state", authRes.state);
      setCompleted(true);
      onRedirect(callbackUrl.toString());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeny = () => {
    if (redirectUriError) {
      setError(redirectUriError);
      return;
    }
    const callbackUrl = new URL(params.redirectUri);
    callbackUrl.searchParams.set("error", "access_denied");
    callbackUrl.searchParams.set("error_description", "用户在浏览器中取消了授权。");
    callbackUrl.searchParams.set("state", params.state);
    onRedirect(callbackUrl.toString());
  };

  const handleSwitch = async () => {
    setSwitching(true);
    try {
      await onSwitchAccount();
    } finally {
      setSwitching(false);
    }
  };

  const themeControl =
    themePreference && onThemePreferenceChange ? (
      <div className="absolute right-4 top-4 z-10">
        <AuthThemeSwitcher
          value={themePreference}
          onChange={onThemePreferenceChange}
        />
      </div>
    ) : null;

  if (completed) {
    return (
      <SsoStatusCard
        kind="completed"
        testId="sso-authorize-completed"
        title="授权已完成，正在返回应用"
        description={
          params.clientType === "desktop"
            ? "如未自动返回桌面端，可切换回客户端或返回中控首页。"
            : "如页面未自动跳转，可前往中控首页或重新发起登录。"
        }
        onGoHome={() => {
          if (onGoHome) {
            onGoHome();
            return;
          }
          window.history.replaceState({}, "", "/");
          window.location.reload();
        }}
        themePreference={themePreference}
        onThemePreferenceChange={onThemePreferenceChange}
      />
    );
  }

  return (
    <div
      data-testid="sso-authorize-confirm"
      className="relative flex min-h-screen w-screen items-center justify-center overflow-x-hidden p-6 bg-canvas text-fg"
    >
      <AuthDynamicBackground />
      {themeControl}
      <div
        className="auth-glass-card relative z-10 w-full max-w-md space-y-5 rounded-2xl p-6 border border-strong"
      >
        <div className="flex items-center gap-3">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent"
          >
            {params.clientType === "desktop" ? (
              <Laptop className="h-5 w-5" />
            ) : (
              <Globe className="h-5 w-5" />
            )}
          </div>
          <div>
            <h1 className="font-editorial text-lg font-semibold">授权登录</h1>
            <p className="text-xs text-fg-secondary">
              {params.clientType === "desktop" ? "桌面端" : "Web 工作台"}
            </p>
          </div>
        </div>

        <div
          className="space-y-3 rounded-xl p-4 bg-sidebar border border-subtle"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-on-solid bg-accent"
              >
                {(user.displayName || user.email).slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold">{user.displayName}</div>
                <div className="font-code truncate text-[11px] text-fg-muted">
                  {user.email}
                </div>
              </div>
            </div>
            <StatusBadge
              tone={displayRole === "member" ? "neutral" : "accent"}
              label={
                user.platformRole === "platform_admin"
                  ? formatPlatformRoleLabel(user.platformRole)
                  : formatOrgRoleLabel(displayRole)
              }
            />
          </div>

          {organizations.length > 1 ? (
            <div>
              <label
                htmlFor="sso-org-select"
                className="mb-1 block text-[11px] font-medium text-fg-secondary"
              >
                选择登录组织
              </label>
              <Select
                id="sso-org-select"
                value={selectedOrgId}
                onChange={(e) => setSelectedOrgId(e.target.value)}
                fullWidth
              >
                {organizations.map((org) => (
                  <option key={org.orgId} value={org.orgId}>
                    {org.orgName}（{formatOrgRoleLabel(org.role)}）
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <div className="flex items-center justify-between text-[11px] text-fg-secondary">
              <span>所属组织</span>
              <span className="font-medium">{activeOrg.name}</span>
            </div>
          )}
        </div>

        {(redirectUriError || error) && (
          <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
            {redirectUriError ?? error}
          </div>
        )}

        <div className="space-y-2">
          <Button
            variant="primary"
            size="md"
            data-testid="sso-confirm-authorize-btn"
            disabled={submitting || switching || Boolean(redirectUriError)}
            onClick={() => void handleConfirm()}
            className="w-full gap-2 px-4 py-2.5 font-semibold"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowRight className="h-3.5 w-3.5" />
            )}
            <span>以 {user.displayName} 继续并授权</span>
          </Button>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              disabled={submitting || switching}
              onClick={() => void handleSwitch()}
              className="flex-1 bg-sidebar px-3"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>切换其他账号</span>
            </Button>
            <Button
              variant="ghost"
              size="md"
              data-testid="sso-deny-authorize-btn"
              disabled={submitting || switching || Boolean(redirectUriError)}
              onClick={handleDeny}
              className="gap-1 px-3 text-danger hover:bg-danger/10 hover:text-danger"
            >
              <X className="h-3.5 w-3.5" />
              <span>拒绝授权</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};
