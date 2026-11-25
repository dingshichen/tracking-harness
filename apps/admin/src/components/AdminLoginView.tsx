import React, { useEffect, useState } from "react";
import { Globe, Laptop, Loader2, Lock, ShieldCheck } from "lucide-react";
import type { AuthTokensResponse, SsoClientType } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";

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
}> = ({
  client,
  controlCenterUrl,
  onAuthenticated,
  initialError,
  ssoContext
}) => {
  const configuredControlCenterUrl = controlCenterUrl.trim().replace(/\/+$/, "");
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [orgName, setOrgName] = useState("Default Organization");
  const [displayName, setDisplayName] = useState("Admin");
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
              orgName: orgName.trim() || "Default Organization",
              displayName: displayName.trim() || "Admin",
              email: email.trim(),
              password
            })
          : await client.login({
              email: email.trim(),
              password,
              deviceLabel: "Control Center Portal"
            });
      onAuthenticated(tokens);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const displayError = error || statusError;

  return (
    <div
      data-testid="admin-login-view"
      className="flex min-h-screen w-screen items-center justify-center p-6"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      <div
        className="w-full max-w-md rounded-2xl p-6 shadow-xl"
        style={{
          backgroundColor: "var(--bg-elevated)",
          border: "1px solid var(--border-strong)"
        }}
      >
        <div className="mb-5 flex items-center gap-3">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl"
            style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
          >
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="font-editorial text-lg font-semibold">
              {initialized === false ? "初始化中控中心" : "Tracking Harness 中控中心"}
            </h1>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {initialized === false
                ? "首次部署：创建默认组织和平台管理员账号。"
                : "登录以管理个人用量、设备会话、工作区与组织控制台。"}
            </p>
          </div>
        </div>

        {ssoContext && (
          <div
            data-testid="admin-login-sso-banner"
            className="mb-4 flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs"
            style={{
              backgroundColor: "var(--accent-soft)",
              color: "var(--text-primary)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            {ssoContext.clientType === "desktop" ? (
              <Laptop className="mt-0.5 h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
            ) : (
              <Globe className="mt-0.5 h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
            )}
            <div className="min-w-0 leading-relaxed">
              <div>
                登录后将自动授权并返回{" "}
                <strong>{ssoContext.clientType === "desktop" ? "Tracking Harness 桌面客户端" : "Tracking Harness Web 工作台"}</strong>
              </div>
              {ssoContext.redirectOrigin && (
                <div className="font-code truncate text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  回调地址: {ssoContext.redirectOrigin}
                </div>
              )}
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          {initialized === false && (
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="admin-org-name"
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  默认组织名称
                </label>
                <input
                  id="admin-org-name"
                  type="text"
                  aria-label="Organization Name"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                  style={{
                    backgroundColor: "var(--bg-composer)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>
              <div>
                <label
                  htmlFor="admin-display-name"
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  管理员显示名
                </label>
                <input
                  id="admin-display-name"
                  type="text"
                  aria-label="Admin Display Name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                  style={{
                    backgroundColor: "var(--bg-composer)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>
            </div>
          )}

          <div>
            <label
              htmlFor="admin-email"
              className="mb-1 block text-[11px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              邮箱
            </label>
            <input
              id="admin-email"
              type="email"
              aria-label="Email"
              placeholder="admin@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-xl px-3 py-2 text-xs outline-none"
              style={{
                backgroundColor: "var(--bg-composer)",
                border: "1px solid var(--border-subtle)"
              }}
            />
          </div>

          <div>
            <label
              htmlFor="admin-password"
              className="mb-1 block text-[11px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              密码
            </label>
            <input
              id="admin-password"
              type="password"
              aria-label="Password"
              placeholder={initialized === false ? "至少 8 位字符" : "输入账号密码"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-xl px-3 py-2 text-xs outline-none"
              style={{
                backgroundColor: "var(--bg-composer)",
                border: "1px solid var(--border-subtle)"
              }}
            />
          </div>

          {displayError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500"
            >
              <span>{displayError}</span>
              {statusError && !error && (
                <button
                  type="button"
                  disabled={checking}
                  onClick={() => void probe(configuredControlCenterUrl)}
                  className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] font-medium underline disabled:opacity-50"
                >
                  {checking ? "重试中..." : "重试"}
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || checking}
            className="flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition disabled:opacity-50"
            style={{ backgroundColor: "var(--accent)" }}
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
          </button>
        </form>
      </div>
    </div>
  );
};
