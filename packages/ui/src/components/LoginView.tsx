import React, { useEffect, useState } from "react";
import { Check, Copy, Cpu, ExternalLink, Loader2, Radio, RefreshCw, Sparkles, X } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { AuthDynamicBackground, AuthThemeSwitcher, Button } from "../primitives/index.js";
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
    ssoFlowState,
    ssoAuthorizeUrl,
    themePreference,
    setThemePreference,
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
  const [showManualUrl, setShowManualUrl] = useState(false);
  const [browserOpenError, setBrowserOpenError] = useState<string | null>(null);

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
      className="relative flex h-screen w-screen flex-col overflow-hidden bg-canvas text-fg"
    >
      <AuthDynamicBackground />
      {isDesktop ? (
        <header
          data-tauri-drag-region
          data-testid="login-window-header"
          className="relative z-10 flex h-11 shrink-0 items-center justify-between px-3 text-xs select-none"
        >
          <div
            className="pointer-events-none flex items-center gap-2 font-medium text-fg-secondary"
          >
            <Sparkles className="h-3.5 w-3.5 text-accent" />
            <span>Tracking Harness</span>
          </div>
          <div className="flex items-center gap-2">
            <AuthThemeSwitcher
              value={themePreference}
              onChange={setThemePreference}
              compact
            />
            <DesktopWindowControls platformBridge={platformBridge} />
          </div>
        </header>
      ) : (
        <div className="absolute right-4 top-4 z-20">
          <AuthThemeSwitcher
            value={themePreference}
            onChange={setThemePreference}
          />
        </div>
      )}
      <div
        data-testid="login-drag-canvas"
        data-tauri-drag-region={isDesktop ? "" : undefined}
        className="slim-scroll relative z-10 flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-6"
      >
        <div className="auth-login-stage">
          <div className="auth-stage-kicker" aria-hidden="true">
            <span className="auth-stage-kicker-mark">◢</span>
            <span>中控链路 · 节点 01</span>
            <span>实时接入</span>
          </div>
          {content}
        </div>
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
          className="flex h-10 w-10 items-center justify-center rounded-full bg-success/15 text-success"
        >
          <Check className="h-5 w-5" />
        </div>
        <div className="text-sm font-semibold">授权已完成</div>
        <div className="text-fg-secondary">
          正在返回应用，可关闭此窗口。
        </div>
      </div>
    );
  }

  if (authStatus === "checking" || ssoFlowState === "exchanging") {
    return renderShell(
      <div
        className={`${`flex flex-col items-center justify-center gap-3 text-xs ${
          isDesktop ? "pointer-events-none select-none" : ""
        }`.trim()} text-fg-secondary`}
      >
        <Loader2 className="h-5 w-5 animate-spin text-accent" />
        <span>
          {ssoFlowState === "exchanging"
            ? "正在完成登录..."
            : "正在校验中控中心登录状态..."}
        </span>
      </div>
    );
  }

  const handleStartSso = async () => {
    setLocalError(null);
    setBrowserOpenError(null);
    setShowManualUrl(false);
    setStartingSso(true);
    try {
      setControlCenterUrl(configuredControlCenterUrl);
      await startBrowserSsoLogin();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
      setShowManualUrl(true);
    } finally {
      setStartingSso(false);
    }
  };

  const handleReopenBrowser = async () => {
    if (!ssoAuthorizeUrl) return;
    setBrowserOpenError(null);
    try {
      if (platformBridge.openExternalUrl) {
        await platformBridge.openExternalUrl(ssoAuthorizeUrl);
        if (authError) {
          useHarnessStore.setState({ authError: null });
        }
      } else if (typeof window !== "undefined") {
        const popup = window.open(ssoAuthorizeUrl, "tracking-harness-sso", "popup=yes,width=520,height=740");
        if (!popup) {
          setBrowserOpenError("无法打开浏览器窗口，请复制链接手动打开。");
          setShowManualUrl(true);
        } else if (authError) {
          useHarnessStore.setState({ authError: null });
        }
      }
    } catch {
      setBrowserOpenError("无法打开浏览器窗口，请复制链接手动打开。");
      setShowManualUrl(true);
    }
  };

  const handleCopyLink = async () => {
    if (!ssoAuthorizeUrl) return;
    setShowManualUrl(true);
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setBrowserOpenError("当前环境不支持自动复制，请手动复制下方链接。");
      return;
    }
    try {
      await navigator.clipboard.writeText(ssoAuthorizeUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setBrowserOpenError("复制失败，请手动复制下方链接。");
    }
  };

  const displayError = localError || authError || statusError;
  const waitingBrowserError = browserOpenError || authError;
  const shouldShowManualUrl = showManualUrl || Boolean(waitingBrowserError);

  return renderShell(
    <div className="auth-command-shell" data-no-drag={isDesktop ? "" : undefined}>
      <div
        data-no-drag={isDesktop ? "" : undefined}
        data-tauri-drag-region={isDesktop ? "false" : undefined}
        className="auth-glass-card auth-command-card w-full rounded-2xl border p-6"
      >
        <div className="auth-card-rail" aria-hidden="true">
          <span>TRACKING / HARNESS</span>
          <span className="auth-card-rail-live">
            <span className="auth-status-led" />
            在线
          </span>
        </div>

        <div className="mb-5 flex items-center gap-3">
          <div
            className="relative flex h-11 w-11 items-center justify-center rounded-xl bg-accent-soft text-accent shadow-popover"
          >
            <Cpu className="h-5 w-5" />
            <span className="pointer-events-none absolute inset-[-0.3rem] rounded-[0.9rem] border border-accent/30" />
          </div>
          <div className="min-w-0">
            <h1 className="font-editorial text-lg font-semibold">Tracking Harness</h1>
            <div className="mt-0.5 text-[11px] text-fg-secondary">智能工作台 · 中控入口</div>
          </div>
        </div>

        <div className="auth-card-status" aria-hidden="true">
          <span><Radio className="h-3 w-3" />安全链路</span>
          <span><span className="auth-status-led" />系统在线</span>
        </div>
        <div className="auth-card-divider" aria-hidden="true" />

        {ssoFlowState === "waiting_browser" ? (
          <div
            data-testid="sso-waiting-browser-panel"
            className="space-y-4 rounded-xl p-4 bg-sidebar border border-subtle"
          >
            <div className="flex items-center gap-2.5 text-xs">
              <Loader2
                className="h-4 w-4 shrink-0 animate-spin text-accent"
              />
              <span className="font-semibold">在浏览器中完成登录</span>
            </div>

            {waitingBrowserError && (
              <div
                role="alert"
                data-testid="sso-browser-open-error"
                className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-xs text-danger"
              >
                {waitingBrowserError}
              </div>
            )}

            {shouldShowManualUrl && ssoAuthorizeUrl && (
              <div
                data-testid="sso-manual-url-box"
                className="font-code break-all rounded-lg bg-elevated px-2.5 py-2 text-[11px] text-fg-secondary border border-subtle select-all"
              >
                {ssoAuthorizeUrl}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {ssoAuthorizeUrl && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleReopenBrowser()}
                    className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-hover bg-elevated border border-subtle"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重新打开</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyLink()}
                    className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-hover bg-elevated border border-subtle"
                  >
                    {copiedLink ? (
                      <Check className="h-3.5 w-3.5 text-success" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>{copiedLink ? "已复制" : "复制链接"}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setBrowserOpenError(null);
                  setShowManualUrl(false);
                  void cancelBrowserSsoLogin();
                }}
                className="ml-auto flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/10"
              >
                <X className="h-3.5 w-3.5" />
                <span>取消</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {displayError && (
              <div
                role="alert"
                data-testid="login-error-alert"
                className="flex items-center justify-between gap-2 rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                <span>{displayError}</span>
                {statusError && !localError && !authError && (
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={checkingServer}
                    onClick={() => void probeServer(configuredControlCenterUrl)}
                    className="shrink-0 py-0.5 text-danger underline hover:bg-transparent hover:text-danger"
                  >
                    {checkingServer ? "重试中..." : "重试"}
                  </Button>
                )}
              </div>
            )}

            <Button
              variant="primary"
              size="md"
              data-testid="sso-browser-login-btn"
              disabled={startingSso || checkingServer}
              onClick={() => void handleStartSso()}
              className="auth-entry-button w-full gap-2 px-4 py-2.5 font-semibold"
            >
              {startingSso || checkingServer ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ExternalLink className="h-3.5 w-3.5" />
              )}
              <span>
                {startingSso
                  ? "正在启动..."
                  : initialized === false
                    ? "前往浏览器初始化并登录"
                    : "前往浏览器登录"}
              </span>
            </Button>
          </div>
        )}
        <div className="auth-card-footer" aria-hidden="true">
          <span>端到端加密</span>
          <span>TH // 01</span>
        </div>
      </div>
    </div>
  );
};
