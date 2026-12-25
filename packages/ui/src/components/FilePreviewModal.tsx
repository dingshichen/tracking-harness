import React, { useEffect, useState } from "react";
import { AlertCircle, Code, Copy, Download, Eye, FileText, Loader2, RotateCcw, X } from "lucide-react";
import {
  isMarkdownFilename,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import { Badge, Button } from "../primitives/index.js";
import { resolveActiveSession, isBotOrGroupSession, useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildImagePreviewDataUrl,
  downloadWorkspaceOrChatFile,
  formatPreviewFileSize,
  formatPreviewKindBadge,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import {
  getLocalAttachmentMediaPreview,
  subscribeLocalMediaPreview
} from "../utils/local-media-preview-cache.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { ImagePreviewCanvas } from "./ImagePreviewCanvas.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { ModalBackdrop } from "./Modals.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

function extractBaseName(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

/**
 * 统一文件与图片点击预览模态窗，支持工作区图片查看、Markdown 渲染/源码切换、代码文本展示及不可预览类型中文提示。
 * @author ding.shichen
 */
export const FilePreviewModal: React.FC = () => {
  const filePreviewTarget = useHarnessStore((s) => s.filePreviewTarget);
  const closeFilePreview = useHarnessStore((s) => s.closeFilePreview);
  const client = useHarnessStore((s) => s.client);
  const showToast = useHarnessStore((s) => s.showToast);
  const sessions = useHarnessStore((s) => s.sessions);
  const activeSessionId = useHarnessStore((s) => s.activeSessionId);
  const activeEphemeralSession = useHarnessStore((s) => s.activeEphemeralSession);

  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isImSession = isBotOrGroupSession(activeSession);
  const effectiveSessionId =
    filePreviewTarget?.sessionId ?? activeSession?.id ?? activeSessionId ?? undefined;

  const [preview, setPreview] = useState<WorkspaceFilePreviewResult | null>(
    filePreviewTarget?.initialData ?? null
  );
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const [viewMode, setViewMode] = useState<"preview" | "code">("preview");
  const [retryState, setRetryState] = useState<{
    target: typeof filePreviewTarget;
    nonce: number;
  } | null>(null);
  const [localMediaTick, setLocalMediaTick] = useState(0);
  const { isExpanded } = useExpandedPane("file");

  useEffect(() => {
    return subscribeLocalMediaPreview(() => setLocalMediaTick((n) => n + 1));
  }, []);

  const localMedia =
    filePreviewTarget && localMediaTick >= 0
      ? getLocalAttachmentMediaPreview({ path: filePreviewTarget.path })
      : null;
  const localVideoUrl = localMedia?.kind === "video" ? localMedia.videoUrl : undefined;
  const localVideoPoster = localMedia?.kind === "video" ? localMedia.thumbnailUrl : undefined;

  useEffect(() => {
    if (!filePreviewTarget) {
      setPreview(null);
      setLoading(false);
      setErrorMsg(null);
      setImgFailed(false);
      return;
    }

    let cancelled = false;
    const isRetry = Boolean(retryState && retryState.target === filePreviewTarget);
    const initial = isRetry ? null : (filePreviewTarget.initialData ?? null);
    setImgFailed(false);
    setViewMode("preview");
    setErrorMsg(null);

    if (initial) {
      setPreview(initial);
      setLoading(false);
      if (initial.kind !== "text" || !initial.truncated) {
        return;
      }
    } else {
      setPreview(null);
      setLoading(true);
    }

    void loadWorkspaceFilePreview(client, {
      path: filePreviewTarget.path,
      sessionId: effectiveSessionId,
      maxLines: 1000,
      bypassCache: isRetry
    })
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setPreview(res);
          return;
        }
        if (!initial) {
          const fallbackName = filePreviewTarget.name ?? extractBaseName(filePreviewTarget.path);
          setPreview({
            path: filePreviewTarget.path,
            name: fallbackName,
            kind: "unsupported",
            mimeType: filePreviewTarget.mimeType ?? "application/octet-stream",
            sizeBytes: filePreviewTarget.sizeBytes ?? 0,
            reason: "暂不支持预览此文件类型。"
          });
        }
      })
      .catch((err) => {
        if (cancelled || initial) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [client, effectiveSessionId, filePreviewTarget, retryState]);

  if (!filePreviewTarget || isImSession) return null;

  const displayName =
    preview?.name || filePreviewTarget.name || extractBaseName(filePreviewTarget.path);
  const displayPath = preview?.path || filePreviewTarget.path;
  const displayMime = preview?.mimeType || filePreviewTarget.mimeType;
  const displaySize = formatPreviewFileSize(preview?.sizeBytes ?? filePreviewTarget.sizeBytes);
  const kindBadge = formatPreviewKindBadge(displayName, displayMime, preview?.kind);
  const isMarkdown = preview?.kind === "text" && isMarkdownFilename(displayName, displayMime);
  const imageDataUrl = buildImagePreviewDataUrl(preview);

  const actionButtons = (
    <div className="flex shrink-0 items-center gap-1.5">
      {isMarkdown && (
        <div className="flex items-center rounded-lg bg-hover p-0.5 text-[11px]">
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={viewMode === "preview"}
            data-testid="file-preview-mode-rendered"
            onClick={() => setViewMode("preview")}
            className={`gap-1 rounded-md px-2 py-0.5 font-normal ${
              viewMode === "preview" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
            }`}
          >
            <Eye className="h-3 w-3" aria-hidden="true" />
            <span>预览</span>
          </Button>
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={viewMode === "code"}
            data-testid="file-preview-mode-source"
            onClick={() => setViewMode("code")}
            className={`gap-1 rounded-md px-2 py-0.5 font-normal ${
              viewMode === "code" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
            }`}
          >
            <Code className="h-3 w-3" aria-hidden="true" />
            <span>源码</span>
          </Button>
        </div>
      )}
      {preview?.kind === "text" && typeof preview.textContent === "string" && (
        <Button
          variant="secondary"
          size="xs"
          aria-label="复制文件内容"
          onClick={() =>
            void copyTextToClipboard(preview.textContent ?? "", showToast, "已复制文件内容")
          }
        >
          <Copy className="h-3 w-3" aria-hidden="true" />
          <span>复制内容</span>
        </Button>
      )}
      {!loading && !errorMsg && Boolean(filePreviewTarget?.path) && (
        <Button
          variant="secondary"
          size="xs"
          aria-label="下载文件"
          data-testid="file-preview-download-btn"
          onClick={() =>
            void downloadWorkspaceOrChatFile(client, {
              path: displayPath,
              name: displayName,
              mimeType: displayMime,
              sessionId: effectiveSessionId,
              preview
            }).catch((err) => {
              showToast(err instanceof Error ? err.message : "下载失败");
            })
          }
        >
          <Download className="h-3 w-3" aria-hidden="true" />
          <span>下载</span>
        </Button>
      )}
      <Button
        variant="secondary"
        size="xs"
        aria-label="复制路径"
        onClick={() => void copyTextToClipboard(displayPath, showToast, "已复制文件路径")}
      >
        <Copy className="h-3 w-3" aria-hidden="true" />
        <span>复制路径</span>
      </Button>
    </div>
  );

  const previewBody = localVideoUrl ? (
    <div
      data-testid="file-preview-video-container"
      className={`flex items-center justify-center overflow-hidden rounded-xl border border-subtle bg-sidebar p-3 ${
        isExpanded ? "min-h-[260px] flex-1" : "max-h-[68vh] min-h-[260px]"
      }`}
    >
      <video
        data-testid="file-preview-video"
        src={localVideoUrl}
        poster={localVideoPoster}
        controls
        preload="metadata"
        className={`max-w-full rounded-lg ${isExpanded ? "max-h-full" : "max-h-[58vh]"}`}
      />
    </div>
  ) : loading ? (
    <div
      data-testid="file-preview-loading"
      className={`flex flex-col items-center justify-center gap-2 rounded-xl border border-subtle bg-sidebar text-fg-secondary ${
        isExpanded ? "min-h-[240px] flex-1" : "min-h-[240px]"
      }`}
    >
      <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
      <span>正在加载预览...</span>
    </div>
  ) : errorMsg ? (
    <div
      data-testid="file-preview-error"
      className={`flex flex-col items-center justify-center gap-3 rounded-xl border border-subtle bg-sidebar px-6 py-8 text-center ${
        isExpanded ? "min-h-[220px] flex-1" : "min-h-[220px]"
      }`}
    >
      <AlertCircle className="h-6 w-6 text-danger" aria-hidden="true" />
      <div className="space-y-1">
        <div className="text-sm font-medium text-fg">文件预览失败</div>
        <div className="text-xs text-fg-secondary">{errorMsg}</div>
      </div>
      <Button
        variant="secondary"
        size="xs"
        onClick={() =>
          setRetryState((prev) => ({
            target: filePreviewTarget,
            nonce: (prev?.nonce ?? 0) + 1
          }))
        }
      >
        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
        <span>重试</span>
      </Button>
    </div>
  ) : preview?.kind === "image" ? (
    imageDataUrl && !imgFailed ? (
      <ImagePreviewCanvas
        src={imageDataUrl}
        alt={displayName}
        imgTestId="file-preview-image"
        onError={() => setImgFailed(true)}
        containerClassName={isExpanded ? "min-h-[220px] flex-1" : "max-h-[68vh] min-h-[260px]"}
        maxImageHeightClass={isExpanded ? "max-h-full" : "max-h-[56vh]"}
      />
    ) : (
      <div
        data-testid="file-preview-image-error"
        className={`flex flex-col items-center justify-center gap-3 rounded-xl border border-subtle bg-sidebar px-6 py-8 text-center ${
          isExpanded ? "min-h-[220px] flex-1" : "min-h-[220px]"
        }`}
      >
        <AlertCircle className="h-6 w-6 text-danger" aria-hidden="true" />
        <div className="space-y-1">
          <div className="text-sm font-medium text-fg">图片预览失败</div>
          <div className="text-xs text-fg-secondary">图片内容无法加载或解码。</div>
        </div>
        <Button
          variant="secondary"
          size="xs"
          onClick={() =>
            setRetryState((prev) => ({
              target: filePreviewTarget,
              nonce: (prev?.nonce ?? 0) + 1
            }))
          }
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>重试</span>
        </Button>
      </div>
    )
  ) : preview?.kind === "spreadsheet" && preview.spreadsheet ? (
    <SpreadsheetPreview
      data={preview.spreadsheet}
      onCopySheet={(tsv, sheetName) =>
        copyTextToClipboard(tsv, showToast, `已复制工作表「${sheetName}」`)
      }
      onCopyCell={(value, cellRef) =>
        copyTextToClipboard(value, showToast, `已复制单元格 ${cellRef}`)
      }
      className={isExpanded ? "min-h-[280px] flex-1" : "max-h-[65vh] min-h-[280px]"}
    />
  ) : preview?.kind === "text" ? (
    <div className={isExpanded ? "flex min-h-0 flex-1 flex-col gap-2" : "space-y-2"}>
      {isMarkdown && viewMode === "preview" ? (
        <div
          data-testid="file-preview-markdown"
          className={`slim-scroll overflow-auto rounded-xl border border-subtle bg-canvas p-4 text-sm leading-relaxed text-fg ${
            isExpanded ? "min-h-0 flex-1" : "max-h-[65vh]"
          }`}
        >
          <MarkdownContent content={preview.textContent ?? ""} />
        </div>
      ) : (
        <pre
          data-testid="file-preview-text"
          className={`font-code slim-scroll overflow-auto rounded-xl border border-subtle bg-sidebar p-4 text-xs leading-relaxed text-fg ${
            isExpanded ? "min-h-0 flex-1" : "max-h-[65vh]"
          }`}
        >
          {preview.textContent ?? ""}
        </pre>
      )}
      {preview.truncated && (
        <div className="shrink-0 text-[11px] text-fg-muted">
          内容较长，当前仅展示前部分内容。
        </div>
      )}
    </div>
  ) : (
    <div
      data-testid="file-preview-unsupported"
      className={`flex flex-col items-center justify-center gap-3 rounded-xl border border-subtle bg-sidebar px-6 py-8 text-center ${
        isExpanded ? "min-h-[220px] flex-1" : "min-h-[220px]"
      }`}
    >
      <FileText className="h-8 w-8 text-fg-muted" aria-hidden="true" />
      <div className="space-y-1">
        <div className="text-sm font-medium text-fg">暂不支持预览</div>
        <div className="text-xs text-fg-secondary">
          {preview?.reason || "暂不支持预览此文件类型。"}
        </div>
        <div className="font-code break-all pt-1 text-[11px] text-fg-muted">
          {displayPath}
          {displaySize ? ` · ${displaySize}` : ""}
        </div>
      </div>
    </div>
  );

  if (isExpanded) {
    return (
      <section
        aria-label="文件查看"
        data-testid="file-preview-modal"
        data-pane-expanded="true"
        data-preview-kind={localVideoUrl ? "video" : loading ? "loading" : errorMsg ? "error" : preview?.kind ?? "unknown"}
        className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-elevated text-fg"
      >
        <header
          data-testid="file-preview-expanded-header"
          data-tauri-drag-region
          className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-subtle px-3 text-xs select-none"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ExpandedPaneLeftSidebarButton pane="file" />
            <span className="min-w-0 truncate text-[13px] font-medium text-fg" title={displayName}>
              {displayName}
            </span>
            <span
              className="font-code hidden min-w-0 truncate text-[11px] text-fg-muted sm:inline"
              title={displayPath}
            >
              {displayPath}
            </span>
            <Badge tone="neutral" size="xs" className="shrink-0">
              {kindBadge}
            </Badge>
            {displaySize && (
              <span className="shrink-0 text-[11px] text-fg-muted">{displaySize}</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {actionButtons}
            <PaneExpandToggleButton pane="file" />
            <Button
              variant="ghost"
              size="iconXs"
              aria-label="关闭文件查看"
              title="关闭"
              onClick={closeFilePreview}
              className="text-fg-secondary hover:text-fg"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <ExpandedPaneWindowControls pane="file" />
          </div>
        </header>

        <div className="slim-scroll flex min-h-0 flex-1 flex-col overflow-auto p-4">
          {previewBody}
        </div>
      </section>
    );
  }

  return (
    <ModalBackdrop
      title={displayName}
      headerActions={<PaneExpandToggleButton pane="file" />}
      onClose={closeFilePreview}
      maxWidthClass="max-w-4xl"
    >
      <div
        data-testid="file-preview-modal"
        data-pane-expanded="false"
        data-preview-kind={localVideoUrl ? "video" : loading ? "loading" : errorMsg ? "error" : preview?.kind ?? "unknown"}
        className="space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className="font-code min-w-0 truncate text-[11px] text-fg-secondary"
              title={displayPath}
            >
              {displayPath}
            </span>
            <Badge tone="neutral" size="xs" className="shrink-0">
              {kindBadge}
            </Badge>
            {displaySize && (
              <span className="shrink-0 text-[11px] text-fg-muted">{displaySize}</span>
            )}
          </div>

          {actionButtons}
        </div>

        {previewBody}
      </div>
    </ModalBackdrop>
  );
};
