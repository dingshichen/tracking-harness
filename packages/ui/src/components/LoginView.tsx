import React, { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Loader2, RefreshCw, Sparkles, X } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";

/**
 * 统一浏览器单点登录引导界面（支持 Desktop 原生回环与 Web 弹窗/跳转模式，对标 Claude / ChatGPT / Antigravity）。
 * @author ding.shichen
 */
export const LoginView: React.FC<{ platformBridge: IPlatformBridge }> = ({ platformBridge }) => {
  const {
    authStatus,
    authError,
    controlCenterUrl,
    controlCenterPortalUrl,
    ssoFlowState,
    ssoAuthorizeUrl,
    setControlCenterUrl,
    checkControlCenterStatus,
    startBrowserSsoLogin,
    cancelBrowserSsoLogin
  } = useHarnessStore();

  const configuredControlCenterUrl = (
    platformBridge.defaultControlCenterUrl ||
    controlCenterUrl ||
    "http://127.0.0.1:17721"
  )
    .trim()
    .replace(/\/+$/, "");

  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [checkingServer, setCheckingServer] = useState(false);
  const [startingSso, setStartingSso] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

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
    if (
      authStatus === "unauthenticated" &&
      ssoFlowState === "idle" &&
      configuredControlCenterUrl
    ) {
      void probeServer(configuredControlCenterUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authStatus, configuredControlCenterUrl]);

  const isDesktop = platformBridge.isDesktop;

  const renderShell = (content: React.ReactNode) => (
    <div
      data-testid="control-center-login-view"
      className="flex h-screen w-screen flex-col overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      {isDesktop && (
        <header
          data-tauri-drag-region
          data-testid="login-window-header"
          className="flex h-11 shrink-0 items-center justify-between px-3 text-xs select-none"
        >
          <div
            className="pointer-events-none flex items-center gap-2 font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>Tracking Harness</span>
          </div>
          <DesktopWindowControls platformBridge={platformBridge} />
        </header>
      )}
      <div
        data-testid="login-drag-canvas"
        data-tauri-drag-region={isDesktop ? "" : undefined}
        className="slim-scroll flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-6"
      >
        {content}
      </div>
    </div>
  );

  if (ssoFlowState === "popup_callback_done") {
    return renderShell(
      <div
        className={`flex flex-col items-center justify-center gap-3 text-center text-xs ${
          isDesktop ? "pointer-events-none select-none" : ""
        }`.trim()}
      >
        <div
          className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-600/15 text-emerald-600"
        >
          <Check className="h-5 w-5" />
        </div>
        <div className="text-sm font-semibold">授权已完成</div>
        <div style={{ color: "var(--text-secondary)" }}>
          正在返回 Tracking Harness 工作台，您可安全关闭此弹窗。
        </div>
      </div>
    );
  }

  if (authStatus === "checking" || ssoFlowState === "exchanging") {
    return renderShell(
      <div
        className={`flex flex-col items-center justify-center gap-3 text-xs ${
          isDesktop ? "pointer-events-none select-none" : ""
        }`.trim()}
        style={{ color: "var(--text-secondary)" }}
      >
        <Loader2 className="h-5 w-5 animate-spin" style={{ color: "var(--accent)" }} />
        <span>
          {ssoFlowState === "exchanging"
            ? "Completing SSO sign-in and loading workspace..."
            : "Verifying Control Center session..."}
        </span>
      </div>
    );
  }

  const handleStartSso = async () => {
    setLocalError(null);
    setStartingSso(true);
    try {
      setControlCenterUrl(configuredControlCenterUrl);
      await startBrowserSsoLogin();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingSso(false);
    }
  };

  const handleReopenBrowser = async () => {
    if (!ssoAuthorizeUrl) return;
    if (platformBridge.openExternalUrl) {
      await platformBridge.openExternalUrl(ssoAuthorizeUrl);
    } else if (typeof window !== "undefined") {
      window.open(ssoAuthorizeUrl, "tracking-harness-sso", "popup=yes,width=520,height=740");
    }
  };

  const handleCopyLink = async () => {
    if (!ssoAuthorizeUrl || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(ssoAuthorizeUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // 忽略剪贴板权限异常
    }
  };

  const displayError = localError || authError || statusError;
  const portalHint = controlCenterPortalUrl || "Control Center Portal";

  return renderShell(
    <div
      data-no-drag={isDesktop ? "" : undefined}
      data-tauri-drag-region={isDesktop ? "false" : undefined}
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
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <h1 className="font-editorial text-lg font-semibold">Sign in to Tracking Harness</h1>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {initialized === false
                ? "首次部署将在浏览器中控门户完成组织与管理员初始化。"
                : "通过浏览器中控门户统一单点登录，一次登录畅享全端工作区。"}
            </p>
          </div>
        </div>

        {ssoFlowState === "waiting_browser" ? (
          <div
            data-testid="sso-waiting-browser-panel"
            className="space-y-4 rounded-xl p-4"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <div className="flex items-start gap-3">
              <Loader2
                className="mt-0.5 h-4 w-4 shrink-0 animate-spin"
                style={{ color: "var(--accent)" }}
              />
              <div className="space-y-1 text-xs">
                <div className="font-semibold">等待浏览器完成登录授权</div>
                <p className="leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  已为您打开中控门户网页（<span className="font-code">{portalHint}</span>
                  ）。请在浏览器中登录并点击确认授权，完成后将自动返回本应用。
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {ssoAuthorizeUrl && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleReopenBrowser()}
                    className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重新打开浏览器</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyLink()}
                    className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    {copiedLink ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>{copiedLink ? "已复制链接" : "复制登录链接"}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void cancelBrowserSsoLogin()}
                className="ml-auto flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium text-red-500 hover:bg-red-500/10"
              >
                <X className="h-3.5 w-3.5" />
                <span>取消</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div
              className="rounded-xl p-3.5 text-xs leading-relaxed"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-secondary)"
              }}
            >
              点击下方按钮后，将在浏览器打开中控门户完成身份认证；若浏览器已登录，只需一键确认即可自动回跳。
              <div className="font-code mt-1.5 truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                Portal: {portalHint}
              </div>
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
              type="button"
              data-testid="sso-browser-login-btn"
              disabled={startingSso || checkingServer}
              onClick={() => void handleStartSso()}
              className="flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition disabled:opacity-50"
              style={{ backgroundColor: "var(--accent)" }}
            >
              {startingSso || checkingServer ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ExternalLink className="h-3.5 w-3.5" />
              )}
              <span>
                {startingSso
                  ? "正在启动浏览器登录..."
                  : initialized === false
                    ? "前往浏览器初始化并登录"
                    : "前往浏览器登录 (Continue in Browser)"}
              </span>
            </button>
          </div>
        )}

        {platformBridge.isDesktop && (
          <div
            className="mt-4 pt-3 text-[11px]"
            style={{ borderTop: "1px solid var(--border-subtle)", color: "var(--text-muted)" }}
          >
            Desktop mode runs locally via Local Daemon. Sign in with Control Center to sync your organization models; you can also configure direct custom providers in Settings.
          </div>
        )}
      </div>
  );
};
