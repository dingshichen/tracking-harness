import React, { useState } from "react";
import { AlertTriangle, ArrowDownToLine, Loader2, RefreshCw, Sparkles, X } from "lucide-react";
import { Button } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ModalBackdrop } from "./Modals.js";

/**
 * 格式化更新包下载字节数。
 * @author ding.shichen
 */
export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 检查当前桌面端是否存在正在运行的本地任务（含统一桌面本地会话与后台任务），避免重启升级意外中断执行中的工作。
 * @author ding.shichen
 */
export function hasRunningLocalTasks(state: {
  executionMode: "cloud" | "local-daemon";
  activeSessionStatus: string;
  sessions: ReadonlyArray<{ id?: string; status: string; runningBackgroundTaskCount?: number }>;
  localSessions?: ReadonlyArray<{ status: string; runningBackgroundTaskCount?: number }>;
  sessionOriginById?: Record<string, "local" | "cloud">;
  backgroundTasks?: ReadonlyArray<{ status: string }>;
}): boolean {
  if (
    state.localSessions?.some(
      (session) => session.status === "running" || (session.runningBackgroundTaskCount ?? 0) > 0
    )
  ) {
    return true;
  }
  if (state.executionMode !== "local-daemon") {
    return false;
  }
  if (state.activeSessionStatus === "running") {
    return true;
  }
  if (state.backgroundTasks?.some((task) => task.status === "running")) {
    return true;
  }
  const hasOriginMap =
    Boolean(state.sessionOriginById) && Object.keys(state.sessionOriginById!).length > 0;
  return state.sessions.some((session) => {
    const running =
      session.status === "running" || (session.runningBackgroundTaskCount ?? 0) > 0;
    if (!running) return false;
    if (hasOriginMap && session.id && state.sessionOriginById?.[session.id] === "cloud") {
      return false;
    }
    return true;
  });
}

/**
 * 重启安装前如检测到运行中的本地任务，弹出二次确认弹窗。
 * @author ding.shichen
 */
export const DesktopUpdateRestartConfirmDialog: React.FC<{
  version: string;
  installing: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ version, installing, onConfirm, onCancel }) => (
  <ModalBackdrop
    title="确认重启并更新"
    onClose={() => {
      if (!installing) onCancel();
    }}
    maxWidthClass="max-w-md"
  >
    <div className="space-y-4">
      <div className="flex items-start gap-2.5 rounded-lg border border-warn/25 bg-status-warn-bg p-3 text-xs leading-relaxed text-status-warn-fg">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          当前有本地任务正在运行，立即重启并安装 v{version} 将中断正在执行的任务。确定现在重启更新吗？
        </span>
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={installing}
          data-testid="desktop-update-confirm-cancel"
          onClick={onCancel}
        >
          稍后再说
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={installing}
          data-testid="desktop-update-confirm-restart"
          onClick={onConfirm}
        >
          {installing ? "正在重启更新..." : "继续重启更新"}
        </Button>
      </div>
    </div>
  </ModalBackdrop>
);

/**
 * 桌面端非阻塞更新提示卡片：
 * - 工作台内（`placement="workbench"`）停靠在顶部安全区布局流中，不遮挡底部输入栏、发送按钮或右侧栏；
 * - 登录前/独立挂载（`placement="floating"`）悬浮于右上顶栏下方安全区（`top-14 right-4 z-30`），低于抽屉与模态框。
 *
 * @author ding.shichen
 */
