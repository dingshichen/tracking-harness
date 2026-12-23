import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Home,
  Loader2,
  Monitor,
  MonitorPlay,
  RotateCw,
  X
} from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { Badge, Button } from "../primitives/index.js";
import {
  hasVncTicketParam,
  isControlCenterVncUrl,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  formatTakeoverReasonLabel,
  formatTakeoverTargetLabel,
  getTakeoverNextStepHint
} from "../utils/labels.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

const LOCAL_PREVIEW_PRESETS = [
  {
    url: "http://127.0.0.1:3000",
    label: "本地开发服务",
    description: "3000 端口应用服务"
  },
  {
    url: "http://127.0.0.1:5173",
    label: "Vite 预览",
    description: "5173 端口前端开发服务"
  },
  {
    url: "http://127.0.0.1:17723",
    label: "工作台 Web 端",
    description: "Tracking Harness Web 控制台"
  }
] as const;

/**
 * 校验并规范化内置浏览器地址栏 URL，仅放行 http/https 与 about:blank，
 * 避免 javascript:/data: 等伪协议在预览容器内执行。
 *
 * @author ding.shichen
 */
function normalizeSafeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "about:blank") return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 将截屏 Base64 字符串或 Data URL 规范化为可直接用于 <img> src 的图片地址。
 * @author ding.shichen
 */
function resolveTakeoverScreenshotSrc(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^data:image\//i.test(trimmed)) return trimmed;
  return `data:image/png;base64,${trimmed}`;
}

