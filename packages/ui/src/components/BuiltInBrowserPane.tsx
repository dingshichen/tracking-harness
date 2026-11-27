import React, { useEffect, useId, useRef, useState } from "react";
import {
  ArrowUpRight,
  Globe,
  Home,
  MonitorPlay,
  RotateCw,
  ShieldCheck,
  X
} from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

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

export const BuiltInBrowserPane: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const { pendingInterrupt, togglePanel, environment, theme } = useHarnessStore();
  const [urlInput, setUrlInput] = useState("");
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const addressInputId = useId();
  const urlErrorId = useId();

  const vncUrl =
    pendingInterrupt?.kind === "takeover" ? pendingInterrupt.vncUrl : undefined;

  useEffect(() => {
    if (!vncUrl && !activeUrl) {
      addressInputRef.current?.focus();
    }
    // 仅在首次以空态打开面板时聚焦地址栏，避免后续状态切换抢占用户输入焦点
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
    setIsLoading(false);
    addressInputRef.current?.focus();
  };

  return (
    <section
      aria-label="内置浏览器"
      className="flex h-full w-[420px] min-w-0 max-w-full flex-col"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderLeft: "1px solid var(--border-subtle)"
      }}
    >
      <header
        className="flex h-10 items-center justify-between gap-2 px-3 text-xs"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5">
          {vncUrl ? (
            <MonitorPlay className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
          ) : (
            <Globe className="h-3.5 w-3.5" style={{ color: "var(--text-secondary)" }} />
          )}
          <span className="font-semibold">
            {vncUrl ? "远程接管 (noVNC)" : "内置浏览器"}
          </span>
        </div>
        <button
          type="button"
          title="关闭内置浏览器"
          aria-label="关闭内置浏览器"
          onClick={() => togglePanel("browser")}
          className="rounded p-1 hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>

      {!vncUrl && (
        <form
          aria-label="浏览器导航栏"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            navigateToSafeUrl(urlInput);
          }}
          className="flex flex-col gap-1 px-2.5 py-1.5"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5">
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
              className="font-code min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)"
              }}
            />
            <button
              type="submit"
              title="访问地址"
              className="shrink-0 rounded-lg px-2.5 py-1 text-[11px] text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              style={{ backgroundColor: "var(--accent)" }}
            >
              前往
            </button>
            <button
              type="button"
              disabled={!activeUrl}
              title="刷新页面"
              aria-label="刷新页面"
              onClick={handleReload}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <RotateCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              disabled={!activeUrl && urlInput.length === 0 && !urlError}
              title="返回起始页"
              aria-label="返回起始页"
              onClick={handleClear}
              className="shrink-0 rounded-lg p-1.5 transition enabled:hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <Home className="h-3.5 w-3.5" />
            </button>
          </div>
          {urlError && (
            <div id={urlErrorId} role="alert" className="text-[11px] text-red-500">
              {urlError}
            </div>
          )}
        </form>
      )}

      <div
        data-testid="browser-viewport-container"
        aria-busy={isLoading}
        className="relative flex-1 overflow-hidden"
        style={{
          backgroundColor: "var(--bg-canvas)",
          colorScheme: theme
        }}
      >
        {isLoading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 animate-pulse"
            style={{ backgroundColor: "var(--accent)" }}
          />
        )}
        {vncUrl && platformBridge.renderTakeoverViewport ? (
          platformBridge.renderTakeoverViewport({ vncUrl })
        ) : environment?.vncAvailable && platformBridge.renderTakeoverViewport ? (
          <div
            className="flex h-full flex-col items-center justify-center p-4 text-center text-xs"
            style={{ color: "var(--text-secondary)" }}
          >
            沙箱内远程图形浏览器已就绪，触发浏览器任务或人工接管后将自动接入实时 noVNC 画面。
          </div>
        ) : !activeUrl ? (
          <div
            data-testid="browser-empty-state"
            className="slim-scroll flex h-full flex-col items-center justify-center overflow-y-auto px-5 py-6 text-center"
          >
            <div
              className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
            >
              <Globe className="h-5 w-5" />
            </div>
            <h2
              className="text-sm font-medium"
              style={{ color: "var(--text-primary)" }}
            >
              预览本地服务或网页
            </h2>
            <p
              className="mt-1.5 max-w-[300px] text-xs leading-relaxed"
              style={{ color: "var(--text-secondary)" }}
            >
              在上方地址栏输入 <code className="font-code">http://</code> 或{" "}
              <code className="font-code">https://</code> 网址并回车，或直接点击下方常用本地服务。
            </p>

            <div className="mt-5 flex w-full max-w-[320px] flex-col gap-2">
              {LOCAL_PREVIEW_PRESETS.map((preset) => (
                <button
                  key={preset.url}
                  type="button"
                  data-browser-preset={preset.url}
                  title={`预览 ${preset.url}`}
                  onClick={() => navigateToSafeUrl(preset.url)}
                  className="group flex w-full items-center justify-between gap-2.5 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate text-xs font-medium"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {preset.label}
                    </div>
                    <div
                      className="font-code truncate text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {preset.url}
                    </div>
                  </div>
                  <ArrowUpRight
                    className="h-3.5 w-3.5 shrink-0 opacity-50 transition-opacity group-hover:opacity-100"
                    style={{ color: "var(--text-secondary)" }}
                  />
                </button>
              ))}
            </div>

            <div
              className="mt-5 flex items-center gap-1.5 text-[11px]"
              style={{ color: "var(--text-muted)" }}
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span>隔离沙箱预览 · 已保护宿主会话与 Cookie</span>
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
            className="h-full w-full border-0"
            style={{
              backgroundColor: "var(--bg-canvas)",
              colorScheme: theme
            }}
          />
        )}
      </div>
    </section>
  );
};
