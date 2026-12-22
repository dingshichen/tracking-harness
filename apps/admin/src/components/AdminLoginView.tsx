import React, { useEffect, useState } from "react";
import { Download, Globe, Laptop, Loader2, Lock, Radio, ShieldCheck } from "lucide-react";
import type { AuthTokensResponse, SsoClientType } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  AuthDynamicBackground,
  AuthThemeSwitcher,
  Button,
  Card,
  Input
} from "@tracking-harness/ui/primitives";
import type { ThemePreference } from "@tracking-harness/ui/theme";
import { resolveDesktopDownload } from "../utils/desktop-downloads.js";

export interface AdminLoginSsoContext {
  clientType: SsoClientType;
  deviceLabel?: string;
  redirectOrigin?: string;
}

/**
 * 中控中心统一登录与首次管理员初始化页面（支持全员登录及外部 SSO 授权来源展示）。
 * @author ding.shichen
 */
export const AdminLoginView: React.FC<{
  client: AdminControlCenterClient;
  controlCenterUrl: string;
  onAuthenticated: (tokens: AuthTokensResponse) => void;
  initialError?: string | null;
  ssoContext?: AdminLoginSsoContext | null;
  themePreference?: ThemePreference;
  onThemePreferenceChange?: (next: ThemePreference) => void;
}> = ({
  client,
  controlCenterUrl,
  onAuthenticated,
  initialError,
  ssoContext,
  themePreference,
  onThemePreferenceChange
}) => {
  const configuredControlCenterUrl = controlCenterUrl.trim().replace(/\/+$/, "");
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [orgName, setOrgName] = useState("默认组织");
  const [displayName, setDisplayName] = useState("管理员");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const probe = async (target: string) => {
    const clean = target.trim().replace(/\/+$/, "");
    if (!clean) return;
    setChecking(true);
    setStatusError(null);
    client.setBaseUrl(clean);
    try {
      const status = await client.getAuthStatus();
      setInitialized(status.initialized);
    } catch (err) {
      setInitialized(null);
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (configuredControlCenterUrl) {
      void probe(configuredControlCenterUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configuredControlCenterUrl]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!email.trim() || !password) {
      setError("请输入邮箱和密码。");
      return;
    }

    setSubmitting(true);
    try {
      client.setBaseUrl(configuredControlCenterUrl);
      const tokens =
        initialized === false
          ? await client.bootstrapAdmin({
              orgName: orgName.trim() || "默认组织",
              displayName: displayName.trim() || "管理员",
              email: email.trim(),
              password
            })
          : await client.login({
              email: email.trim(),
              password,
              deviceLabel: "中控门户"
            });
      onAuthenticated(tokens);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const displayError = error || statusError;
  const desktopDownload = resolveDesktopDownload();

  return (
    <div
      data-testid="admin-login-view"
      className="relative flex min-h-screen w-screen items-center justify-center overflow-x-hidden p-6 bg-canvas text-fg"
    >
      <AuthDynamicBackground />
      {(desktopDownload || (themePreference && onThemePreferenceChange)) && (
        <div className="absolute right-4 top-4 z-10 flex flex-wrap items-center justify-end gap-2">
          {themePreference && onThemePreferenceChange && (
            <AuthThemeSwitcher
              value={themePreference}
              onChange={onThemePreferenceChange}
            />
          )}
          {desktopDownload && (
            <a
              data-testid="desktop-download-link"
              href={desktopDownload.url}
              download
              className="auth-glass-pill inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg border border-subtle"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载 {desktopDownload.label}</span>
            </a>
          )}
        </div>
      )}
      <div className="auth-login-stage relative z-10">
        <div className="auth-stage-kicker" aria-hidden="true">
          <span className="auth-stage-kicker-mark">◢</span>
          <span>中控链路 · 管理节点</span>
          <span>实时接入</span>
        </div>
        <div className="auth-command-shell">
          <Card
            variant="glass"
            padding="none"
            className="auth-command-card w-full rounded-2xl border p-6"
          >
        <div className="auth-card-rail" aria-hidden="true">
          <span>CONTROL / CENTER</span>
          <span className="auth-card-rail-live">
            <span className="auth-status-led" />
            在线
          </span>
        </div>
        <div className="mb-5 flex items-center gap-3">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent"
          >
            <ShieldCheck className="h-5 w-5" />
          </div>
          <h1 className="font-editorial text-lg font-semibold">
            {initialized === false ? "初始化中控中心" : "中控中心"}
          </h1>
        </div>

        <div className="auth-card-status" aria-hidden="true">
          <span><Radio className="h-3 w-3" />安全链路</span>
          <span><span className="auth-status-led" />系统在线</span>
        </div>
        <div className="auth-card-divider" aria-hidden="true" />

        {ssoContext && (
          <div
            data-testid="admin-login-sso-banner"
            className="mb-4 flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs bg-accent-soft text-fg border border-subtle"
          >
            {ssoContext.clientType === "desktop" ? (
              <Laptop className="h-4 w-4 shrink-0 text-accent" />
            ) : (
              <Globe className="h-4 w-4 shrink-0 text-accent" />
            )}
            <div className="min-w-0 truncate">
              继续登录{" "}
              <strong>{ssoContext.clientType === "desktop" ? "桌面端" : "Web 工作台"}</strong>
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          {initialized === false && (
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="admin-org-name"
                  className="mb-1 block text-[11px] font-medium text-fg-secondary"
                >
                  默认组织名称
                </label>
                <Input
                  id="admin-org-name"
                  type="text"
                  aria-label="组织名称"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                />
              </div>
              <div>
                <label
                  htmlFor="admin-display-name"
                  className="mb-1 block text-[11px] font-medium text-fg-secondary"
                >
                  管理员显示名
                </label>
                <Input
                  id="admin-display-name"
                  type="text"
                  aria-label="管理员名称"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                />
              </div>
            </div>
          )}

          <div>
            <label
              htmlFor="admin-email"
              className="mb-1 block text-[11px] font-medium text-fg-secondary"
            >
              邮箱
            </label>
            <Input
              id="admin-email"
              type="email"
              aria-label="邮箱"
              placeholder="admin@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
            />
          </div>

          <div>
            <label
              htmlFor="admin-password"
              className="mb-1 block text-[11px] font-medium text-fg-secondary"
            >
              密码
            </label>
            <Input
              id="admin-password"
              type="password"
              aria-label="密码"
              placeholder={initialized === false ? "至少 8 位字符" : "输入账号密码"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
            />
          </div>

          {displayError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
            >
              <span>{displayError}</span>
              {statusError && !error && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={checking}
                  onClick={() => void probe(configuredControlCenterUrl)}
                  className="shrink-0 py-0.5 text-danger underline hover:bg-transparent hover:text-danger"
                >
                  {checking ? "重试中..." : "重试"}
                </Button>
              )}
            </div>
          )}

          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={submitting || checking}
            className="w-full gap-2 px-4 py-2.5 font-semibold"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-3.5 w-3.5" />}
            <span>
              {initialized === false
                ? ssoContext
                  ? "初始化并授权返回"
                  : "初始化并登录"
                : ssoContext
                  ? "登录并授权返回"
                  : "登录中控中心"}
            </span>
          </Button>
        </form>
        <div className="auth-card-footer" aria-hidden="true">
          <span>端到端加密</span>
          <span>CC // 01</span>
        </div>
          </Card>
        </div>
      </div>
    </div>
  );
};
