import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Code,
  Copy,
  Download,
  Eye,
  FileText,
  FolderDown,
  Forward,
  Loader2,
  MoreHorizontal,
  RotateCcw,
  Share2,
  X
} from "lucide-react";
import {
  filterFinalArtifacts,
  isMarkdownFilename,
  resolveArtifactDeliverableKey,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import { Button, DropdownButton, Select } from "../primitives/index.js";
import {
  ARTIFACT_KIND_LABEL,
  enhanceArtifactSrcDoc
} from "../utils/artifact-preview.js";
import {
  isAdminUserRole,
  sanitizeUserVisiblePath
} from "../utils/library-provenance.js";
import {
  resolveActiveSession,
  useHarnessStore,
  type ForwardArtifactSource
} from "../store/useHarnessStore.js";
import { buildArtifactExportFileName } from "../utils/artifact-export.js";
import {
  buildImagePreviewDataUrl,
  downloadWorkspaceOrChatFile,
  formatPreviewFileSize,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import {
  getLocalAttachmentMediaPreview,
  subscribeLocalMediaPreview
} from "../utils/local-media-preview-cache.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { ForwardArtifactPopover } from "./ForwardArtifactPopover.js";
import { ImagePreviewCanvas } from "./ImagePreviewCanvas.js";
import { CodeBlock, MarkdownContent, renderHighlightedPlainText } from "./MarkdownContent.js";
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

export const ArtifactsPane: React.FC = () => {
  const {
    authStatus,
    currentUser,
    orgRole,
    artifacts,
    activeArtifactId,
    activeArtifactFile,
    sessions,
    activeSessionId,
    activeEphemeralSession,
    client,
    openArtifact,
    openShareModal,
    insertIntoComposer,
    saveArtifactToWorkspace,
    showToast,
    theme,
    activeSearchHighlightQuery
  } = useHarnessStore();
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [copied, setCopied] = useState(false);
  const [savingWorkspace, setSavingWorkspace] = useState(false);
  const [savedWorkspace, setSavedWorkspace] = useState(false);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [forwardOpen, setForwardOpen] = useState(false);
  const [filePreview, setFilePreview] = useState<WorkspaceFilePreviewResult | null>(
    activeArtifactFile?.initialData ?? null
  );
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileImgFailed, setFileImgFailed] = useState(false);
  const [localMediaTick, setLocalMediaTick] = useState(0);

  useEffect(() => {
    return subscribeLocalMediaPreview(() => setLocalMediaTick((n) => n + 1));
  }, []);
  const [fileRetry, setFileRetry] = useState<{
    target: typeof activeArtifactFile;
    nonce: number;
  } | null>(null);
  const ctxMenu = useOptionalContextMenu();
  const paneRef = useRef<HTMLElement>(null);
  const forwardBtnRef = useRef<HTMLButtonElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const { isExpanded } = useExpandedPane("artifact");

  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const effectiveSessionId =
    activeArtifactFile?.sessionId ?? activeSession?.id ?? activeSessionId ?? undefined;

  const finalArtifacts = filterFinalArtifacts(artifacts);
  const active =
    finalArtifacts.find((a) => a.artifactId === activeArtifactId) ??
    finalArtifacts[finalArtifacts.length - 1];
  const isArtifactMode = Boolean(active && activeArtifactId);
  const isFileMode = !isArtifactMode && Boolean(activeArtifactFile);
  const hasActive = isArtifactMode || isFileMode;

  const activeDeliverableKey = active ? resolveArtifactDeliverableKey(active) : "";
  const versions = isArtifactMode && active
    ? finalArtifacts
        .filter((a) => resolveArtifactDeliverableKey(a) === activeDeliverableKey)
        .slice()
        .sort((a, b) => a.version - b.version)
    : [];

  const compactThreshold = versions.length > 1 ? 540 : 480;
  const isCompactHeader =
    paneWidth !== null && paneWidth > 0 && paneWidth < compactThreshold;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setForwardOpen(false);
    setTab("preview");
  }, [activeArtifactId]);

  useEffect(() => {
    setForwardOpen(false);
    setTab("preview");
    if (!activeArtifactFile) {
      setFilePreview(null);
      setFileLoading(false);
      setFileError(null);
      setFileImgFailed(false);
      return;
    }

    let cancelled = false;
    const isRetry = Boolean(fileRetry && fileRetry.target === activeArtifactFile);
    const initial = isRetry ? null : (activeArtifactFile.initialData ?? null);
    setFileImgFailed(false);
    setFileError(null);

    if (initial) {
      setFilePreview(initial);
      setFileLoading(false);
      if (initial.kind !== "text" || !initial.truncated) {
        return;
      }
    } else {
      setFilePreview(null);
      setFileLoading(true);
    }

    void loadWorkspaceFilePreview(client, {
      path: activeArtifactFile.path,
      sessionId: effectiveSessionId,
      maxLines: 1000,
      bypassCache: isRetry
    })
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setFilePreview(res);
          return;
        }
        if (!initial) {
          const fallbackName =
            activeArtifactFile.name ?? extractBaseName(activeArtifactFile.path);
          setFilePreview({
            path: activeArtifactFile.path,
            name: fallbackName,
            kind: "unsupported",
            mimeType: activeArtifactFile.mimeType ?? "application/octet-stream",
            sizeBytes: activeArtifactFile.sizeBytes ?? 0,
            reason: "暂不支持预览此文件类型。"
          });
        }
      })
      .catch((err) => {
        if (cancelled || initial) return;
        setFileError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) {
          setFileLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeArtifactFile, client, effectiveSessionId, fileRetry]);

  useLayoutEffect(() => {
    if (!hasActive) {
      setPaneWidth(null);
      return;
    }
    const el = paneRef.current;
    if (!el) return;

    const measure = (rawWidth?: number) => {
      const width = Math.round(
        typeof rawWidth === "number" && rawWidth > 0
          ? rawWidth
          : el.getBoundingClientRect().width
      );
      if (width > 0) {
        setPaneWidth((prev) => (prev === width ? prev : width));
      }
    };

    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      measure(entry?.contentRect?.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasActive]);

  useEffect(() => {
    setMoreMenuOpen(false);
  }, [active?.artifactId, activeArtifactFile?.path, isCompactHeader]);

  if (!hasActive) return null;

  if (isFileMode && activeArtifactFile) {
    const displayName =
      activeArtifactFile.name || filePreview?.name || extractBaseName(activeArtifactFile.path);
    const displayPath = filePreview?.path || activeArtifactFile.path;
    const sanitizedFilePath = sanitizeUserVisiblePath(displayPath, displayName);
    const isAdmin = isAdminUserRole(currentUser?.platformRole) || isAdminUserRole(orgRole);
    const displayMime = filePreview?.mimeType || activeArtifactFile.mimeType;
    const displaySize = formatPreviewFileSize(
      filePreview?.sizeBytes ?? activeArtifactFile.sizeBytes
    );
    const isMarkdown = filePreview?.kind === "text" && isMarkdownFilename(displayName, displayMime);
    const isHtmlOrSvg =
      filePreview?.kind === "text" &&
      (/\.(?:html?|xhtml|svg)$/i.test(displayName) ||
        displayMime === "text/html" ||
        displayMime === "image/svg+xml");
    const canTogglePreview = isMarkdown || isHtmlOrSvg;
    const localFileMedia =
      localMediaTick >= 0
        ? getLocalAttachmentMediaPreview({ path: activeArtifactFile.path })
        : null;
    const localVideoUrl = localFileMedia?.kind === "video" ? localFileMedia.videoUrl : undefined;
    const localVideoPoster =
      localFileMedia?.kind === "video" ? localFileMedia.thumbnailUrl : undefined;
    const imageDataUrl = buildImagePreviewDataUrl(filePreview);

    const fileForwardSource: ForwardArtifactSource = {
      kind: "file",
      path: displayPath,
      name: displayName,
      mimeType: displayMime,
      sizeBytes: filePreview?.sizeBytes ?? activeArtifactFile.sizeBytes,
      sessionId: effectiveSessionId
    };

    const handleCopyFileText = async () => {
      if (filePreview?.kind !== "text" || typeof filePreview.textContent !== "string") return;
      await copyTextToClipboard(filePreview.textContent, showToast, "已复制文件内容");
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    };

    const handleDownloadFile = async () => {
      try {
        await downloadWorkspaceOrChatFile(client, {
          path: displayPath,
          name: displayName,
          mimeType: displayMime,
          sessionId: effectiveSessionId,
          preview: filePreview
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : "下载失败");
      }
    };

    return (
      <section
        ref={paneRef}
        aria-label="产物预览"
        data-testid="artifacts-file-pane"
        data-pane-expanded={isExpanded ? "true" : "false"}
        className={
          isExpanded
            ? "@container flex h-full w-full min-w-0 flex-1 flex-col bg-elevated"
            : "@container flex h-full w-[46%] min-w-0 max-w-full flex-col bg-elevated border-l border-subtle"
        }
      >
        <header
          data-testid="artifact-pane-header"
          data-tauri-drag-region={isExpanded ? true : undefined}
          className="flex h-11 shrink-0 flex-nowrap items-center justify-between gap-1.5 px-2.5 border-b border-subtle"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <ExpandedPaneLeftSidebarButton pane="artifact" />
            <span
              role="heading"
              aria-level={2}
              aria-label={displayName}
              title={displayName}
              data-testid="artifact-header-title"
              className="min-w-0 flex-1 truncate text-[13px] font-medium"
            >
              {displayName}
            </span>
            {displaySize && (
              <span className="shrink-0 text-[11px] text-fg-muted">{displaySize}</span>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {canTogglePreview && (
              <div className="mr-0.5 flex shrink-0 rounded-lg p-0.5 text-[11px] bg-hover">
                <Button
                  variant="ghost"
                  size="xs"
                  data-testid="file-preview-mode-rendered"
                  aria-pressed={tab === "preview"}
                  onClick={() => setTab("preview")}
                  className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                    tab === "preview" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
                  }`}
                >
                  <Eye className="hidden h-3 w-3 2xl:inline" />
                  <span>预览</span>
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  data-testid="file-preview-mode-source"
                  aria-pressed={tab === "code"}
                  onClick={() => setTab("code")}
                  className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                    tab === "code" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
                  }`}
                >
                  <Code className="hidden h-3 w-3 2xl:inline" />
                  <span>源码</span>
                </Button>
              </div>
            )}
            {filePreview?.kind === "text" && typeof filePreview.textContent === "string" && (
              <Button
                variant="ghost"
                size="iconXs"
                title="复制内容"
                aria-label="复制内容"
                onClick={() => void handleCopyFileText()}
                className="text-fg"
              >
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </Button>
            )}
            <Button
              ref={forwardBtnRef}
              variant="ghost"
              size="iconXs"
              data-testid="artifact-forward-btn"
              title="转发"
              aria-label="转发"
              aria-expanded={forwardOpen}
              onClick={() => setForwardOpen((v) => !v)}
              className="text-fg"
            >
              <Forward className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="iconXs"
              title="下载文件"
              aria-label="下载文件"
              onClick={() => void handleDownloadFile()}
              className="text-fg"
            >
              <Download className="h-3.5 w-3.5" />
            </Button>
            <span
              aria-hidden="true"
              data-testid="artifact-header-divider"
              className="mx-1 h-4 w-px shrink-0 bg-strong/60"
            />
            <PaneExpandToggleButton pane="artifact" />
            <Button
              variant="ghost"
              size="iconXs"
              title="关闭产物面板"
              aria-label="关闭产物面板"
              onClick={() => openArtifact(null)}
              className="text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
            <ExpandedPaneWindowControls pane="artifact" />
          </div>
        </header>

        <div
          data-testid="artifacts-preview-body"
          data-preview-kind={fileLoading ? "loading" : fileError ? "error" : (filePreview?.kind ?? "unknown")}
          className="slim-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-auto p-4"
        >
          {localVideoUrl ? (
            <div
              data-testid="file-preview-video-container"
              className="flex min-h-[240px] flex-1 items-center justify-center rounded-xl border border-subtle bg-sidebar p-3"
            >
              <video
                data-testid="file-preview-video"
                src={localVideoUrl}
                poster={localVideoPoster}
                controls
                preload="metadata"
                className="max-h-full max-w-full rounded-lg"
              />
            </div>
          ) : fileLoading ? (
            <div
              data-testid="file-preview-loading"
              className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-2 text-xs text-fg-secondary"
            >
              <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
              <span>正在加载预览...</span>
            </div>
          ) : fileError ? (
            <div
              data-testid="file-preview-error"
              className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-3 px-4 py-8 text-center"
            >
              <AlertCircle className="h-6 w-6 text-danger" aria-hidden="true" />
              <div className="space-y-1">
                <div className="text-sm font-medium text-fg">文件预览失败</div>
                <div className="text-xs text-fg-secondary">{fileError}</div>
              </div>
              <Button
                variant="secondary"
                size="xs"
                onClick={() =>
                  setFileRetry((prev) => ({
                    target: activeArtifactFile,
                    nonce: (prev?.nonce ?? 0) + 1
                  }))
                }
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重试</span>
              </Button>
            </div>
          ) : filePreview?.kind === "image" ? (
            imageDataUrl && !fileImgFailed ? (
              <ImagePreviewCanvas
                src={imageDataUrl}
                alt={displayName}
                imgTestId="file-preview-image"
                onError={() => setFileImgFailed(true)}
                maxImageHeightClass="max-h-full"
              />
            ) : (
              <div
                data-testid="file-preview-image-error"
                className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-3 px-4 py-8 text-center"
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
                    setFileRetry((prev) => ({
                      target: activeArtifactFile,
                      nonce: (prev?.nonce ?? 0) + 1
                    }))
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>重试</span>
                </Button>
              </div>
            )
          ) : filePreview?.kind === "spreadsheet" && filePreview.spreadsheet ? (
            <SpreadsheetPreview
              data={filePreview.spreadsheet}
              onCopySheet={(tsv, sheetName) =>
                copyTextToClipboard(tsv, showToast, `已复制工作表「${sheetName}」`)
              }
              onCopyCell={(value, cellRef) =>
                copyTextToClipboard(value, showToast, `已复制单元格 ${cellRef}`)
              }
              className="min-h-[260px] flex-1"
            />
          ) : filePreview?.kind === "text" ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              {isHtmlOrSvg && tab === "preview" ? (
                <iframe
                  title={displayName}
                  sandbox="allow-scripts"
                  srcDoc={enhanceArtifactSrcDoc(
                    filePreview.textContent ?? "",
                    displayName.toLowerCase().endsWith(".svg") ? "svg" : "html",
                    theme
                  )}
                  className="h-full min-h-[320px] w-full flex-1 rounded-lg border border-subtle bg-canvas"
                  style={{ colorScheme: theme }}
                />
              ) : isMarkdown && tab === "preview" ? (
                <article
                  data-testid="file-preview-markdown"
                  className="font-editorial min-w-0 break-words leading-7 text-fg text-artifact-prose"
                >
                  <MarkdownContent content={filePreview.textContent ?? ""} />
                </article>
              ) : (
                <pre
                  data-testid="file-preview-text"
                  className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg"
                >
                  {filePreview.textContent ?? ""}
                </pre>
              )}
              {filePreview.truncated && (
                <div className="text-[11px] text-fg-muted">
                  内容较长，当前仅展示前部分内容。
                </div>
              )}
            </div>
          ) : (
            <div
              data-testid="file-preview-unsupported"
              className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-3 px-4 py-8 text-center"
            >
              <FileText className="h-8 w-8 text-fg-muted" aria-hidden="true" />
              <div className="space-y-1">
                <div className="text-sm font-medium text-fg">暂不支持预览</div>
                <div className="text-xs text-fg-secondary">
                  {filePreview?.reason || "暂不支持预览此文件类型。"}
                </div>
                <div
                  data-testid="file-preview-sanitized-path"
                  className="font-code break-all pt-1 text-[11px] text-fg-muted"
                >
                  {sanitizedFilePath.relativePath}
                  {displaySize ? ` · ${displaySize}` : ""}
                </div>
                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="file-preview-copy-relative-path-btn"
                    onClick={() =>
                      void copyTextToClipboard(
                        sanitizedFilePath.relativePath,
                        showToast,
                        "已复制项目相对路径"
                      )
                    }
                    className="rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                  >
                    复制相对路径
                  </button>
                </div>
                {isAdmin && sanitizedFilePath.isInternalPath && (
                  <details
                    data-testid="file-preview-admin-debug-path"
                    className="mt-2 rounded-lg border border-subtle bg-sidebar px-2.5 py-1.5 text-left text-[10.5px] text-fg-muted"
                  >
                    <summary className="cursor-pointer font-medium text-fg-secondary">
                      调试详情（仅管理员可见）
                    </summary>
                    <div className="font-code mt-1 break-all text-fg-muted">
                      {sanitizedFilePath.internalPath}
                    </div>
                  </details>
                )}
              </div>
            </div>
          )}
        </div>

        <ForwardArtifactPopover
          open={forwardOpen}
          anchorRef={forwardBtnRef}
          source={fileForwardSource}
          onClose={() => setForwardOpen(false)}
        />
      </section>
    );
  }

  if (!active || !activeArtifactId) return null;

  const canToggleArtifactView = active.kind !== "code" && active.kind !== "json";
  const effectiveTab: "preview" | "code" = canToggleArtifactView ? tab : "preview";

  const artifactForwardSource: ForwardArtifactSource = {
    kind: "artifact",
    artifact: active,
    sourceSessionId: activeSessionId ?? undefined
  };

  const versionCounts = new Map<number, number>();
  for (const item of versions) {
    versionCounts.set(item.version, (versionCounts.get(item.version) ?? 0) + 1);
  }
  const versionSeen = new Map<string, number>();
  const formatVersionLabel = (v: (typeof versions)[number]): string => {
    if ((versionCounts.get(v.version) ?? 0) <= 1) {
      return `v${v.version}`;
    }
    const kindKey = `${v.version}:${v.kind}`;
    const seenIdx = (versionSeen.get(kindKey) ?? 0) + 1;
    versionSeen.set(kindKey, seenIdx);
    const sameKindCount = versions.filter(
      (item) => item.version === v.version && item.kind === v.kind
    ).length;
    const kindLabel = ARTIFACT_KIND_LABEL[v.kind] ?? v.kind;
    return sameKindCount > 1
      ? `v${v.version} (${kindLabel} #${seenIdx})`
      : `v${v.version} (${kindLabel})`;
  };

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(active.content, showToast, "已复制产物内容");
    if (!ok) {
      showToast("复制失败，请检查剪贴板权限");
      return;
    }
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const handleDownload = () => {
    const fileName = buildArtifactExportFileName(active);
    const blob = new Blob([active.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveToWorkspace = async () => {
    if (savingWorkspace) return;
    setSavingWorkspace(true);
    try {
      await saveArtifactToWorkspace(active);
      setSavedWorkspace(true);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setSavedWorkspace(false), 1500);
    } catch {
      // 错误提示已由 store saveArtifactToWorkspace 统一抛出 Toast
    } finally {
      setSavingWorkspace(false);
    }
  };

  return (
    <section
      ref={paneRef}
      aria-label="产物预览"
      data-pane-expanded={isExpanded ? "true" : "false"}
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const selected = window.getSelection()?.toString().trim() ?? "";
        ctxMenu.openContextMenu(e, [
          ...(selected
            ? [
                {
                  id: "art-copy-sel",
                  label: "复制选中内容",
                  shortcut: "Ctrl+C",
                  onSelect: () => {
                    void copyTextToClipboard(selected, showToast);
                  }
                },
                {
                  id: "art-quote-sel",
                  label: "引用到输入框",
                  onSelect: () => {
                    insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
                  }
                },
                { id: "art-div-sel", type: "divider" as const }
              ]
            : []),
          {
            id: "art-copy",
            label: "复制产物内容",
            onSelect: () => {
              void handleCopy();
            }
          },
          {
            id: "art-save-workspace",
            label: "保存到工作区文件",
            onSelect: () => {
              void handleSaveToWorkspace();
            }
          },
          {
            id: "art-export",
            label: "导出产物文件",
            onSelect: handleDownload
          },
          ...(canToggleArtifactView
            ? [
                {
                  id: "art-toggle-tab",
                  label: effectiveTab === "preview" ? "切换到源码视图" : "切换到预览视图",
                  onSelect: () => setTab((cur) => (cur === "preview" ? "code" : "preview"))
                }
              ]
            : []),
          { id: "art-div-1", type: "divider" },
          {
            id: "art-close",
            label: "关闭产物面板",
            onSelect: () => openArtifact(null)
          }
        ]);
      }}
      className={
        isExpanded
          ? "@container flex h-full w-full min-w-0 flex-1 flex-col bg-elevated"
          : "@container flex h-full w-[46%] min-w-0 max-w-full flex-col bg-elevated border-l border-subtle"
      }
    >
      <header
        data-testid="artifact-pane-header"
        data-tauri-drag-region={isExpanded ? true : undefined}
        className="flex h-11 shrink-0 flex-nowrap items-center justify-between gap-1 px-2 border-b border-subtle"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <ExpandedPaneLeftSidebarButton pane="artifact" />
          <span
            role="heading"
            aria-level={2}
            aria-label={active.title}
            title={active.title}
            data-testid="artifact-header-title"
            className="min-w-0 flex-1 truncate text-[13px] font-medium"
          >
            {active.title}
          </span>
          {versions.length > 1 && (
            <Select
              aria-label="产物版本"
              controlSize="xs"
              surface="sidebar"
              alignWidth="content"
              value={active.artifactId}
              onValueChange={(val) => openArtifact(val)}
              className="shrink-0 py-0.5"
              options={versions.map((v) => ({
                value: v.artifactId,
                label: formatVersionLabel(v)
              }))}
            />
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center">
          {canToggleArtifactView && (
            <div
              data-testid="artifact-view-mode-toggle"
              className="mr-0.5 flex shrink-0 rounded-lg p-0.5 text-[11px] bg-hover"
            >
              <Button
                variant="ghost"
                size="xs"
                aria-pressed={effectiveTab === "preview"}
                onClick={() => setTab("preview")}
                className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                  effectiveTab === "preview" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
                }`}
              >
                <Eye className="hidden h-3 w-3 2xl:inline" />
                <span>预览</span>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                aria-pressed={effectiveTab === "code"}
                onClick={() => setTab("code")}
                className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                  effectiveTab === "code" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
                }`}
              >
                <Code className="hidden h-3 w-3 2xl:inline" />
                <span>代码</span>
              </Button>
            </div>
          )}
          <Button
            variant="ghost"
            size="iconXs"
            title="复制产物"
            aria-label="复制产物"
            onClick={() => void handleCopy()}
            className="text-fg"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
          {isCompactHeader ? (
            <span ref={forwardBtnRef} className="inline-flex">
              <DropdownButton
                data-testid="artifact-more-actions-btn"
                menuTestId="artifact-more-actions-menu"
                menuAriaLabel="更多产物操作"
                title="更多产物操作"
                aria-label="更多产物操作"
                variant="ghost"
                size="iconXs"
                hideChevron
                open={moreMenuOpen}
                onOpenChange={setMoreMenuOpen}
                placement="bottom-end"
                triggerClassName="text-fg"
                icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                items={[
                  {
                    id: "artifact-forward",
                    label: "转发",
                    testId: "artifact-menu-forward-btn",
                    icon: <Forward className="h-3.5 w-3.5" />,
                    onSelect: () => {
                      setMoreMenuOpen(false);
                      setForwardOpen(true);
                    }
                  },
                  {
                    id: "artifact-save-workspace",
                    label: savingWorkspace ? "保存中..." : "保存到工作区",
                    testId: "artifact-menu-save-workspace-btn",
                    disabled: savingWorkspace,
                    icon: savingWorkspace ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : savedWorkspace ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <FolderDown className="h-3.5 w-3.5" />
                    ),
                    onSelect: () => void handleSaveToWorkspace()
                  },
                  ...(authStatus === "authenticated"
                    ? [
                        {
                          id: "artifact-share",
                          label: "组织内只读分享",
                          testId: "artifact-menu-share-btn",
                          icon: <Share2 className="h-3.5 w-3.5" />,
                          onSelect: () => openShareModal("artifact", active.artifactId)
                        }
                      ]
                    : []),
                  {
                    id: "artifact-export",
                    label: "导出产物",
                    testId: "artifact-menu-export-btn",
                    icon: <Download className="h-3.5 w-3.5" />,
                    onSelect: handleDownload
                  }
                ]}
              />
            </span>
          ) : (
            <>
              <Button
                ref={forwardBtnRef}
                variant="ghost"
                size="iconXs"
                data-testid="artifact-forward-btn"
                title="转发"
                aria-label="转发"
                aria-expanded={forwardOpen}
                onClick={() => setForwardOpen((v) => !v)}
                className="text-fg"
              >
                <Forward className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="iconXs"
                title="保存到工作区"
                aria-label="保存到工作区"
                disabled={savingWorkspace}
                onClick={() => void handleSaveToWorkspace()}
                className="text-fg"
              >
                {savingWorkspace ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : savedWorkspace ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <FolderDown className="h-3.5 w-3.5" />
                )}
              </Button>
              {authStatus === "authenticated" && (
                <Button
                  variant="ghost"
                  size="iconXs"
                  data-testid="artifact-share-btn"
                  title="分享"
                  aria-label="分享产物"
                  onClick={() => openShareModal("artifact", active.artifactId)}
                  className="text-fg"
                >
                  <Share2 className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                variant="ghost"
                size="iconXs"
                title="导出产物"
                aria-label="导出产物"
                onClick={handleDownload}
                className="text-fg"
              >
                <Download className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
          <span
            aria-hidden="true"
            data-testid="artifact-header-divider"
            className="mx-1 h-4 w-px shrink-0 bg-strong/60"
          />
          <PaneExpandToggleButton pane="artifact" />
          <Button
            variant="ghost"
            size="iconXs"
            title="关闭产物面板"
            aria-label="关闭产物面板"
            onClick={() => openArtifact(null)}
            className="text-fg"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
          <ExpandedPaneWindowControls pane="artifact" />
        </div>
      </header>

      <div
        data-testid="artifacts-preview-body"
        className="slim-scroll min-h-0 min-w-0 flex-1 overflow-auto p-4"
      >
        {effectiveTab === "code" ? (
          <pre className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed">
            {renderHighlightedPlainText(active.content, activeSearchHighlightQuery, "artifact-code")}
          </pre>
        ) : active.kind === "html" || active.kind === "svg" ? (
          <iframe
            title={active.title}
            sandbox="allow-scripts"
            srcDoc={enhanceArtifactSrcDoc(active.content, active.kind, theme)}
            className="h-full w-full rounded-lg border-0 bg-canvas"
            style={{ colorScheme: theme }}
          />
        ) : active.kind === "code" ||
          active.kind === "json" ||
          active.kind === "react" ||
          active.kind === "chart" ? (
          <CodeBlock
            code={active.content}
            language={
              active.language ||
              (active.kind === "react" ? "tsx" : active.kind === "chart" ? "json" : active.kind)
            }
            hideCopyButton
            highlightQuery={activeSearchHighlightQuery}
          />
        ) : (
          <article
            className="font-editorial min-w-0 break-words leading-7 text-fg text-artifact-prose"
          >
            <MarkdownContent content={active.content} highlightQuery={activeSearchHighlightQuery} />
          </article>
        )}
      </div>

      <ForwardArtifactPopover
        open={forwardOpen}
        anchorRef={forwardBtnRef}
        source={artifactForwardSource}
        onClose={() => setForwardOpen(false)}
      />
    </section>
  );
};