export const DesktopUpdateBanner: React.FC<{
  placement?: "floating" | "workbench";
}> = ({ placement = "floating" }) => {
  const {
    platformBridge,
    executionMode,
    activeSessionStatus,
    sessions,
    localSessions,
    sessionOriginById,
    backgroundTasks,
    appUpdateStatus,
    availableAppUpdate,
    appUpdateProgress,
    appUpdateError,
    dismissedAppUpdateVersion,
    downloadAppUpdate,
    installAppUpdate,
    dismissAppUpdatePrompt
  } = useHarnessStore();

  const [confirmingRestart, setConfirmingRestart] = useState(false);

  if (!platformBridge?.isDesktop || !availableAppUpdate) {
    return null;
  }

  const visibleStatuses = new Set(["available", "downloading", "ready", "installing", "error"]);
  if (!visibleStatuses.has(appUpdateStatus)) {
    return null;
  }
  if (dismissedAppUpdateVersion === availableAppUpdate.version) {
    return null;
  }

  const isDownloading = appUpdateStatus === "downloading";
  const isReady = appUpdateStatus === "ready";
  const isInstalling = appUpdateStatus === "installing";
  const isError = appUpdateStatus === "error";
  const percent =
    typeof appUpdateProgress?.percent === "number"
      ? Math.max(0, Math.min(100, appUpdateProgress.percent))
      : null;

  const handleRequestRestart = () => {
    if (
      hasRunningLocalTasks({
        executionMode,
        activeSessionStatus,
        sessions,
        localSessions,
        sessionOriginById,
        backgroundTasks
      })
    ) {
      setConfirmingRestart(true);
      return;
    }
    void installAppUpdate();
  };

  const isWorkbench = placement === "workbench";

  return (
    <>
      <aside
        role="status"
        aria-live="polite"
        data-testid="desktop-update-banner"
        data-update-status={appUpdateStatus}
        data-update-placement={placement}
        className={
          isWorkbench
            ? "mx-4 mt-2.5 shrink-0 z-10 rounded-xl border border-strong bg-elevated px-3.5 py-2.5 text-fg shadow-sm"
            : "fixed right-4 top-14 z-30 w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-strong bg-elevated p-3.5 text-fg shadow-popover"
        }
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                isError ? "bg-danger/10 text-danger" : "bg-accent-soft text-accent"
              }`}
            >
              {isDownloading || isInstalling ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isError ? (
                <AlertTriangle className="h-3.5 w-3.5" />
              ) : isReady ? (
                <RefreshCw className="h-3.5 w-3.5" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-fg">
                {isError
                  ? `更新 v${availableAppUpdate.version} 失败`
                  : isReady
                    ? `新版本 v${availableAppUpdate.version} 已就绪`
                    : isDownloading
                      ? `正在下载 v${availableAppUpdate.version}`
                      : isInstalling
                        ? `正在安装 v${availableAppUpdate.version}`
                        : `发现新版本 v${availableAppUpdate.version}`}
              </div>
              <div className="font-code text-[10.5px] text-fg-muted">
                v{availableAppUpdate.currentVersion} → v{availableAppUpdate.version}
              </div>
            </div>
          </div>
          {!isInstalling && (
            <button
              type="button"
              aria-label="暂不提示此版本"
              title="稍后提醒"
              data-testid="desktop-update-banner-dismiss"
              onClick={dismissAppUpdatePrompt}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted transition hover:bg-hover hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {availableAppUpdate.notes && (
          <p
            data-testid="desktop-update-banner-notes"
            className="mt-2 max-h-16 overflow-y-auto whitespace-pre-line rounded-lg bg-sidebar/60 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-secondary"
          >
            {availableAppUpdate.notes}
          </p>
        )}

        {isDownloading && (
          <div className="mt-2.5 space-y-1">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
              <div
                className="h-full rounded-full bg-accent transition-all duration-150"
                style={{ width: `${percent ?? 15}%` }}
              />
            </div>
            <div className="flex items-center justify-between font-code text-[10.5px] text-fg-muted">
              <span>
                {appUpdateProgress?.totalBytes
                  ? `${formatUpdateBytes(appUpdateProgress.downloadedBytes)} / ${formatUpdateBytes(appUpdateProgress.totalBytes)}`
                  : appUpdateProgress?.downloadedBytes
                    ? formatUpdateBytes(appUpdateProgress.downloadedBytes)
                    : "准备下载..."}
              </span>
              <span>{percent !== null ? `${percent}%` : "下载中"}</span>
            </div>
          </div>
        )}

        {(appUpdateError || isError) && (
          <p
            role="alert"
            data-testid="desktop-update-banner-error"
            className="mt-2 text-[11px] leading-snug text-danger"
          >
            {appUpdateError || "下载更新包失败，请重试。"}
          </p>
        )}

        <div className="mt-3 flex items-center justify-end gap-2">
          {appUpdateStatus === "available" && (
            <>
              <Button
                variant="ghost"
                size="xs"
                data-testid="desktop-update-banner-later"
                onClick={dismissAppUpdatePrompt}
              >
                稍后
              </Button>
              <Button
                variant="primary"
                size="xs"
                data-testid="desktop-update-banner-download"
                onClick={() => void downloadAppUpdate()}
              >
                <ArrowDownToLine className="mr-1 h-3 w-3" />
                立即下载
              </Button>
            </>
          )}
          {isError && (
            <>
              <Button
                variant="ghost"
                size="xs"
                data-testid="desktop-update-banner-later"
                onClick={dismissAppUpdatePrompt}
              >
                关闭
              </Button>
              <Button
                variant="primary"
                size="xs"
                data-testid="desktop-update-banner-retry"
                onClick={() => void downloadAppUpdate()}
              >
                <RefreshCw className="mr-1 h-3 w-3" />
                重试
              </Button>
            </>
          )}
          {isReady && (
            <>
              <Button
                variant="ghost"
                size="xs"
                data-testid="desktop-update-banner-later"
                onClick={dismissAppUpdatePrompt}
              >
                稍后
              </Button>
              <Button
                variant="primary"
                size="xs"
                data-testid="desktop-update-banner-restart"
                onClick={handleRequestRestart}
              >
                <RefreshCw className="mr-1 h-3 w-3" />
                立即重启更新
              </Button>
            </>
          )}
          {isInstalling && (
            <span className="text-[11px] text-fg-secondary">正在安装更新...</span>
          )}
        </div>
      </aside>

      {confirmingRestart && (
        <DesktopUpdateRestartConfirmDialog
          version={availableAppUpdate.version}
          installing={isInstalling}
          onCancel={() => setConfirmingRestart(false)}
          onConfirm={() => {
            setConfirmingRestart(false);
            void installAppUpdate();
          }}
        />
      )}
    </>
  );
};
