import React, { useEffect, useState } from "react";
import { Loader2, Lock, Server, ShieldCheck } from "lucide-react";
import type { AuthTokensResponse } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";

/**
 * 中控管理后台登录与首次管理员初始化页面。
 * @author ding.shichen
 */
export const AdminLoginView: React.FC<{
  client: AdminControlCenterClient;
  controlCenterUrl: string;
  onChangeControlCenterUrl: (url: string) => void;
  onAuthenticated: (tokens: AuthTokensResponse) => void;
  initialError?: string | null;
}> = ({
  client,
  controlCenterUrl,
  onChangeControlCenterUrl,
  onAuthenticated,
  initialError
}) => {
  const [urlInput, setUrlInput] = useState(controlCenterUrl);
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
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
    setError(null);
    onChangeControlCenterUrl(clean);
    client.setBaseUrl(clean);
    try {
      const status = await client.getAuthStatus();
      setInitialized(status.initialized);
    } catch (err) {
      setInitialized(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void probe(urlInput);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!email.trim() || !password) {
      setError("请输入邮箱和密码。");
      return;
    }

    setSubmitting(true);
    try {
      const cleanUrl = urlInput.trim().replace(/\/+$/, "");
      onChangeControlCenterUrl(cleanUrl);
      client.setBaseUrl(cleanUrl);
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
              deviceLabel: "Control Center Admin Console"
            });
      onAuthenticated(tokens);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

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
              {initialized === false ? "初始化中控台" : "Tracking Harness 中控管理台"}
            </h1>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {initialized === false
                ? "首次部署：创建默认组织和平台管理员账号。"
                : "仅限组织管理员或只读审计员登录治理。"}
            </p>
          </div>
        </div>

        <div className="mb-4">
          <label
            htmlFor="admin-cc-url"
            className="mb-1 flex items-center gap-1.5 text-[11px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            <Server className="h-3 w-3" />
            <span>中控服务地址 (Control Center URL)</span>
          </label>
          <div className="flex gap-1.5">
            <input
              id="admin-cc-url"
              type="url"
              aria-label="Control Center URL"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              className="font-code flex-1 rounded-xl px-3 py-2 text-xs outline-none"
              style={{
                backgroundColor: "var(--bg-composer)",
                border: "1px solid var(--border-subtle)"
              }}
            />
            <button
              type="button"
              disabled={checking}
              onClick={() => void probe(urlInput)}
              className="rounded-xl px-3 py-2 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              {checking ? "检测中..." : "检测"}
            </button>
          </div>
        </div>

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
              placeholder={initialized === false ? "至少 8 位字符" : "输入管理员密码"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-xl px-3 py-2 text-xs outline-none"
              style={{
                backgroundColor: "var(--bg-composer)",
                border: "1px solid var(--border-subtle)"
              }}
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || checking}
            className="flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition disabled:opacity-50"
            style={{ backgroundColor: "var(--accent)" }}
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-3.5 w-3.5" />}
            <span>{initialized === false ? "初始化并登录" : "登录中控台"}</span>
          </button>
        </form>
      </div>
    </div>
  );
};