export const BuiltInBrowserPane: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const {
    authStatus,
    executionMode,
    activeWorkspaceId,
    activeSessionId,
    pendingInterrupt,
    activeSessionStatus,
    togglePanel,
    environment,
    theme,
    browserPaneMode,
    setBrowserPaneMode,
    takeoverSurface,
    setTakeoverSurface,
    takeoverVncBaseUrl,
    takeoverVncConnecting,
    takeoverVncDisconnected,
    takeoverVncError,
    refreshTakeoverVncTicket,
    invalidateTakeoverVncTicket,
    markTakeoverVncConnected,
    desktopVncUrl,
    desktopVncConnecting,
    desktopVncError,
    connectSandboxDesktopVnc,
    disconnectSandboxDesktopVnc,
    submitTakeover,
    interruptSubmitting,
    interruptError,
    showToast
  } = useHarnessStore();

  const [urlInput, setUrlInput] = useState("");
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  const [navHistory, setNavHistory] = useState<string[]>([]);
  const [navIndex, setNavIndex] = useState(-1);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [submittingAction, setSubmittingAction] = useState<"resumed" | "aborted" | null>(null);
  const [localSubmitError, setLocalSubmitError] = useState<string | null>(null);
  const [copiedTakeoverUrl, setCopiedTakeoverUrl] = useState(false);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const addressInputId = useId();
  const urlErrorId = useId();
  const { isExpanded } = useExpandedPane("browser");

  const takeoverInterrupt = pendingInterrupt?.kind === "takeover" ? pendingInterrupt : null;
  const isTakeoverActive =
    Boolean(takeoverInterrupt) || activeSessionStatus === "awaiting_takeover";
  const takeoverReason = takeoverInterrupt?.reason ?? "manual";
  const takeoverUrl = takeoverInterrupt?.url ?? "";
  const takeoverMessage =
    takeoverInterrupt?.message ?? "需要人工协助处理";
  const screenshotSrc = resolveTakeoverScreenshotSrc(takeoverInterrupt?.screenshotBase64);
  const supportsSandboxDesktop = Boolean(
    environment?.vncAvailable || environment?.mode === "sandbox"
  );

  const rawEffectiveVncUrl = isTakeoverActive
    ? takeoverSurface === "desktop"
      ? (desktopVncUrl || takeoverInterrupt?.vncUrl)
      : (takeoverInterrupt?.vncUrl || desktopVncUrl)
    : browserPaneMode === "desktop"
      ? desktopVncUrl
      : undefined;

  const isManagedVncPath = isControlCenterVncUrl(rawEffectiveVncUrl);
  const isUnauthedManagedVnc = Boolean(
    rawEffectiveVncUrl && isManagedVncPath && !hasVncTicketParam(rawEffectiveVncUrl)
  );
  const cloudTargetId = activeSessionId || activeWorkspaceId;
  const isBlockedRawCloudVnc = Boolean(
    rawEffectiveVncUrl &&
      executionMode === "cloud" &&
      cloudTargetId &&
      !isManagedVncPath
  );
  const waitingForVncTicket = Boolean(
    takeoverVncConnecting ||
      ((isUnauthedManagedVnc || isBlockedRawCloudVnc) &&
        authStatus === "authenticated" &&
        cloudTargetId &&
        !takeoverVncDisconnected)
  );
  const effectiveVncUrl =
    isUnauthedManagedVnc || isBlockedRawCloudVnc ? undefined : rawEffectiveVncUrl;
  const canRenderVnc = Boolean(
    effectiveVncUrl && platformBridge.renderTakeoverViewport && !waitingForVncTicket
  );
  const isManagedCloudVnc = Boolean(
    effectiveVncUrl && isControlCenterVncUrl(effectiveVncUrl) && hasVncTicketParam(effectiveVncUrl)
  );
  const canReconnectTakeoverVnc = Boolean(
    (takeoverVncBaseUrl || (environment?.vncAvailable && executionMode === "cloud")) &&
      platformBridge.renderTakeoverViewport
  );
  const safeExternalTakeoverUrl = takeoverUrl ? normalizeSafeBrowserUrl(takeoverUrl) : null;

  const vncAutoReconnectCountRef = useRef(0);

  useEffect(() => {
    setSubmittingAction(null);
    setLocalSubmitError(null);
    vncAutoReconnectCountRef.current = 0;
  }, [takeoverInterrupt?.interruptId, isTakeoverActive]);

  useEffect(() => {
    if (!takeoverVncDisconnected) {
      return;
    }
    if (
      !isTakeoverActive ||
      !canReconnectTakeoverVnc ||
      takeoverVncConnecting ||
      desktopVncConnecting ||
      vncAutoReconnectCountRef.current >= 3
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      vncAutoReconnectCountRef.current += 1;
      if (takeoverSurface === "desktop") {
        void connectSandboxDesktopVnc();
      } else {
        void refreshTakeoverVncTicket();
      }
    }, 1500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    isTakeoverActive,
    takeoverVncDisconnected,
    canReconnectTakeoverVnc,
    takeoverVncConnecting,
    desktopVncConnecting,
    takeoverSurface,
    connectSandboxDesktopVnc,
    refreshTakeoverVncTicket
  ]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isTakeoverActive && browserPaneMode === "preview" && !activeUrl) {
      addressInputRef.current?.focus();
    }
    // 仅在首次以预览空态打开面板时聚焦地址栏，避免后续状态切换抢占用户输入焦点
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 统一处理合法 URL 导航，避免空态引导与地址栏提交重复状态更新逻辑。
   *
   * @author ding.shichen
   */
  const navigateToSafeUrl = (rawUrl: string) => {
    const safeUrl = normalizeSafeBrowserUrl(rawUrl);
    if (!safeUrl) {
      setUrlError("请输入有效的 http:// 或 https:// 地址。");
      return;
    }
    setUrlError(null);
    setUrlInput(safeUrl);
    setActiveUrl(safeUrl);
    setNavHistory((prev) => {
      const base = navIndex >= 0 ? prev.slice(0, navIndex + 1) : [];
      if (base[base.length - 1] === safeUrl) {
        return base;
      }
      const next = [...base, safeUrl];
      setNavIndex(next.length - 1);
      return next;
    });
    setReloadNonce((n) => n + 1);
    setIsLoading(true);
  };

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex >= 0 && navIndex < navHistory.length - 1;

  const handleGoBack = () => {
    if (!canGoBack) return;
    const targetIdx = navIndex - 1;
    const targetUrl = navHistory[targetIdx];
    if (!targetUrl) return;
    setUrlError(null);
    setNavIndex(targetIdx);
    setUrlInput(targetUrl);
    setActiveUrl(targetUrl);
    setReloadNonce((n) => n + 1);
    setIsLoading(true);
  };

  const handleGoForward = () => {
    if (!canGoForward) return;
    const targetIdx = navIndex + 1;
    const targetUrl = navHistory[targetIdx];
    if (!targetUrl) return;
    setUrlError(null);
    setNavIndex(targetIdx);
    setUrlInput(targetUrl);
    setActiveUrl(targetUrl);
    setReloadNonce((n) => n + 1);
    setIsLoading(true);
  };

  const handleReload = () => {
    if (!activeUrl) return;
    setUrlError(null);
    setUrlInput(activeUrl);
    setReloadNonce((n) => n + 1);
    setIsLoading(true);
  };

  const handleClear = () => {
    setUrlError(null);
    setUrlInput("");
    setActiveUrl(null);
    setNavHistory([]);
    setNavIndex(-1);
    setIsLoading(false);
    addressInputRef.current?.focus();
  };

  const visiblePreviewPresets = useMemo(() => {
    const isCloud = executionMode === "cloud" || environment?.mode === "sandbox";
    const currentOrigin =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin.replace(/\/+$/, "")
        : "";
    return LOCAL_PREVIEW_PRESETS.filter((preset) => {
      const normalizedPreset = preset.url.replace(/\/+$/, "");
      if (normalizedPreset === "http://127.0.0.1:17723" && (isCloud || currentOrigin === normalizedPreset)) {
        return false;
      }
      if (currentOrigin && normalizedPreset === currentOrigin) {
        return false;
      }
      return true;
    });
  }, [executionMode, environment?.mode]);

  const hasUrlInput = urlInput.trim().length > 0;

  const handleCopyTakeoverUrl = async () => {
    if (!takeoverUrl) return;
    const ok = await copyTextToClipboard(takeoverUrl);
    if (!ok) {
      showToast("复制失败，请手动选中地址复制");
      return;
    }
    setCopiedTakeoverUrl(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedTakeoverUrl(false);
      copyTimerRef.current = null;
    }, 1500);
    showToast("已复制接管页面地址");
  };

  const handleTakeoverSubmit = async (resolution: "resumed" | "aborted") => {
    if (interruptSubmitting || submittingAction !== null || !takeoverInterrupt) return;
    setSubmittingAction(resolution);
    setLocalSubmitError(null);
    try {
      await submitTakeover(resolution);
    } catch (err) {
      setLocalSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingAction(null);
    }
  };

  const headerTitle = isTakeoverActive
    ? canRenderVnc
      ? "远程接管 (noVNC)"
      : "人工接管"
    : browserPaneMode === "desktop"
      ? "远程桌面"
      : "内置浏览器";

  const isActionBusy = interruptSubmitting || submittingAction !== null;
  const displaySubmitError = localSubmitError ?? interruptError;

  return (
    <section
      aria-label="内置浏览器"
      data-testid="browser-takeover-pane"
      data-takeover-active={isTakeoverActive ? "true" : "false"}
      data-pane-expanded={isExpanded ? "true" : "false"}
      className={
        isExpanded
          ? "flex h-full w-full min-w-0 flex-1 flex-col bg-elevated"
          : "flex h-full w-[420px] min-w-0 max-w-full flex-col bg-elevated border-l border-subtle"
      }
    >
      <header
        data-tauri-drag-region={isExpanded ? true : undefined}
        className={`flex shrink-0 items-center justify-between gap-2 px-3 text-xs border-b border-subtle ${
          isExpanded ? "h-11" : "h-10"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <ExpandedPaneLeftSidebarButton pane="browser" />
          {isTakeoverActive ? (
            takeoverSurface === "desktop" ? (
              <Monitor className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            ) : (
              <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            )
          ) : browserPaneMode === "desktop" ? (
            <Monitor className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          ) : (
            <Globe className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />
          )}
          <span className="truncate font-semibold text-fg">{headerTitle}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!isTakeoverActive && supportsSandboxDesktop && (
            <div
              role="tablist"
              aria-label="浏览视图切换"
              className="flex items-center rounded-lg bg-sidebar p-0.5 border border-subtle"
            >
              <button
                type="button"
                role="tab"
                data-testid="browser-mode-preview-tab"
                aria-selected={browserPaneMode === "preview"}
                onClick={() => setBrowserPaneMode("preview")}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                  browserPaneMode === "preview"
                    ? "bg-elevated text-fg"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                网页预览
              </button>
              <button
                type="button"
                role="tab"
                data-testid="browser-mode-desktop-tab"
                aria-selected={browserPaneMode === "desktop"}
                onClick={() => setBrowserPaneMode("desktop")}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                  browserPaneMode === "desktop"
                    ? "bg-elevated text-fg"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                远程桌面
              </button>
            </div>
          )}

          <PaneExpandToggleButton pane="browser" />

          {isTakeoverActive ? (
            <button
              type="button"
              data-testid="takeover-close-pane-btn"
              title="收起接管画面"
              aria-label="收起接管画面"
              onClick={() => togglePanel("browser")}
              className="rounded p-1 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              title="关闭内置浏览器"
              aria-label="关闭内置浏览器"
              onClick={() => togglePanel("browser")}
              className="rounded p-1 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}

          <ExpandedPaneWindowControls pane="browser" />
        </div>
      </header>

      {isTakeoverActive && (
        <div
          role="region"
          aria-label="人工接管"
          data-testid="takeover-context-panel"
          className="flex shrink-0 flex-col gap-2 border-b border-subtle bg-sidebar px-3 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Badge tone="accent" size="xs" pill data-testid="takeover-reason-badge">
                {formatTakeoverReasonLabel(takeoverReason)}
              </Badge>
              <Badge tone="neutral" size="xs">
                {formatTakeoverTargetLabel(takeoverSurface)}
              </Badge>
            </div>

            <div
              role="tablist"
              aria-label="接管画面切换"
              className="flex items-center rounded-lg bg-elevated p-0.5 border border-subtle"
            >
              <button
                type="button"
                role="tab"
                data-testid="takeover-surface-browser"
                aria-selected={takeoverSurface === "browser"}
                onClick={() => setTakeoverSurface("browser")}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                  takeoverSurface === "browser"
                    ? "bg-accent-soft text-accent"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                浏览器画面
              </button>
              <button
                type="button"
                role="tab"
                data-testid="takeover-surface-desktop"
                aria-selected={takeoverSurface === "desktop"}
                onClick={() => setTakeoverSurface("desktop")}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                  takeoverSurface === "desktop"
                    ? "bg-accent-soft text-accent"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                远程桌面
              </button>
            </div>
          </div>

          <p data-testid="takeover-message" className="text-xs leading-relaxed text-fg">
            {takeoverMessage}
          </p>

          {takeoverUrl && (
            <div className="flex items-center gap-1.5 rounded-lg bg-elevated px-2 py-1 border border-subtle">
              <span
                data-testid="takeover-target-url"
                title={takeoverUrl}
                className="font-code min-w-0 flex-1 truncate text-[11px] text-fg-secondary"
              >
                {takeoverUrl}
              </span>
              <button
                type="button"
                aria-label="复制接管页面地址"
                title="复制接管页面地址"
                onClick={() => void handleCopyTakeoverUrl()}
                className="shrink-0 rounded p-1 text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                {copiedTakeoverUrl ? (
                  <Check className="h-3 w-3 text-accent" aria-hidden="true" />
                ) : (
                  <Copy className="h-3 w-3" aria-hidden="true" />
                )}
              </button>
              {safeExternalTakeoverUrl && platformBridge.openExternalUrl && (
                <button
                  type="button"
                  aria-label="在外部浏览器打开"
                  title="在外部浏览器打开"
                  onClick={() => void platformBridge.openExternalUrl?.(safeExternalTakeoverUrl)}
                  className="shrink-0 rounded p-1 text-fg-secondary transition hover:bg-hover hover:text-fg"
                >
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {!isTakeoverActive && browserPaneMode === "preview" && (
        <form
          aria-label="浏览器导航栏"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            navigateToSafeUrl(urlInput);
          }}
          className="flex flex-col gap-1 px-2.5 py-1.5 border-b border-subtle"
        >
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="browser-back-btn"
              disabled={!canGoBack}
              title="后退"
              aria-label="后退"
              onClick={handleGoBack}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="browser-forward-btn"
              disabled={!canGoForward}
              title="前进"
              aria-label="前进"
              onClick={handleGoForward}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <label htmlFor={addressInputId} className="sr-only">
              浏览器地址
            </label>
            <input
              ref={addressInputRef}
              id={addressInputId}
              type="url"
              aria-label="浏览器地址"
              aria-invalid={Boolean(urlError)}
              aria-describedby={urlError ? urlErrorId : undefined}
              placeholder="输入 http://127.0.0.1:3000 或 https://..."
              value={urlInput}
              onChange={(e) => {
                setUrlInput(e.target.value);
                if (urlError) setUrlError(null);
              }}
              className="font-code min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent bg-sidebar text-fg border border-subtle"
            />
            <button
              type="submit"
              disabled={!hasUrlInput}
              title="访问地址"
              className="shrink-0 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px] font-medium text-fg-secondary transition enabled:hover:bg-hover enabled:hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              前往
            </button>
            <button
              type="button"
              disabled={!activeUrl}
              title="刷新页面"
              aria-label="刷新页面"
              onClick={handleReload}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <RotateCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              disabled={!activeUrl && urlInput.length === 0 && !urlError}
              title="返回起始页"
              aria-label="返回起始页"
              onClick={handleClear}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <Home className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="browser-open-external-btn"
              disabled={!activeUrl || activeUrl === "about:blank" || !platformBridge.openExternalUrl}
              title="外部打开"
              aria-label="在外部浏览器打开"
              onClick={() => {
                if (activeUrl && activeUrl !== "about:blank") {
                  void platformBridge.openExternalUrl?.(activeUrl);
                }
              }}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent text-fg-secondary"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          {urlError && (
            <div id={urlErrorId} role="alert" className="text-[11px] text-danger">
              {urlError}
            </div>
          )}
        </form>
      )}

      <div
        data-testid="browser-viewport-container"
        data-takeover-surface={isTakeoverActive ? takeoverSurface : undefined}
        aria-busy={!isTakeoverActive ? isLoading : waitingForVncTicket || desktopVncConnecting}
        className="relative flex-1 overflow-hidden bg-canvas"
        style={{ colorScheme: theme }}
      >
        {!isTakeoverActive && isLoading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 animate-pulse bg-accent"
          />
        )}

        {isTakeoverActive ? (
          waitingForVncTicket ? (
            <div
              data-testid="takeover-vnc-loading"
              className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-xs text-fg-secondary"
            >
              <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
              <span>正在建立安全 noVNC 连接...</span>
            </div>
          ) : canRenderVnc ? (
            platformBridge.renderTakeoverViewport!(
              isManagedCloudVnc
                ? {
                    vncUrl: effectiveVncUrl!,
                    onConnected: () => {
                      vncAutoReconnectCountRef.current = 0;
                      markTakeoverVncConnected();
                    },
                    onDisconnected: () => invalidateTakeoverVncTicket(),
                    onRequestReconnect: () => {
                      vncAutoReconnectCountRef.current = 0;
                      if (takeoverSurface === "desktop") {
                        void connectSandboxDesktopVnc();
                      } else {
                        void refreshTakeoverVncTicket();
                      }
                    },
                    reconnecting: takeoverVncConnecting || desktopVncConnecting
                  }
                : { vncUrl: effectiveVncUrl! }
            )
          ) : takeoverVncDisconnected && canReconnectTakeoverVnc ? (
            <div
              data-testid="takeover-vnc-disconnected"
              className="slim-scroll flex h-full flex-col items-center justify-center gap-3 overflow-y-auto p-5"
            >
              <div className="w-full max-w-[340px] rounded-xl border border-strong bg-elevated p-3.5 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-fg">
                  <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  <span>noVNC · 已断开</span>
                </div>
                {takeoverVncError && (
                  <p className="mt-1.5 text-[11.5px] leading-relaxed text-fg-secondary">
                    {takeoverVncError}
                  </p>
                )}
                <div className="mt-2.5 flex items-center gap-2">
                  <Button
                    variant="primary"
                    size="xs"
                    data-testid="takeover-reconnect-vnc-btn"
                    disabled={takeoverVncConnecting || desktopVncConnecting}
                    loading={takeoverVncConnecting || desktopVncConnecting}
                    onClick={() => {
                      vncAutoReconnectCountRef.current = 0;
                      if (takeoverSurface === "desktop") {
                        void connectSandboxDesktopVnc();
                      } else {
                        void refreshTakeoverVncTicket();
                      }
                    }}
                  >
                    {(takeoverVncConnecting || desktopVncConnecting) && (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    )}
                    <span>重新申请票据并连接</span>
                  </Button>
                </div>
              </div>
              {screenshotSrc && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-fg-secondary">
                    触发接管时的页面截图
                  </div>
                  <img
                    data-testid="takeover-screenshot"
                    alt="触发接管时的页面截图"
                    src={screenshotSrc}
                    className="max-h-64 w-full rounded-xl border border-subtle bg-elevated object-contain"
                  />
                </div>
              )}
            </div>
          ) : (
            <div
              data-testid="takeover-fallback-view"
              className="slim-scroll flex h-full flex-col items-center justify-center gap-3 overflow-y-auto p-5"
            >
              <div
                data-testid="takeover-fallback-guidance"
                className="w-full max-w-[340px] rounded-xl border border-strong bg-elevated p-3.5 text-xs"
              >
                <div className="flex items-center gap-1.5 font-semibold text-fg">
                  {takeoverSurface === "desktop" ? (
                    <Monitor className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  ) : (
                    <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  )}
                  <span>
                    {takeoverSurface === "desktop"
                      ? "远程桌面"
                      : "未连接实时画面"}
                  </span>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-fg-secondary">
                  {getTakeoverNextStepHint(takeoverReason, takeoverSurface)}
                </p>
                {environment?.vncAvailable && platformBridge.renderTakeoverViewport && (
                  <div className="mt-2.5 flex items-center gap-2">
                    <Button
                      variant="soft"
                      size="xs"
                      data-testid="takeover-connect-desktop-btn"
                      loading={desktopVncConnecting}
                      onClick={() => void connectSandboxDesktopVnc()}
                    >
                      {desktopVncConnecting && (
                        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                      )}
                      <span>连接远程桌面</span>
                    </Button>
                  </div>
                )}
                {(desktopVncError || takeoverVncError) && (
                  <div
                    role="alert"
                    className="mt-2 rounded-lg bg-diff-del-bg px-2.5 py-1.5 text-[11px] text-diff-del-fg"
                  >
                    {desktopVncError || takeoverVncError}
                  </div>
                )}
              </div>

              {screenshotSrc && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-fg-secondary">
                    触发接管时的页面截图
                  </div>
                  <img
                    data-testid="takeover-screenshot"
                    alt="触发接管时的页面截图"
                    src={screenshotSrc}
                    className="max-h-64 w-full rounded-xl border border-subtle bg-elevated object-contain"
                  />
                </div>
              )}
            </div>
          )
        ) : browserPaneMode === "desktop" ? (
          desktopVncUrl &&
          platformBridge.renderTakeoverViewport &&
          !(isControlCenterVncUrl(desktopVncUrl) && !hasVncTicketParam(desktopVncUrl)) ? (
            <div data-testid="sandbox-desktop-panel" className="relative h-full w-full">
              {platformBridge.renderTakeoverViewport(
                isControlCenterVncUrl(desktopVncUrl)
                  ? {
                      vncUrl: desktopVncUrl,
                      onConnected: markTakeoverVncConnected,
                      onDisconnected: () => {
                        disconnectSandboxDesktopVnc();
                        useHarnessStore.setState({
                          desktopVncError: "远程桌面连接已断开，请重新申请票据并连接。"
                        });
                      },
                      onRequestReconnect: () => void connectSandboxDesktopVnc(),
                      reconnecting: desktopVncConnecting
                    }
                  : { vncUrl: desktopVncUrl }
              )}
              <div className="absolute right-2.5 top-2 z-10">
                <Button
                  variant="secondary"
                  size="xs"
                  data-testid="disconnect-sandbox-desktop-btn"
                  onClick={disconnectSandboxDesktopVnc}
                >
                  断开桌面连接
                </Button>
              </div>
            </div>
          ) : (
            <div
              data-testid="sandbox-desktop-panel"
              className="slim-scroll flex h-full flex-col items-center justify-center overflow-y-auto px-5 py-6 text-center"
            >
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-accent-soft text-accent">
                <Monitor className="h-5 w-5" aria-hidden="true" />
              </div>
              <h2 className="text-sm font-medium text-fg">远程桌面</h2>
              <div className="mt-4">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="connect-sandbox-desktop-btn"
                  disabled={!environment?.vncAvailable || !platformBridge.renderTakeoverViewport}
                  loading={desktopVncConnecting}
                  onClick={() => void connectSandboxDesktopVnc()}
                >
                  {desktopVncConnecting && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  )}
                  <span>连接远程桌面</span>
                </Button>
              </div>
              {(!environment?.vncAvailable || !platformBridge.renderTakeoverViewport) && (
                <p className="mt-2.5 max-w-[280px] text-[11px] text-fg-muted">
                  当前运行环境未开启远程桌面。
                </p>
              )}
              {desktopVncError && (
                <div
                  role="alert"
                  className="mt-3 max-w-[300px] rounded-lg bg-diff-del-bg px-3 py-1.5 text-[11px] text-diff-del-fg"
                >
                  {desktopVncError}
                </div>
              )}
            </div>
          )
        ) : !activeUrl ? (
          <div
            data-testid="browser-empty-state"
            className="slim-scroll flex h-full flex-col items-center justify-center overflow-y-auto px-5 py-6 text-center"
          >
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-accent-soft text-accent">
              <Globe className="h-5 w-5" />
            </div>
            <h2 className="text-sm font-medium text-fg">预览本地服务或网页</h2>

            <div className="mt-5 flex w-full max-w-[320px] flex-col gap-2">
              {visiblePreviewPresets.map((preset) => (
                <button
                  key={preset.url}
                  type="button"
                  data-browser-preset={preset.url}
                  title={`预览 ${preset.url}`}
                  onClick={() => navigateToSafeUrl(preset.url)}
                  className="group flex w-full items-center justify-between gap-2.5 rounded-xl px-3 py-2 text-left transition hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent bg-elevated border border-subtle"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-fg">{preset.label}</div>
                    <div className="font-code truncate text-[11px] text-fg-secondary">
                      {preset.url}
                    </div>
                  </div>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 opacity-50 transition-opacity group-hover:opacity-100 text-fg-secondary" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          <iframe
            key={`${activeUrl}::${reloadNonce}`}
            title="内置浏览器"
            src={activeUrl}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            onLoad={() => setIsLoading(false)}
            onError={() => setIsLoading(false)}
            className="h-full w-full border-0 bg-canvas"
            style={{ colorScheme: theme }}
          />
        )}
      </div>

      {isTakeoverActive && (
        <footer
          data-testid="takeover-action-footer"
          className="shrink-0 space-y-2 border-t border-subtle bg-sidebar px-3 py-2.5"
        >
          {displaySubmitError && (
            <div
              role="alert"
              data-testid="takeover-submit-error"
              className="break-words rounded-lg bg-diff-del-bg px-2.5 py-1.5 text-[11px] text-diff-del-fg"
            >
              {displaySubmitError}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid="takeover-cancel-btn"
              disabled={isActionBusy || !takeoverInterrupt}
              loading={submittingAction === "aborted"}
              onClick={() => void handleTakeoverSubmit("aborted")}
            >
              {submittingAction === "aborted" && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              )}
              <span>取消接管</span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="takeover-complete-btn"
              disabled={isActionBusy || !takeoverInterrupt}
              loading={submittingAction === "resumed"}
              onClick={() => void handleTakeoverSubmit("resumed")}
            >
              {submittingAction === "resumed" && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              )}
              <span>交还继续</span>
            </Button>
          </div>
        </footer>
      )}
    </section>
  );
};
