import React, { useEffect, useState } from "react";
import { AlertCircle, Code, Copy, Eye, FileText, Loader2, RotateCcw } from "lucide-react";
import {
  isMarkdownFilename,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import { Badge, Button } from "../primitives/index.js";
import { resolveActiveSession, isBotOrGroupSession, useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildImagePreviewDataUrl,
  formatPreviewFileSize,
  formatPreviewKindBadge,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { ModalBackdrop } from "./Modals.js";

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
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    if (!filePreviewTarget) {
      setPreview(null);
      setLoading(false);
      setErrorMsg(null);
      setImgFailed(false);
      return;
    }

    let cancelled = false;
    const initial = filePreviewTarget.initialData ?? null;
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
      bypassCache: reloadNonce > 0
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
  }, [client, effectiveSessionId, filePreviewTarget, reloadNonce]);

  if (!filePreviewTarget || isImSession) return null;

  const displayName =
    preview?.name || filePreviewTarget.name || extractBaseName(filePreviewTarget.path);
  const displayPath = preview?.path || filePreviewTarget.path;
  const displayMime = preview?.mimeType || filePreviewTarget.mimeType;
  const displaySize = formatPreviewFileSize(preview?.sizeBytes ?? filePreviewTarget.sizeBytes);
  const kindBadge = formatPreviewKindBadge(displayName, displayMime, preview?.kind);
  const isMarkdown = preview?.kind === "text" && isMarkdownFilename(displayName, displayMime);
  const imageDataUrl = buildImagePreviewDataUrl(preview);

  return (
    <ModalBackdrop title={displayName} onClose={closeFilePreview} maxWidthClass="max-w-4xl">
      <div
        data-testid="file-preview-modal"
        data-preview-kind={loading ? "loading" : errorMsg ? "error" : preview?.kind ?? "unknown"}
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
        </div>

        {loading ? (
          <div
            data-testid="file-preview-loading"
            className="flex min-h-[240px] flex-col items-center justify-center gap-2 rounded-xl border border-subtle bg-sidebar text-fg-secondary"
          >
            <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
            <span>正在加载预览...</span>
          </div>
        ) : errorMsg ? (
          <div
            data-testid="file-preview-error"
            className="flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-xl border border-subtle bg-sidebar px-6 py-8 text-center"
          >
            <AlertCircle className="h-6 w-6 text-danger" aria-hidden="true" />
            <div className="space-y-1">
              <div className="text-sm font-medium text-fg">文件预览失败</div>
              <div className="text-xs text-fg-secondary">{errorMsg}</div>
            </div>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>重试</span>
            </Button>
          </div>
        ) : preview?.kind === "image" ? (
          imageDataUrl && !imgFailed ? (
            <div className="flex max-h-[65vh] min-h-[220px] items-center justify-center overflow-auto rounded-xl border border-subtle bg-sidebar p-4">
              <img
                data-testid="file-preview-image"
                src={imageDataUrl}
                alt={displayName}
                onError={() => setImgFailed(true)}
                className="max-h-[60vh] max-w-full rounded-lg object-contain"
              />
            </div>
          ) : (
            <div
              data-testid="file-preview-image-error"
              className="flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-xl border border-subtle bg-sidebar px-6 py-8 text-center"
            >
              <AlertCircle className="h-6 w-6 text-fg-muted" aria-hidden="true" />
              <div className="text-sm font-medium text-fg">暂不支持预览</div>
              <div className="text-xs text-fg-secondary">图片内容异常，暂不支持预览。</div>
            </div>
          )
        ) : preview?.kind === "text" ? (
          <div className="space-y-2">
            {isMarkdown && viewMode === "preview" ? (
              <div
                data-testid="file-preview-markdown"
                className="slim-scroll max-h-[65vh] overflow-auto rounded-xl border border-subtle bg-canvas p-4 text-sm leading-relaxed text-fg"
              >
                <MarkdownContent content={preview.textContent ?? ""} />
              </div>
            ) : (
              <pre
                data-testid="file-preview-text"
                className="font-code slim-scroll max-h-[65vh] overflow-auto rounded-xl border border-subtle bg-sidebar p-4 text-xs leading-relaxed text-fg"
              >
                {preview.textContent ?? ""}
              </pre>
            )}
            {preview.truncated && (
              <div className="text-[11px] text-fg-muted">
                内容较长，当前仅展示前部分内容。
              </div>
            )}
          </div>
        ) : (
          <div
            data-testid="file-preview-unsupported"
            className="flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-xl border border-subtle bg-sidebar px-6 py-8 text-center"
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
        )}
      </div>
    </ModalBackdrop>
  );
};
