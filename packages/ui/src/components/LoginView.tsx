import React, { useEffect, useState } from "react";
import { Loader2, Lock, ShieldCheck, Sparkles } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 工作台强制中控登录与首次部署管理员初始化界面。
 * @author ding.shichen
 */
export const LoginView: React.FC<{ platformBridge: IPlatformBridge }> = ({ platformBridge }) => {
  const {
    authStatus,
    authError,
    controlCenterUrl,
    setControlCenterUrl,
    checkControlCenterStatus,
    loginToControlCenter,
    bootstrapControlCenterAdmin
  } = useHarnessStore();

  const configuredControlCenterUrl = (
    platformBridge.defaultControlCenterUrl ||
    controlCenterUrl ||
    "http://127.0.0.1:14400"
  )
    .trim()
    .replace(/\/+$/, "");

  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [checkingServer, setCheckingServer] = useState(false);

  const [orgName, setOrgName] = useState("Default Organization");
  const [displayName, setDisplayName] = useState("Admin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const probeServer = async (targetUrl: string) => {
    const clean = targetUrl.trim().replace(/\/+$/, "");
    if (!clean) return;
    setCheckingServer(true);
    setStatusError(null);
    setControlCenterUrl(clean);
    try {
      const status = await checkControlCenterStatus(clean);
      setInitialized(status.initialized);
    } catch (err) {
      setInitialized(null);
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingServer(false);
    }
  };

  useEffect(() => {
    if (authStatus === "unauthenticated" && configuredControlCenterUrl) {
      void probeServer(configuredControlCenterUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authStatus, configuredControlCenterUrl]);

  if (authStatus === "checking") {
    return (
      <div
        className="flex h-screen w-screen flex-col items-center justify-center gap-3 text-xs"
        style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-secondary)" }}
      >
        <Loader2 className="h-5 w-5 animate-spin" style={{ color: "var(--accent)" }} />
        <span>Verifying Control Center session...</span>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) {
      setLocalError("Email and password are required.");
      return;
    }

    setSubmitting(true);
    try {
      setControlCenterUrl(configuredControlCenterUrl);
      if (initialized === false) {
        if (!orgName.trim() || !displayName.trim()) {
          setLocalError("Organization name and display name are required.");
          setSubmitting(false);
          return;
        }
        await bootstrapControlCenterAdmin({
          orgName: orgName.trim(),
          displayName: displayName.trim(),
          email: cleanEmail,
          password
        });
      } else {
        await loginToControlCenter({
          email: cleanEmail,
          password,
          deviceLabel: platformBridge.isDesktop
            ? `Desktop (${platformBridge.platform})`
            : "Web Workbench"
        });
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const displayError = localError || authError || statusError;

  return (
    <div
      data-testid="control-center-login-view"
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
        <div className="mb-5 flex items-center gap-2.5">
          <div
            className="flex h-9 w-9 items-center justify-center rounded-xl"
            style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
          >
            {initialized === false ? (
              <ShieldCheck className="h-5 w-5" />
            ) : (
              <Sparkles className="h-5 w-5" />
            )}
          </div>
          <div>
            <h1 className="font-editorial text-lg font-semibold">
              {initialized === false
                ? "Initialize Tracking Harness"
                : "Sign in to Tracking Harness"}
            </h1>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {initialized === false
                ? "Create the first organization and platform administrator account."
                : "Authenticate via Control Center to access workspaces and models."}
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          {initialized === false && (
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="cc-org-input"
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Organization Name
                </label>
                <input
                  id="cc-org-input"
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
                  htmlFor="cc-name-input"
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Admin Display Name
                </label>
                <input
                  id="cc-name-input"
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
              htmlFor="cc-email-input"
              className="mb-1 block text-[11px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              Email
            </label>
            <input
              id="cc-email-input"
              type="email"
              autoComplete="email"
              aria-label="Email"
              placeholder="you@company.com"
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
              htmlFor="cc-password-input"
              className="mb-1 block text-[11px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              Password
            </label>
            <input
              id="cc-password-input"
              type="password"
              autoComplete={initialized === false ? "new-password" : "current-password"}
              aria-label="Password"
              placeholder={initialized === false ? "At least 8 characters" : "Enter your password"}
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
              data-testid="login-error-alert"
              className="flex items-center justify-between gap-2 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500"
            >
              <span>{displayError}</span>
              {statusError && !localError && !authError && (
                <button
                  type="button"
                  disabled={checkingServer}
                  onClick={() => void probeServer(configuredControlCenterUrl)}
                  className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] font-medium underline disabled:opacity-50"
                >
                  {checkingServer ? "Retrying..." : "Retry"}
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || checkingServer}
            className="flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition disabled:opacity-50"
            style={{ backgroundColor: "var(--accent)" }}
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Lock className="h-3.5 w-3.5" />
            )}
            <span>
              {submitting
                ? "Authenticating..."
                : initialized === false
                  ? "Initialize & Sign In"
                  : "Sign In"}
            </span>
          </button>
        </form>

        {platformBridge.isDesktop && (
          <div
            className="mt-4 pt-3 text-[11px]"
            style={{ borderTop: "1px solid var(--border-subtle)", color: "var(--text-muted)" }}
          >
            Desktop mode runs locally via Local Daemon. Sign in with Control Center to sync your organization models; you can also configure direct custom providers in Settings.
          </div>
        )}
      </div>
    </div>
  );
};
