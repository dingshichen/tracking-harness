import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Folder,
  Loader2,
  Maximize2,
  Paperclip,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  X
} from "lucide-react";
import {
  isMarkdownFilename,
  type WorkspaceFilePreviewResult,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { Button } from "../primitives/index.js";
import { isBotOrGroupSession, resolveActiveSession, useHarnessStore } from "../store/useHarnessStore.js";
import {
  formatUploadFailureReason,
  prepareWorkspaceFileForUpload,
  type WorkspaceAttachmentSource
} from "../utils/attachment-upload.js";
import {
  buildImagePreviewDataUrl,
  formatPreviewFileSize,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

const INTERNAL_HARNESS_DB_RE = /^harness\.db(?:-(?:wal|shm|journal))?$/i;

function isInternalHarnessDbNode(node: WorkspaceTreeNode): boolean {
  if (node.kind === "directory") return false;
  return INTERNAL_HARNESS_DB_RE.test(node.name);
}

function isHiddenOrSystemNode(node: WorkspaceTreeNode): boolean {
  return node.name.startsWith(".") || isInternalHarnessDbNode(node);
}

function filterWorkspaceTreeNodes(
  nodes: readonly WorkspaceTreeNode[],
  options: { showHidden: boolean; query: string }
): WorkspaceTreeNode[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  const out: WorkspaceTreeNode[] = [];

  for (const node of nodes) {
    if (!options.showHidden && isHiddenOrSystemNode(node)) {
      continue;
    }
    if (isInternalHarnessDbNode(node)) {
      continue;
    }
    if (node.kind === "directory") {
      const filteredChildren = filterWorkspaceTreeNodes(node.children ?? [], options);
      if (!normalizedQuery) {
        out.push({ ...node, children: filteredChildren });
      } else {
        const selfMatches =
          node.name.toLowerCase().includes(normalizedQuery) ||
          node.path.toLowerCase().includes(normalizedQuery);
        if (selfMatches || filteredChildren.length > 0) {
          out.push({
            ...node,
            children: filteredChildren
          });
        }
      }
      continue;
    }

    if (
      !normalizedQuery ||
      node.name.toLowerCase().includes(normalizedQuery) ||
      node.path.toLowerCase().includes(normalizedQuery)
    ) {
      out.push(node);
    }
  }

  return out;
}

const TreeNodeItem: React.FC<{
  node: WorkspaceTreeNode;
  depth: number;
  selectedPath: string | null;
  forceExpand?: boolean;
  onSelectFile: (path: string) => void;
  onOpenFileModal: (path: string) => void;
  onAttachFile: (file: WorkspaceAttachmentSource) => void;
  onRefresh: () => void;
}> = ({
  node,
  depth,
  selectedPath,
  forceExpand = false,
  onSelectFile,
  onOpenFileModal,
  onAttachFile,
  onRefresh
}) => {
  // 点目录（如 .tracking-harness）默认保持折叠，不自动展开喧宾夺主（Issue #697）
  const [open, setOpen] = useState(depth < 1 && !node.name.startsWith("."));
  const isExpanded = forceExpand || open;
  const ctxMenu = useOptionalContextMenu();
  const insertIntoComposer = useHarnessStore((s) => s.insertIntoComposer);
  const showToast = useHarnessStore((s) => s.showToast);

  if (node.kind === "directory") {
    return (
      <div>
        <button
          type="button"
          data-file-tree-dir={node.path}
          aria-expanded={isExpanded}
          onClick={() => setOpen((v) => !v)}
          onContextMenu={(e) => {
            if (!ctxMenu) return;
            ctxMenu.openContextMenu(e, [
              {
                id: "ft-dir-toggle",
                label: isExpanded ? "收起文件夹" : "展开文件夹",
                onSelect: () => setOpen((v) => !v)
              },
              {
                id: "ft-dir-mention",
                label: "在对话中引用 (@路径)",
                onSelect: () => {
                  insertIntoComposer(`@${node.path} `, "append");
                  showToast("已引用路径到输入框");
                }
              },
              {
                id: "ft-dir-copy",
                label: "复制相对路径",
                onSelect: () => {
                  void copyTextToClipboard(node.path, showToast, "已复制文件路径");
                }
              },
              { id: "ft-dir-div", type: "divider" },
              {
                id: "ft-dir-refresh",
                label: "刷新文件树",
                onSelect: onRefresh
              }
            ]);
          }}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-fg-secondary hover:bg-hover hover:text-fg"
        >
          {isExpanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Folder className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
          <span className="truncate">{node.name}</span>
        </button>
        {isExpanded &&
          (node.children ?? []).map((child) => (
            <TreeNodeItem
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              forceExpand={forceExpand}
              onSelectFile={onSelectFile}
              onOpenFileModal={onOpenFileModal}
              onAttachFile={onAttachFile}
              onRefresh={onRefresh}
            />
          ))}
      </div>
    );
  }

  const isSelected = selectedPath === node.path;

  return (
    <button
      type="button"
      data-file-tree-path={node.path}
      data-selected={isSelected ? "true" : "false"}
      aria-current={isSelected ? "true" : undefined}
      onClick={() => onSelectFile(node.path)}
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "ft-file-preview",
            label: "预览文件内容",
            onSelect: () => onSelectFile(node.path)
          },
          {
            id: "ft-file-modal-preview",
            label: "放大预览",
            onSelect: () => onOpenFileModal(node.path)
          },
          {
            id: "ft-file-attach",
            label: "添加为附件",
            onSelect: () => onAttachFile({ path: node.path, name: node.name })
          },
          {
            id: "ft-file-mention",
            label: "在对话中引用 (@路径)",
            onSelect: () => {
              insertIntoComposer(`@${node.path} `, "append");
              showToast("已引用路径到输入框");
            }
          },
          {
            id: "ft-file-copy",
            label: "复制相对路径",
            onSelect: () => {
              void copyTextToClipboard(node.path, showToast, "已复制文件路径");
            }
          },
          { id: "ft-file-div", type: "divider" },
          {
            id: "ft-file-refresh",
            label: "刷新文件树",
            onSelect: onRefresh
          }
        ]);
      }}
      style={{ paddingLeft: `${22 + depth * 12}px` }}
      className={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs transition ${
        isSelected
          ? "bg-active font-semibold text-fg shadow-[inset_2px_0_0_var(--accent)]"
          : "text-fg-secondary hover:bg-hover hover:text-fg"
      }`}
    >
      <FileTypeIcon name={node.name} className="h-3.5 w-3.5" />
      <span className="truncate">{node.name}</span>
    </button>
  );
};

export interface FileTreePaneProps {
  onAttachFile?: (file: WorkspaceAttachmentSource) => Promise<void> | void;
}

export const FileTreePane: React.FC<FileTreePaneProps> = ({ onAttachFile }) => {
  const {
    workspaceTree,
    activeSessionId,
    executionMode,
    activeSessionSpaceStatus,
    wakingSessionSpace,
    wakeActiveSessionSpace,
    sessions,
    activeEphemeralSession,
    refreshWorkspaceTree,
    togglePanel,
    openFilePreview,
    addPendingAttachment,
    showToast,
    client
  } = useHarnessStore();
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<WorkspaceFilePreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewImgError, setPreviewImgError] = useState(false);
  const [markdownMode, setMarkdownMode] = useState<"preview" | "code">("preview");
  const [showHiddenFiles, setShowHiddenFiles] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const requestSeqRef = useRef(0);
  const ctxMenu = useOptionalContextMenu();
  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const previewSessionId = activeSession?.id ?? activeSessionId ?? undefined;
  const isDormantCloudSpace = Boolean(
    executionMode === "cloud" &&
      activeSessionId &&
      !isBotOrGroupSession(activeSession) &&
      activeSessionSpaceStatus === "stopped"
  );

  // 每次展开打开文件浏览器或切换 Worktree 会话时主动拉取最新目录树（云端休眠态跳过，避免误唤醒容器）
  useEffect(() => {
    requestSeqRef.current += 1;
    setPreviewPath(null);
    setPreviewResult(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setPreviewImgError(false);
    if (isDormantCloudSpace) return;
    void refreshWorkspaceTree();
  }, [refreshWorkspaceTree, activeSessionId, activeSession?.worktree?.path, isDormantCloudSpace]);

  const handleSelectFile = async (filePath: string) => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setPreviewPath(filePath);
    setPreviewResult(null);
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewImgError(false);
    setMarkdownMode("preview");
    try {
      const res = await loadWorkspaceFilePreview(client, {
        path: filePath,
        sessionId: previewSessionId,
        maxLines: 200,
        bypassCache: true
      });
      if (requestSeqRef.current !== seq) return;
      if (res) {
        setPreviewResult(res);
      } else {
        const baseName = filePath.split("/").filter(Boolean).pop() ?? filePath;
        setPreviewResult({
          path: filePath,
          name: baseName,
          kind: "unsupported",
          mimeType: "application/octet-stream",
          sizeBytes: 0,
          reason: "暂不支持预览此文件类型。"
        });
      }
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestSeqRef.current === seq) {
        setPreviewLoading(false);
      }
    }
  };

  const handleOpenExpandedModal = (targetPath: string) => {
    const useCurrentResult =
      previewResult && (previewResult.path === targetPath || targetPath === previewPath);
    openFilePreview({
      path: targetPath,
      name: useCurrentResult ? previewResult.name : undefined,
      mimeType: useCurrentResult ? previewResult.mimeType : undefined,
      sizeBytes: useCurrentResult ? previewResult.sizeBytes : undefined,
      sessionId: previewSessionId,
      ...(useCurrentResult ? { initialData: previewResult } : {})
    });
  };

  const closeInlinePreview = () => {
    requestSeqRef.current += 1;
    setPreviewPath(null);
    setPreviewResult(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setPreviewImgError(false);
  };

  /**
   * 将工作区文件加入当前会话的待发送附件：优先走 Composer 统一队列，独立挂载时回退直传。
   * @author ding.shichen
   */
  const handleAttachFile = async (file: WorkspaceAttachmentSource) => {
    if (onAttachFile) {
      try {
        await onAttachFile(file);
      } catch (err) {
        const displayName =
          file.name?.trim() || file.path.split(/[\\/]/).filter(Boolean).pop() || file.path;
        showToast(`上传失败：${displayName}（${formatUploadFailureReason(err)}）`);
      }
      return;
    }
    const originSessionId = useHarnessStore.getState().activeSessionId;
    const targetSessionId = previewSessionId ?? originSessionId ?? undefined;
    try {
      const payload = await prepareWorkspaceFileForUpload(client, file, {
        sessionId: targetSessionId
      });
      const ref = await client.uploadFile({
        ...payload,
        ...(targetSessionId ? { sessionId: targetSessionId } : {})
      });
      addPendingAttachment(ref, originSessionId);
    } catch (err) {
      const displayName =
        file.name?.trim() || file.path.split(/[\\/]/).filter(Boolean).pop() || file.path;
      showToast(`上传失败：${displayName}（${formatUploadFailureReason(err)}）`);
    }
  };

  const imageDataUrl = buildImagePreviewDataUrl(previewResult);
  const isMarkdownPreview =
    previewResult?.kind === "text" &&
    isMarkdownFilename(previewResult.name, previewResult.mimeType);
  const previewSizeLabel = formatPreviewFileSize(previewResult?.sizeBytes);
  const previewBaseName = previewPath
    ? previewResult?.name || previewPath.split(/[\\/]/).filter(Boolean).pop() || previewPath
    : "";
  const visibleTree = useMemo(
    () =>
      filterWorkspaceTreeNodes(workspaceTree, {
        showHidden: showHiddenFiles,
        query: filterQuery
      }),
    [workspaceTree, showHiddenFiles, filterQuery]
  );
  const isFiltering = filterQuery.trim().length > 0;

  return (
    <section
      aria-label="文件浏览"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "ft-bg-refresh",
            label: "刷新文件树",
            onSelect: () => {
              void refreshWorkspaceTree();
            }
          },
          {
            id: "ft-bg-close",
            label: "关闭文件浏览器",
            onSelect: () => togglePanel("files")
          }
        ]);
      }}
      className="flex h-full w-72 shrink-0 flex-col bg-sidebar border-r border-subtle"
    >
      <header
        className="flex h-10 items-center justify-between px-3 text-xs border-b border-subtle"
      >
        <span className="font-semibold">文件</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="file-tree-toggle-hidden-btn"
            aria-pressed={showHiddenFiles}
            title={showHiddenFiles ? "隐藏系统与点文件" : "显示隐藏文件"}
            aria-label={showHiddenFiles ? "隐藏系统与点文件" : "显示隐藏文件"}
            onClick={() => setShowHiddenFiles((v) => !v)}
            className={`rounded p-1 transition ${
              showHiddenFiles ? "bg-active text-fg" : "text-fg-secondary hover:bg-hover hover:text-fg"
            }`}
          >
            {showHiddenFiles ? (
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            title={isDormantCloudSpace ? "唤醒沙箱并加载文件" : "刷新文件树"}
            aria-label={isDormantCloudSpace ? "唤醒沙箱并加载文件" : "刷新文件树"}
            disabled={wakingSessionSpace}
            onClick={() => {
              if (isDormantCloudSpace) {
                void wakeActiveSessionSpace();
                return;
              }
              void refreshWorkspaceTree();
            }}
            className="rounded p-1 hover:bg-hover disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${wakingSessionSpace ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            title="关闭文件浏览"
            aria-label="关闭文件浏览"
            onClick={() => togglePanel("files")}
            className="rounded p-1 hover:bg-hover"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {!isDormantCloudSpace && workspaceTree.length > 0 && (
        <div className="border-b border-subtle px-2 py-1.5">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fg-muted"
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="file-tree-filter-input"
              aria-label="筛选工作区文件"
              placeholder="筛选文件名..."
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              className="w-full rounded-md border border-subtle bg-elevated py-1 pl-6 pr-6 text-[11px] text-fg outline-none transition placeholder:text-fg-muted focus:border-accent"
            />
            {filterQuery.length > 0 && (
              <button
                type="button"
                data-testid="file-tree-filter-clear"
                aria-label="清空文件筛选"
                title="清空筛选"
                onClick={() => setFilterQuery("")}
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="slim-scroll flex-1 overflow-y-auto p-1.5">
        {isDormantCloudSpace ? (
          <div
            data-testid="file-tree-dormant-state"
            className="flex flex-col items-center justify-center gap-2.5 px-3 py-8 text-center"
          >
            <div className="text-xs font-medium text-fg">沙箱已休眠</div>
            <div className="text-[11px] leading-relaxed text-fg-muted">
              查看工作区文件需要唤醒当前会话沙箱。
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="file-tree-wake-sandbox-btn"
              disabled={wakingSessionSpace}
              onClick={() => void wakeActiveSessionSpace()}
            >
              {wakingSessionSpace ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  <span>唤醒中…</span>
                </>
              ) : (
                <>
                  <Play className="h-3 w-3" aria-hidden="true" />
                  <span>唤醒并加载</span>
                </>
              )}
            </Button>
          </div>
        ) : workspaceTree.length === 0 ? (
          <div className="py-6 text-center text-xs text-fg-muted">
            工作区暂无文件。
          </div>
        ) : visibleTree.length === 0 ? (
          <div
            data-testid="file-tree-filtered-empty"
            className="flex flex-col items-center justify-center gap-2 px-3 py-6 text-center text-xs text-fg-muted"
          >
            <span>{isFiltering ? "未找到匹配的文件" : "暂无可见文件"}</span>
            {!isFiltering && !showHiddenFiles && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => setShowHiddenFiles(true)}
              >
                显示隐藏文件
              </Button>
            )}
          </div>
        ) : (
          visibleTree.map((node) => (
            <TreeNodeItem
              key={node.path}
              node={node}
              depth={0}
              selectedPath={previewPath}
              forceExpand={isFiltering}
              onSelectFile={(p) => void handleSelectFile(p)}
              onOpenFileModal={(p) => handleOpenExpandedModal(p)}
              onAttachFile={(file) => void handleAttachFile(file)}
              onRefresh={() => {
                void refreshWorkspaceTree();
              }}
            />
          ))
        )}
      </div>

      {previewPath && (
        <div
          data-testid="file-tree-preview-pane"
          data-preview-kind={
            previewLoading ? "loading" : previewError ? "error" : previewResult?.kind ?? "unknown"
          }
          className="flex h-56 flex-col border-t border-subtle bg-elevated"
        >
          <div className="flex items-center justify-between gap-1.5 border-b border-subtle px-2.5 py-1 text-[11px]">
            <span
              data-testid="file-tree-preview-filename"
              className="font-code min-w-0 flex-1 truncate font-medium text-fg"
              title={previewPath}
            >
              {previewBaseName}
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              {isMarkdownPreview && (
                <button
                  type="button"
                  aria-label={markdownMode === "preview" ? "查看源码" : "查看预览"}
                  title={markdownMode === "preview" ? "查看源码" : "查看预览"}
                  onClick={() =>
                    setMarkdownMode((mode) => (mode === "preview" ? "code" : "preview"))
                  }
                  className="rounded px-1.5 py-0.5 text-[10px] text-fg-secondary transition hover:bg-hover hover:text-fg"
                >
                  {markdownMode === "preview" ? "源码" : "预览"}
                </button>
              )}
              {previewResult?.mimeType !== "inode/directory" && (
                <button
                  type="button"
                  data-testid="file-tree-preview-attach-btn"
                  title="添加为附件"
                  aria-label="添加为附件"
                  onClick={() => {
                    const fallbackName =
                      previewPath.split(/[\\/]/).filter(Boolean).pop() ?? previewPath;
                    void handleAttachFile({
                      path: previewPath,
                      name: previewResult?.name || fallbackName
                    });
                  }}
                  className="rounded p-1 text-fg-secondary transition hover:bg-hover hover:text-fg"
                >
                  <Paperclip className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                data-testid="file-tree-preview-expand-btn"
                title="放大预览"
                aria-label="放大预览文件"
                onClick={() => handleOpenExpandedModal(previewPath)}
                className="rounded p-1 text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                <Maximize2 className="h-3 w-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                title="关闭文件预览"
                aria-label="关闭文件预览"
                onClick={closeInlinePreview}
                className="rounded p-1 text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          </div>

          {previewLoading ? (
            <div
              data-testid="file-tree-preview-loading"
              className="flex flex-1 flex-col items-center justify-center gap-1.5 text-[11px] text-fg-muted"
            >
              <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
              <span>正在加载预览...</span>
            </div>
          ) : previewError ? (
            <div
              data-testid="file-tree-preview-error"
              className="flex flex-1 flex-col items-center justify-center gap-2 px-3 text-center text-[11px] text-danger"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="break-words">{previewError}</span>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => void handleSelectFile(previewPath)}
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>重试</span>
              </Button>
            </div>
          ) : previewResult?.kind === "image" ? (
            imageDataUrl && !previewImgError ? (
              <div className="flex flex-1 items-center justify-center overflow-hidden bg-sidebar p-2.5">
                <button
                  type="button"
                  data-testid="file-tree-preview-image-frame"
                  aria-label={`放大查看图片 ${previewResult.name}`}
                  title="点击放大查看"
                  onClick={() => handleOpenExpandedModal(previewPath)}
                  className="image-checkerboard flex max-h-full max-w-full cursor-pointer items-center justify-center rounded-lg border border-subtle p-1 transition hover:border-accent"
                >
                  <img
                    data-testid="file-tree-preview-image"
                    src={imageDataUrl}
                    alt={previewResult.name}
                    onError={() => setPreviewImgError(true)}
                    className="max-h-36 max-w-full rounded object-contain"
                  />
                </button>
              </div>
            ) : (
              <div
                data-testid="file-tree-preview-image-error"
                className="flex flex-1 flex-col items-center justify-center gap-2 px-3 text-center text-[11px] text-fg-secondary"
              >
                <AlertCircle className="h-4 w-4 text-danger" aria-hidden="true" />
                <div className="space-y-0.5">
                  <div className="font-medium text-fg">图片预览失败</div>
                  <div className="text-fg-muted">图片内容无法加载或解码。</div>
                </div>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void handleSelectFile(previewPath)}
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>重试</span>
                </Button>
              </div>
            )
          ) : previewResult?.kind === "spreadsheet" && previewResult.spreadsheet ? (
            <SpreadsheetPreview
              data={previewResult.spreadsheet}
              compact
              className="rounded-none border-0"
            />
          ) : previewResult?.kind === "text" ? (
            isMarkdownPreview && markdownMode === "preview" ? (
              <div
                data-testid="file-tree-preview-markdown"
                className="slim-scroll flex-1 overflow-auto p-2.5 text-xs leading-relaxed text-fg"
              >
                <MarkdownContent content={previewResult.textContent ?? ""} />
              </div>
            ) : (
              <pre
                data-testid="file-tree-preview-text"
                className="font-code slim-scroll flex-1 overflow-auto p-2.5 text-[11px] leading-relaxed text-fg"
              >
                {previewResult.textContent ?? ""}
              </pre>
            )
          ) : (
            <div
              data-testid="file-tree-preview-unsupported"
              className="flex flex-1 flex-col items-center justify-center gap-2 px-3 text-center"
            >
              <FileText className="h-5 w-5 text-fg-muted" aria-hidden="true" />
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-fg">暂不支持预览</div>
                <div className="text-[11px] text-fg-secondary">
                  {previewResult?.reason || "暂不支持预览此文件类型。"}
                </div>
                {previewSizeLabel && (
                  <div className="text-[10px] text-fg-muted">{previewSizeLabel}</div>
                )}
              </div>
              <button
                type="button"
                aria-label="复制文件路径"
                onClick={() => void copyTextToClipboard(previewPath, showToast, "已复制文件路径")}
                className="inline-flex items-center gap-1 rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                <Copy className="h-3 w-3" aria-hidden="true" />
                <span>复制路径</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
