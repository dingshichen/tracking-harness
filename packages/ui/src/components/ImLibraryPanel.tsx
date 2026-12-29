import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code,
  Copy,
  Download,
  Eye,
  Filter,
  Forward,
  GitCompare,
  Link2,
  ListTodo,
  Loader2,
  MessageSquare,
  RotateCcw
} from "lucide-react";
import {
  isMarkdownFilename,
  type DeliverableAcceptanceStatus,
  type SessionLibraryCategory,
  type SessionSummary,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type ForwardArtifactSource
} from "../store/useHarnessStore.js";
import { enhanceArtifactSrcDoc } from "../utils/artifact-preview.js";
import { buildArtifactExportFileName } from "../utils/artifact-export.js";
import {
  buildImagePreviewDataUrl,
  downloadWorkspaceOrChatFile,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import {
  buildLibraryVersionChains,
  buildStoreZipBytes,
  computeSimpleLineDiff,
  filterLibraryVersionChains,
  formatAcceptanceStatusLabel,
  formatLibraryCategoryLabel,
  isAdminUserRole,
  readLibraryAcceptanceMap,
  writeLibraryAcceptanceMap,
  type LibraryFilterState,
  type LibraryVersionChain,
  type LibraryVersionItem
} from "../utils/library-provenance.js";
import {
  getLocalAttachmentMediaPreview,
  subscribeLocalMediaPreview
} from "../utils/local-media-preview-cache.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { CodeBlock, MarkdownContent, renderHighlightedPlainText } from "./MarkdownContent.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton
} from "./PaneExpandControls.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

function formatCreatedTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface ImLibraryPanelProps {
  activeSession: SessionSummary;
  isExpanded: boolean;
  onOpenForward: (
    key: string,
    source: ForwardArtifactSource,
    buttonEl: HTMLElement
  ) => void;
}

/**
 * Bot 与群聊右侧「资料库」完整管理视图：
 * - 同名产物自动串联为版本链，标注最新版本与已验收版本；
 * - 展示来源任务、执行轮次、Bot、创建时间与项目相对上下文，彻底脱敏沙箱内部路径；
 * - 仅管理员可展开查看原始调试路径；
 * - 支持预览、下载、版本对比、批量 ZIP 打包、多维筛选，以及直接定位来源任务与对话消息。
 *
 * @author ding.shichen
 */
export const ImLibraryPanel: React.FC<ImLibraryPanelProps> = ({
  activeSession,
  isExpanded,
  onOpenForward
}) => {
  const artifacts = useHarnessStore((s) => s.artifacts);
  const sessionLibraryFiles = useHarnessStore((s) => s.sessionLibraryFiles);
  const sessionLibrarySessionId = useHarnessStore((s) => s.sessionLibrarySessionId);
  const sessionTickets = useHarnessStore((s) => s.sessionTickets);
  const bots = useHarnessStore((s) => s.bots);
  const projects = useHarnessStore((s) => s.projects);
  const messages = useHarnessStore((s) => s.messages);
  const currentUser = useHarnessStore((s) => s.currentUser);
  const orgRole = useHarnessStore((s) => s.orgRole);
  const imLibraryPreviewArtifactId = useHarnessStore((s) => s.imLibraryPreviewArtifactId);
  const imLibraryPreviewFile = useHarnessStore((s) => s.imLibraryPreviewFile);
  const openImLibraryArtifact = useHarnessStore((s) => s.openImLibraryArtifact);
  const openImLibraryFile = useHarnessStore((s) => s.openImLibraryFile);
  const setImRightPanelTab = useHarnessStore((s) => s.setImRightPanelTab);
  const openTicketDetail = useHarnessStore((s) => s.openTicketDetail);
  const highlightMessageTemporarily = useHarnessStore((s) => s.highlightMessageTemporarily);
  const client = useHarnessStore((s) => s.client);
  const theme = useHarnessStore((s) => s.theme);
  const activeSearchHighlightQuery = useHarnessStore((s) => s.activeSearchHighlightQuery);
  const showToast = useHarnessStore((s) => s.showToast);

  const [acceptanceById, setAcceptanceById] = useState<
    Record<string, DeliverableAcceptanceStatus>
  >(() => readLibraryAcceptanceMap(activeSession.id));
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState<LibraryFilterState>({
    taskId: "all",
    botId: "all",
    category: "all",
    acceptance: "all"
  });
  const [expandedChains, setExpandedChains] = useState<Record<string, boolean>>({});
  const [bundleMode, setBundleMode] = useState(false);
  const [selectedChainKeys, setSelectedChainKeys] = useState<Record<string, boolean>>({});
  const [bundling, setBundling] = useState(false);

  const [previewTab, setPreviewTab] = useState<"preview" | "code" | "diff">("preview");
  const [compareVersionId, setCompareVersionId] = useState<string | null>(null);
  const [compareTextById, setCompareTextById] = useState<Record<string, string>>({});
  const [previewCopied, setPreviewCopied] = useState(false);
  const [filePreview, setFilePreview] = useState<WorkspaceFilePreviewResult | null>(null);
  const [localMediaTick, setLocalMediaTick] = useState(0);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileImgFailed, setFileImgFailed] = useState(false);
  const [fileReloadState, setFileReloadState] = useState<{ key: string; nonce: number } | null>(
    null
  );

  useEffect(() => {
    return subscribeLocalMediaPreview(() => setLocalMediaTick((n) => n + 1));
  }, []);

  useEffect(() => {
    setAcceptanceById(readLibraryAcceptanceMap(activeSession.id));
    setFilter({ taskId: "all", botId: "all", category: "all", acceptance: "all" });
    setBundleMode(false);
    setSelectedChainKeys({});
    setCompareVersionId(null);
    setPreviewTab("preview");
  }, [activeSession.id]);

  useEffect(() => {
    setPreviewTab("preview");
    setPreviewCopied(false);
    setCompareVersionId(null);
  }, [imLibraryPreviewArtifactId, imLibraryPreviewFile, activeSession.id]);

  const isAdmin = isAdminUserRole(currentUser?.platformRole) || isAdminUserRole(orgRole);
  const projectName = useMemo(() => {
    if (activeSession.projectId) {
      const matched = projects.find((p) => p.id === activeSession.projectId);
      if (matched?.name?.trim()) return matched.name.trim();
    }
    return activeSession.title?.trim() || undefined;
  }, [activeSession.projectId, activeSession.title, projects]);

  const filesForActiveSession = useMemo(
    () =>
      sessionLibrarySessionId === null || sessionLibrarySessionId === activeSession.id
        ? sessionLibraryFiles
        : [],
    [activeSession.id, sessionLibraryFiles, sessionLibrarySessionId]
  );

  const versionChains = useMemo(
    () =>
      buildLibraryVersionChains({
        artifacts,
        files: filesForActiveSession,
        tickets: sessionTickets,
        bots,
        messages,
        projectName,
        defaultBotId: activeSession.botId,
        acceptanceById
      }),
    [
      acceptanceById,
      activeSession.botId,
      artifacts,
      bots,
      filesForActiveSession,
      messages,
      projectName,
      sessionTickets
    ]
  );

  const filteredChains = useMemo(
    () => filterLibraryVersionChains(versionChains, filter),
    [filter, versionChains]
  );

  const availableTaskOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const chain of versionChains) {
      for (const v of chain.versions) {
        if (v.sourceTask) {
          map.set(v.sourceTask.ticketId, v.sourceTask.title);
        }
      }
    }
    return Array.from(map.entries()).map(([id, title]) => ({ id, title }));
  }, [versionChains]);

  const availableBotOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const chain of versionChains) {
      for (const v of chain.versions) {
        if (v.sourceBotId && v.sourceBotName) {
          map.set(v.sourceBotId, v.sourceBotName);
        }
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [versionChains]);

  const activeFilterCount =
    (filter.taskId !== "all" ? 1 : 0) +
    (filter.botId !== "all" ? 1 : 0) +
    (filter.category !== "all" ? 1 : 0) +
    (filter.acceptance !== "all" ? 1 : 0);

  const previewArtifact = imLibraryPreviewArtifactId
    ? artifacts.find((a) => a.artifactId === imLibraryPreviewArtifactId) ?? null
    : null;
  const previewFileTarget = !previewArtifact ? imLibraryPreviewFile : null;

  const activePreviewContext = useMemo<{
    chain: LibraryVersionChain;
    item: LibraryVersionItem;
  } | null>(() => {
    if (previewArtifact) {
      for (const chain of versionChains) {
        const hit = chain.versions.find(
          (v) => v.artifact?.artifactId === previewArtifact.artifactId
        );
        if (hit) return { chain, item: hit };
      }
    }
    if (previewFileTarget) {
      for (const chain of versionChains) {
        const hit = chain.versions.find(
          (v) => v.file && v.file.path === previewFileTarget.path
        );
        if (hit) return { chain, item: hit };
      }
    }
    return null;
  }, [previewArtifact, previewFileTarget, versionChains]);

  const defaultCompareTarget = useMemo(() => {
    if (!activePreviewContext || activePreviewContext.chain.versions.length < 2) return null;
    const versions = activePreviewContext.chain.versions;
    const curIdx = versions.findIndex((v) => v.id === activePreviewContext.item.id);
    if (curIdx > 0) return versions[curIdx - 1]!;
    return versions[versions.length - 1] !== activePreviewContext.item
      ? versions[versions.length - 1]!
      : null;
  }, [activePreviewContext]);

  const selectedCompareItem = useMemo(() => {
    if (!activePreviewContext) return null;
    if (compareVersionId) {
      const matched = activePreviewContext.chain.versions.find((v) => v.id === compareVersionId);
      if (matched && matched.id !== activePreviewContext.item.id) return matched;
    }
    return defaultCompareTarget;
  }, [activePreviewContext, compareVersionId, defaultCompareTarget]);

  useEffect(() => {
    if (!previewFileTarget) {
      setFilePreview(null);
      setFileLoading(false);
      setFileError(null);
      setFileImgFailed(false);
      return;
    }
    let cancelled = false;
    const isRetry = Boolean(
      fileReloadState && fileReloadState.key === previewFileTarget.path && fileReloadState.nonce > 0
    );
    const initial = isRetry ? null : (previewFileTarget.initialData ?? null);
    setFileImgFailed(false);
    setFileError(null);
    setPreviewCopied(false);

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

    const effectiveSessionId = previewFileTarget.sessionId ?? activeSession.id;
    void loadWorkspaceFilePreview(client, {
      path: previewFileTarget.path,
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
          setFilePreview({
            path: previewFileTarget.path,
            name: previewFileTarget.name ?? "文件",
            kind: "unsupported",
            mimeType: previewFileTarget.mimeType ?? "application/octet-stream",
            sizeBytes: previewFileTarget.sizeBytes ?? 0,
            reason: "暂不支持预览此文件类型。"
          });
        }
      })
      .catch((err) => {
        if (cancelled || initial) return;
        setFileError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeSession.id, client, fileReloadState, previewFileTarget]);

  // 进入版本比较模式且对比对象是文件时按需加载其文本内容
  useEffect(() => {
    if (previewTab !== "diff" || !selectedCompareItem || selectedCompareItem.kind !== "file") {
      return;
    }
    if (compareTextById[selectedCompareItem.id] !== undefined) return;
    const targetFile = selectedCompareItem.file;
    if (!targetFile) return;
    let cancelled = false;
    void loadWorkspaceFilePreview(client, {
      path: targetFile.path,
      sessionId: activeSession.id,
      maxLines: 1000
    })
      .then((res) => {
        if (cancelled) return;
        const text = res?.kind === "text" ? (res.textContent ?? "") : "";
        setCompareTextById((prev) => ({ ...prev, [selectedCompareItem.id]: text }));
      })
      .catch(() => {
        if (!cancelled) {
          setCompareTextById((prev) => ({ ...prev, [selectedCompareItem.id]: "" }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession.id, client, compareTextById, previewTab, selectedCompareItem]);

  const toggleAcceptance = (item: LibraryVersionItem) => {
    const nextStatus: DeliverableAcceptanceStatus =
      item.acceptanceStatus === "accepted" ? "pending" : "accepted";
    setAcceptanceById((prev) => {
      const next = { ...prev, [item.id]: nextStatus };
      writeLibraryAcceptanceMap(activeSession.id, next);
      return next;
    });
    showToast(nextStatus === "accepted" ? `已验收「${item.title}」v${item.version}` : "已取消验收标记");
  };

  const openVersionItem = (item: LibraryVersionItem, startCompareWith?: LibraryVersionItem) => {
    if (item.kind === "artifact" && item.artifact) {
      openImLibraryArtifact(item.artifact.artifactId);
    } else if (item.kind === "file" && item.file) {
      openImLibraryFile({
        path: item.file.path,
        name: item.file.name,
        sessionId: activeSession.id,
        mimeType: item.file.mimeType,
        sizeBytes: item.file.sizeBytes
      });
    }
    if (startCompareWith) {
      window.setTimeout(() => {
        setCompareVersionId(startCompareWith.id);
        setPreviewTab("diff");
      }, 0);
    }
  };

  const handleLocateSourceTask = (item: LibraryVersionItem) => {
    if (!item.sourceTask) {
      showToast("该产物暂无关联的来源任务");
      return;
    }
    setImRightPanelTab("tasks");
    void openTicketDetail(item.sourceTask.botId, item.sourceTask.ticketId);
  };

  const handleLocateSourceMessage = (item: LibraryVersionItem) => {
    if (!item.sourceMessageId) {
      showToast("未找到该产物对应的消息位置");
      return;
    }
    highlightMessageTemporarily(item.sourceMessageId);
    const el = document.querySelector<HTMLElement>(
      `[data-message-id="${item.sourceMessageId}"]`
    );
    el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    showToast("已定位至来源对话消息");
  };

  const handleCopyRelativePath = async (item: LibraryVersionItem) => {
    await copyTextToClipboard(
      item.sanitizedPath.relativePath,
      showToast,
      "已复制项目相对路径"
    );
  };

  const handleDownloadVersion = async (item: LibraryVersionItem) => {
    if (item.kind === "artifact" && item.artifact) {
      const fileName = buildArtifactExportFileName(item.artifact);
      const blob = new Blob([item.artifact.content], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.click();
      URL.revokeObjectURL(url);
      return;
    }
    if (item.kind === "file" && item.file) {
      try {
        await downloadWorkspaceOrChatFile(client, {
          path: item.file.path,
          name: item.sanitizedPath.fileName,
          mimeType: item.file.mimeType,
          sessionId: activeSession.id,
          preview:
            previewFileTarget && previewFileTarget.path === item.file.path ? filePreview : null
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : "下载失败");
      }
    }
  };

  const handleBatchBundleExport = async (chainsToPack: readonly LibraryVersionChain[]) => {
    if (bundling || chainsToPack.length === 0) return;
    setBundling(true);
    try {
      const entries: Array<{ name: string; data: Uint8Array | string }> = [];
      const usedNames = new Set<string>();
      const manifestItems: Array<Record<string, unknown>> = [];

      const reserveName = (rawName: string): string => {
        const clean = rawName.replace(/^\/+/, "") || "artifact.txt";
        if (!usedNames.has(clean)) {
          usedNames.add(clean);
          return clean;
        }
        const dot = clean.lastIndexOf(".");
        const stem = dot > 0 ? clean.slice(0, dot) : clean;
        const ext = dot > 0 ? clean.slice(dot) : "";
        let idx = 2;
        while (usedNames.has(`${stem}-${idx}${ext}`)) idx += 1;
        const candidate = `${stem}-${idx}${ext}`;
        usedNames.add(candidate);
        return candidate;
      };

      for (const chain of chainsToPack) {
        const target = chain.acceptedVersion ?? chain.latest;
        const entryPath = reserveName(target.sanitizedPath.relativePath || target.fileName);
        if (target.kind === "artifact" && target.artifact) {
          entries.push({ name: entryPath, data: target.artifact.content });
        } else if (target.kind === "file" && target.file) {
          try {
            const rawRes = await client.call("workspace.readFile", {
              path: target.file.path,
              sessionId: activeSession.id,
              encoding: "base64"
            });
            if (typeof rawRes?.contentBase64 === "string") {
              entries.push({ name: entryPath, data: decodeBase64ToBytes(rawRes.contentBase64) });
            } else {
              entries.push({ name: entryPath, data: "" });
            }
          } catch {
            entries.push({ name: entryPath, data: "" });
          }
        }
        manifestItems.push({
          title: target.title,
          relativePath: target.sanitizedPath.relativePath,
          version: `v${target.version}`,
          runIndex: target.runIndex,
          acceptanceStatus: target.acceptanceStatus,
          sourceTask: target.sourceTask?.title ?? null,
          sourceBot: target.sourceBotName ?? null,
          createdAt: target.createdAt
        });
      }

      entries.push({
        name: "manifest.json",
        data: JSON.stringify(
          {
            project: projectName ?? activeSession.title,
            exportedAt: new Date().toISOString(),
            count: manifestItems.length,
            items: manifestItems
          },
          null,
          2
        )
      });

      const zipBytes = buildStoreZipBytes(entries);
      const blob = new Blob([zipBytes as unknown as BlobPart], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `library-bundle-${chainsToPack.length}.zip`;
      link.click();
      URL.revokeObjectURL(url);
      setBundleMode(false);
      setSelectedChainKeys({});
      showToast(`已打包导出 ${chainsToPack.length} 项产物`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "批量打包失败");
    } finally {
      setBundling(false);
    }
  };

  const renderVersionMetaAndActions = (ctx: {
    chain: LibraryVersionChain;
    item: LibraryVersionItem;
  }) => {
    const { chain, item } = ctx;
    const isAccepted = item.acceptanceStatus === "accepted";
    return (
      <div
        data-testid="im-library-preview-provenance"
        className="space-y-1.5 rounded-xl border border-subtle bg-elevated p-2 text-[11px]"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1">
            <span className="rounded bg-sidebar px-1.5 py-0.5 font-medium text-fg">
              v{item.version}
            </span>
            <span className="rounded bg-sidebar px-1.5 py-0.5 text-fg-secondary">
              第 {item.runIndex} 轮
            </span>
            {item.isLatest && (
              <span className="rounded-full bg-status-accent-bg px-1.5 py-0.5 text-[10px] font-medium text-status-accent-fg">
                最新
              </span>
            )}
            <span
              data-testid="im-library-preview-acceptance-badge"
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                isAccepted
                  ? "bg-status-success-bg text-status-success-fg"
                  : "bg-status-neutral-bg text-fg-secondary"
              }`}
            >
              {formatAcceptanceStatusLabel(item.acceptanceStatus)}
            </span>
          </div>
          <span className="text-[10.5px] text-fg-muted">{formatCreatedTime(item.createdAt)}</span>
        </div>

        <div
          data-testid="im-library-preview-context"
          className="truncate text-fg-secondary"
          title={item.contextLabel}
        >
          {item.contextLabel}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <button
            type="button"
            data-testid="im-library-preview-accept-btn"
            onClick={() => toggleAcceptance(item)}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] transition ${
              isAccepted
                ? "border-strong bg-status-success-bg text-status-success-fg"
                : "border-subtle bg-sidebar text-fg-secondary hover:bg-hover hover:text-fg"
            }`}
          >
            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            <span>{isAccepted ? "取消验收" : "标记已验收"}</span>
          </button>
          <button
            type="button"
            data-testid="im-library-preview-copy-path-btn"
            onClick={() => void handleCopyRelativePath(item)}
            className="inline-flex items-center gap-1 rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[10.5px] text-fg-secondary transition hover:bg-hover hover:text-fg"
          >
            <Link2 className="h-3 w-3" aria-hidden="true" />
            <span>复制路径</span>
          </button>
          {item.sourceTask && (
            <button
              type="button"
              data-testid="im-library-preview-locate-task-btn"
              onClick={() => handleLocateSourceTask(item)}
              className="inline-flex items-center gap-1 rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[10.5px] text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <ListTodo className="h-3 w-3" aria-hidden="true" />
              <span>定位任务</span>
            </button>
          )}
          {item.sourceMessageId && (
            <button
              type="button"
              data-testid="im-library-preview-locate-msg-btn"
              onClick={() => handleLocateSourceMessage(item)}
              className="inline-flex items-center gap-1 rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[10.5px] text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <MessageSquare className="h-3 w-3" aria-hidden="true" />
              <span>定位对话</span>
            </button>
          )}
        </div>

        {chain.versions.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-subtle pt-1.5">
            <span className="text-[10.5px] text-fg-muted">版本链：</span>
            {chain.versions.map((v) => {
              const isCurrent = v.id === item.id;
              return (
                <button
                  key={v.id}
                  type="button"
                  data-testid={`im-library-version-switch-${v.version}`}
                  onClick={() => openVersionItem(v)}
                  className={`rounded-md border px-1.5 py-0.5 text-[10.5px] transition ${
                    isCurrent
                      ? "border-accent bg-accent-soft font-medium text-accent"
                      : "border-subtle bg-sidebar text-fg-secondary hover:bg-hover hover:text-fg"
                  }`}
                >
                  v{v.version}
                  {v.acceptanceStatus === "accepted" ? " ✓" : ""}
                </button>
              );
            })}
            <button
              type="button"
              data-testid="im-library-compare-toggle-btn"
              aria-pressed={previewTab === "diff"}
              onClick={() =>
                setPreviewTab((cur) => (cur === "diff" ? "preview" : "diff"))
              }
              className={`ml-auto inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] transition ${
                previewTab === "diff"
                  ? "border-accent bg-accent-soft font-medium text-accent"
                  : "border-subtle bg-sidebar text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <GitCompare className="h-3 w-3" aria-hidden="true" />
              <span>版本对比</span>
            </button>
          </div>
        )}

        {isAdmin && item.sanitizedPath.isInternalPath && (
          <details
            data-testid="im-library-admin-debug-path"
            className="rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[10.5px] text-fg-muted"
          >
            <summary className="cursor-pointer font-medium text-fg-secondary">
              调试路径（仅管理员可见）
            </summary>
            <div className="font-code mt-1 break-all text-fg-muted">
              {item.sanitizedPath.internalPath}
            </div>
          </details>
        )}
      </div>
    );
  };

  const renderDiffView = (currentText: string) => {
    if (!activePreviewContext || !selectedCompareItem) {
      return (
        <div className="rounded-xl border border-subtle bg-elevated p-4 text-center text-xs text-fg-muted">
          暂无可对比的历史版本
        </div>
      );
    }
    const compareText =
      selectedCompareItem.kind === "artifact" && selectedCompareItem.artifact
        ? selectedCompareItem.artifact.content
        : (compareTextById[selectedCompareItem.id] ?? "");
    const rows = computeSimpleLineDiff(compareText, currentText);
    const additions = rows.filter((r) => r.kind === "add").length;
    const deletions = rows.filter((r) => r.kind === "del").length;
    const otherVersions = activePreviewContext.chain.versions.filter(
      (v) => v.id !== activePreviewContext.item.id
    );

    return (
      <div data-testid="im-library-version-diff" className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-subtle bg-elevated px-2.5 py-1.5 text-[11px]">
          <div className="flex items-center gap-1.5">
            <span className="text-fg-muted">对比基准：</span>
            <select
              aria-label="选择对比版本"
              data-testid="im-library-diff-base-select"
              value={selectedCompareItem.id}
              onChange={(e) => setCompareVersionId(e.target.value)}
              className="rounded border border-subtle bg-sidebar px-1.5 py-0.5 text-[11px] text-fg outline-none"
            >
              {otherVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version}（第 {v.runIndex} 轮）
                </option>
              ))}
            </select>
            <span className="text-fg-muted">→ v{activePreviewContext.item.version}</span>
          </div>
          <div className="font-code flex items-center gap-2 text-[10.5px]">
            <span className="text-diff-add-fg">+{additions}</span>
            <span className="text-diff-del-fg">-{deletions}</span>
          </div>
        </div>
        <div className="slim-scroll flex-1 overflow-auto rounded-lg border border-subtle bg-canvas p-2 font-code text-[11px] leading-relaxed">
          {rows.map((row, idx) => (
            <div
              key={idx}
              className={`whitespace-pre-wrap break-words px-1.5 ${
                row.kind === "add"
                  ? "bg-diff-add-bg text-diff-add-fg"
                  : row.kind === "del"
                    ? "bg-diff-del-bg text-diff-del-fg"
                    : "text-fg-secondary"
              }`}
            >
              <span className="mr-2 inline-block w-3 select-none opacity-70">
                {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
              </span>
              {row.text}
            </div>
          ))}
        </div>
      </div>
    );
  };

  if (previewArtifact) {
    const canTogglePreviewCode =
      previewArtifact.kind !== "code" && previewArtifact.kind !== "json";
    return (
      <div
        data-testid="im-right-panel-library"
        className="flex h-full min-h-0 flex-col"
      >
        <div
          data-testid="im-library-artifact-preview"
          className="flex min-h-0 flex-1 flex-col gap-2"
        >
          <div
            data-tauri-drag-region={isExpanded ? true : undefined}
            className={`flex shrink-0 items-center gap-1 border-b border-subtle ${
              isExpanded ? "h-9 pb-2" : "pb-2"
            }`}
          >
            <ExpandedPaneLeftSidebarButton pane="im-library" />
            <button
              type="button"
              data-testid="im-library-preview-back-btn"
              aria-label="返回资料库"
              onClick={() => openImLibraryArtifact(null)}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span
              data-testid="im-library-preview-title"
              title={previewArtifact.title}
              className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
            >
              {previewArtifact.title}
            </span>
            {canTogglePreviewCode && (
              <div className="flex shrink-0 items-center rounded-lg bg-hover p-0.5 text-[11px]">
                <button
                  type="button"
                  aria-label="预览"
                  aria-pressed={previewTab === "preview"}
                  onClick={() => setPreviewTab("preview")}
                  className={`rounded-md px-1.5 py-0.5 transition ${
                    previewTab === "preview"
                      ? "bg-elevated text-fg"
                      : "text-fg-secondary hover:text-fg"
                  }`}
                >
                  <Eye className="h-3 w-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="源码"
                  aria-pressed={previewTab === "code"}
                  onClick={() => setPreviewTab("code")}
                  className={`rounded-md px-1.5 py-0.5 transition ${
                    previewTab === "code"
                      ? "bg-elevated text-fg"
                      : "text-fg-secondary hover:text-fg"
                  }`}
                >
                  <Code className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            )}
            <button
              type="button"
              aria-label="复制内容"
              onClick={() => {
                void copyTextToClipboard(previewArtifact.content, showToast);
                setPreviewCopied(true);
                window.setTimeout(() => setPreviewCopied(false), 1500);
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              {previewCopied ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-label="导出"
              onClick={() => {
                if (activePreviewContext) {
                  void handleDownloadVersion(activePreviewContext.item);
                }
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="im-library-preview-forward-btn"
              aria-label="转发"
              title="转发"
              onClick={(e) =>
                onOpenForward(
                  `preview-artifact:${previewArtifact.artifactId}`,
                  {
                    kind: "artifact",
                    artifact: previewArtifact,
                    sourceSessionId: activeSession.id
                  },
                  e.currentTarget
                )
              }
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <Forward className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <PaneExpandToggleButton pane="im-library" />
            <ExpandedPaneWindowControls pane="im-library" />
          </div>

          {activePreviewContext && renderVersionMetaAndActions(activePreviewContext)}

          <div
            data-testid="im-library-artifact-preview-body"
            className="slim-scroll flex min-h-0 flex-1 flex-col overflow-auto"
          >
            {previewTab === "diff" ? (
              renderDiffView(previewArtifact.content)
            ) : canTogglePreviewCode && previewTab === "code" ? (
              <pre className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                {renderHighlightedPlainText(
                  previewArtifact.content,
                  activeSearchHighlightQuery,
                  "im-artifact-code"
                )}
              </pre>
            ) : previewArtifact.kind === "html" || previewArtifact.kind === "svg" ? (
              <iframe
                title={previewArtifact.title}
                sandbox="allow-scripts"
                srcDoc={enhanceArtifactSrcDoc(
                  previewArtifact.content,
                  previewArtifact.kind,
                  theme
                )}
                className="min-h-[360px] w-full flex-1 rounded-lg border border-subtle bg-canvas"
                style={{ colorScheme: theme }}
              />
            ) : previewArtifact.kind === "code" ||
              previewArtifact.kind === "json" ||
              previewArtifact.kind === "react" ||
              previewArtifact.kind === "chart" ? (
              <CodeBlock
                code={previewArtifact.content}
                language={
                  previewArtifact.language ||
                  (previewArtifact.kind === "react"
                    ? "tsx"
                    : previewArtifact.kind === "chart"
                      ? "json"
                      : previewArtifact.kind)
                }
                highlightQuery={activeSearchHighlightQuery}
              />
            ) : (
              <article className="font-editorial min-w-0 break-words leading-6 text-fg text-artifact-prose">
                <MarkdownContent
                  content={previewArtifact.content}
                  highlightQuery={activeSearchHighlightQuery}
                />
              </article>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (previewFileTarget) {
    const previewFileDisplayName =
      previewFileTarget.name ||
      filePreview?.name ||
      activePreviewContext?.item.fileName ||
      "文件";
    const previewFileMime = filePreview?.mimeType || previewFileTarget.mimeType;
    const isPreviewFileMarkdown =
      filePreview?.kind === "text" &&
      isMarkdownFilename(previewFileDisplayName, previewFileMime);
    const isPreviewFileHtmlOrSvg =
      filePreview?.kind === "text" &&
      (/\.(?:html?|xhtml|svg)$/i.test(previewFileDisplayName) ||
        previewFileMime === "text/html" ||
        previewFileMime === "image/svg+xml");
    const canToggleFilePreviewMode = isPreviewFileMarkdown || isPreviewFileHtmlOrSvg;
    const previewFileLocalMedia =
      localMediaTick >= 0
        ? getLocalAttachmentMediaPreview({ path: previewFileTarget.path })
        : null;
    const previewFileLocalVideoUrl =
      previewFileLocalMedia?.kind === "video" ? previewFileLocalMedia.videoUrl : undefined;
    const previewFileLocalVideoPoster =
      previewFileLocalMedia?.kind === "video" ? previewFileLocalMedia.thumbnailUrl : undefined;
    const previewFileImageDataUrl = buildImagePreviewDataUrl(filePreview);

    return (
      <div
        data-testid="im-right-panel-library"
        className="flex h-full min-h-0 flex-col"
      >
        <div
          data-testid="im-library-file-preview"
          data-preview-kind={
            fileLoading
              ? "loading"
              : fileError
                ? "error"
                : (filePreview?.kind ?? "unknown")
          }
          className="flex min-h-0 flex-1 flex-col gap-2"
        >
          <div
            data-tauri-drag-region={isExpanded ? true : undefined}
            className={`flex shrink-0 items-center gap-1 border-b border-subtle ${
              isExpanded ? "h-9 pb-2" : "pb-2"
            }`}
          >
            <ExpandedPaneLeftSidebarButton pane="im-library" />
            <button
              type="button"
              data-testid="im-library-preview-back-btn"
              aria-label="返回资料库"
              onClick={() => openImLibraryFile(null)}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span
              data-testid="im-library-preview-title"
              title={previewFileDisplayName}
              className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
            >
              {previewFileDisplayName}
            </span>
            {canToggleFilePreviewMode && (
              <div className="flex shrink-0 items-center rounded-lg bg-hover p-0.5 text-[11px]">
                <button
                  type="button"
                  aria-label="预览"
                  aria-pressed={previewTab === "preview"}
                  onClick={() => setPreviewTab("preview")}
                  className={`rounded-md px-1.5 py-0.5 transition ${
                    previewTab === "preview"
                      ? "bg-elevated text-fg"
                      : "text-fg-secondary hover:text-fg"
                  }`}
                >
                  <Eye className="h-3 w-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="源码"
                  aria-pressed={previewTab === "code"}
                  onClick={() => setPreviewTab("code")}
                  className={`rounded-md px-1.5 py-0.5 transition ${
                    previewTab === "code"
                      ? "bg-elevated text-fg"
                      : "text-fg-secondary hover:text-fg"
                  }`}
                >
                  <Code className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            )}
            {filePreview?.kind === "text" && typeof filePreview.textContent === "string" && (
              <button
                type="button"
                aria-label="复制内容"
                onClick={() => {
                  void copyTextToClipboard(filePreview.textContent ?? "", showToast);
                  setPreviewCopied(true);
                  window.setTimeout(() => setPreviewCopied(false), 1500);
                }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                {previewCopied ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            )}
            <button
              type="button"
              aria-label="下载"
              title="下载"
              onClick={() => {
                if (activePreviewContext) {
                  void handleDownloadVersion(activePreviewContext.item);
                } else {
                  void downloadWorkspaceOrChatFile(client, {
                    path: previewFileTarget.path,
                    name: previewFileDisplayName,
                    mimeType: previewFileMime,
                    sessionId: previewFileTarget.sessionId ?? activeSession.id,
                    preview: filePreview
                  }).catch((err) => showToast(err instanceof Error ? err.message : "下载失败"));
                }
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="im-library-preview-forward-btn"
              aria-label="转发"
              title="转发"
              onClick={(e) =>
                onOpenForward(
                  `preview-file:${previewFileTarget.path}`,
                  {
                    kind: "file",
                    path: previewFileTarget.path,
                    name: previewFileDisplayName,
                    mimeType: previewFileMime,
                    sizeBytes: filePreview?.sizeBytes ?? previewFileTarget.sizeBytes,
                    sessionId: previewFileTarget.sessionId ?? activeSession.id
                  },
                  e.currentTarget
                )
              }
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <Forward className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <PaneExpandToggleButton pane="im-library" />
            <ExpandedPaneWindowControls pane="im-library" />
          </div>

          {activePreviewContext && renderVersionMetaAndActions(activePreviewContext)}

          <div
            data-testid="im-library-file-preview-body"
            className="slim-scroll flex min-h-0 flex-1 flex-col overflow-auto"
          >
            {previewTab === "diff" && filePreview?.kind === "text" ? (
              renderDiffView(filePreview.textContent ?? "")
            ) : previewFileLocalVideoUrl ? (
              <div
                data-testid="file-preview-video-container"
                className={`flex items-center justify-center overflow-hidden rounded-lg border border-subtle bg-canvas p-2 ${
                  isExpanded ? "min-h-[200px] flex-1" : "min-h-[160px]"
                }`}
              >
                <video
                  data-testid="file-preview-video"
                  src={previewFileLocalVideoUrl}
                  poster={previewFileLocalVideoPoster}
                  controls
                  preload="metadata"
                  className={`max-w-full rounded ${
                    isExpanded ? "max-h-full" : "max-h-[420px]"
                  }`}
                />
              </div>
            ) : fileLoading ? (
              <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-fg-secondary">
                <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                <span>加载中...</span>
              </div>
            ) : fileError ? (
              <div className="flex min-h-[160px] flex-col items-center justify-center gap-2.5 px-3 py-6 text-center">
                <AlertCircle className="h-5 w-5 text-danger" aria-hidden="true" />
                <span className="break-words text-xs text-fg-secondary">{fileError}</span>
                <button
                  type="button"
                  onClick={() =>
                    setFileReloadState((prev) => ({
                      key: previewFileTarget.path,
                      nonce: prev && prev.key === previewFileTarget.path ? prev.nonce + 1 : 1
                    }))
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-xs text-fg hover:bg-hover"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>重试</span>
                </button>
              </div>
            ) : filePreview?.kind === "image" ? (
              previewFileImageDataUrl && !fileImgFailed ? (
                <div
                  className={`flex items-center justify-center overflow-auto rounded-lg border border-subtle bg-canvas p-2 ${
                    isExpanded ? "min-h-[200px] flex-1" : "min-h-[160px]"
                  }`}
                >
                  <img
                    src={previewFileImageDataUrl}
                    alt={previewFileDisplayName}
                    onError={() => setFileImgFailed(true)}
                    className={`max-w-full rounded object-contain ${
                      isExpanded ? "max-h-full" : "max-h-[420px]"
                    }`}
                  />
                </div>
              ) : (
                <div className="flex min-h-[160px] flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-fg-secondary">
                  <AlertCircle className="h-5 w-5 text-fg-muted" aria-hidden="true" />
                  <span>暂不支持预览</span>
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
                className={isExpanded ? "min-h-[280px] flex-1" : "min-h-[260px] flex-1"}
              />
            ) : filePreview?.kind === "text" ? (
              isPreviewFileHtmlOrSvg && previewTab === "preview" ? (
                <iframe
                  title={previewFileDisplayName}
                  sandbox="allow-scripts"
                  srcDoc={enhanceArtifactSrcDoc(
                    filePreview.textContent ?? "",
                    previewFileDisplayName.toLowerCase().endsWith(".svg") ? "svg" : "html",
                    theme
                  )}
                  className="min-h-[360px] w-full flex-1 rounded-lg border border-subtle bg-canvas"
                  style={{ colorScheme: theme }}
                />
              ) : isPreviewFileMarkdown && previewTab === "preview" ? (
                <article className="font-editorial min-w-0 break-words leading-6 text-fg text-artifact-prose">
                  <MarkdownContent
                    content={filePreview.textContent ?? ""}
                    highlightQuery={activeSearchHighlightQuery}
                  />
                </article>
              ) : (
                <pre className="font-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                  {renderHighlightedPlainText(
                    filePreview.textContent ?? "",
                    activeSearchHighlightQuery,
                    "im-file-code"
                  )}
                </pre>
              )
            ) : (
              <div className="flex min-h-[160px] flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-fg-secondary">
                <FileTypeIcon name={previewFileDisplayName} mimeType={previewFileMime} className="h-6 w-6" />
                <span className="font-medium text-fg">暂不支持预览</span>
                {filePreview?.reason && (
                  <span className="text-[11px] text-fg-muted">{filePreview.reason}</span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const selectedChains = filteredChains.filter((c) => selectedChainKeys[c.chainKey]);

  return (
    <div data-testid="im-right-panel-library" className="space-y-2.5">
      {versionChains.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              data-testid="im-library-filter-toggle-btn"
              aria-expanded={filterOpen}
              onClick={() => setFilterOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition ${
                filterOpen || activeFilterCount > 0
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-subtle bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <Filter className="h-3 w-3" aria-hidden="true" />
              <span>筛选{activeFilterCount > 0 ? `（${activeFilterCount}）` : ""}</span>
            </button>

            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="im-library-bundle-toggle-btn"
                onClick={() => {
                  setBundleMode((v) => !v);
                  setSelectedChainKeys({});
                }}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition ${
                  bundleMode
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-subtle bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
                }`}
              >
                <Archive className="h-3 w-3" aria-hidden="true" />
                <span>{bundleMode ? "退出打包" : "批量打包"}</span>
              </button>
            </div>
          </div>

          {filterOpen && (
            <div
              data-testid="im-library-filter-bar"
              className="grid grid-cols-2 gap-1.5 rounded-xl border border-subtle bg-elevated p-2 text-[11px]"
            >
              <select
                aria-label="按文件类型筛选"
                data-testid="im-library-filter-category"
                value={filter.category}
                onChange={(e) =>
                  setFilter((prev) => ({
                    ...prev,
                    category: e.target.value as LibraryFilterState["category"]
                  }))
                }
                className="rounded-md border border-subtle bg-sidebar px-1.5 py-1 text-[11px] text-fg outline-none"
              >
                <option value="all">全部类型</option>
                <option value="page">{formatLibraryCategoryLabel("page")}</option>
                <option value="app">{formatLibraryCategoryLabel("app")}</option>
                <option value="file">{formatLibraryCategoryLabel("file")}</option>
              </select>

              <select
                aria-label="按验收状态筛选"
                data-testid="im-library-filter-acceptance"
                value={filter.acceptance}
                onChange={(e) =>
                  setFilter((prev) => ({
                    ...prev,
                    acceptance: e.target.value as LibraryFilterState["acceptance"]
                  }))
                }
                className="rounded-md border border-subtle bg-sidebar px-1.5 py-1 text-[11px] text-fg outline-none"
              >
                <option value="all">全部状态</option>
                <option value="accepted">已验收</option>
                <option value="pending">待验收</option>
              </select>

              {availableTaskOptions.length > 0 && (
                <select
                  aria-label="按来源任务筛选"
                  data-testid="im-library-filter-task"
                  value={filter.taskId}
                  onChange={(e) =>
                    setFilter((prev) => ({ ...prev, taskId: e.target.value }))
                  }
                  className="rounded-md border border-subtle bg-sidebar px-1.5 py-1 text-[11px] text-fg outline-none"
                >
                  <option value="all">全部任务</option>
                  {availableTaskOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.title}
                    </option>
                  ))}
                </select>
              )}

              {availableBotOptions.length > 0 && (
                <select
                  aria-label="按来源 Bot 筛选"
                  data-testid="im-library-filter-bot"
                  value={filter.botId}
                  onChange={(e) =>
                    setFilter((prev) => ({ ...prev, botId: e.target.value }))
                  }
                  className="rounded-md border border-subtle bg-sidebar px-1.5 py-1 text-[11px] text-fg outline-none"
                >
                  <option value="all">全部 Bot</option>
                  {availableBotOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {bundleMode && (
            <div
              data-testid="im-library-bundle-bar"
              className="flex items-center justify-between gap-2 rounded-xl border border-subtle bg-elevated px-2.5 py-1.5 text-[11px]"
            >
              <button
                type="button"
                data-testid="im-library-bundle-select-all"
                onClick={() => {
                  if (selectedChains.length === filteredChains.length) {
                    setSelectedChainKeys({});
                  } else {
                    const next: Record<string, boolean> = {};
                    for (const c of filteredChains) next[c.chainKey] = true;
                    setSelectedChainKeys(next);
                  }
                }}
                className="text-fg-secondary hover:text-fg"
              >
                {selectedChains.length === filteredChains.length ? "取消全选" : "全选"}
              </button>
              <button
                type="button"
                data-testid="im-library-bundle-download-btn"
                disabled={bundling || selectedChains.length === 0}
                onClick={() => void handleBatchBundleExport(selectedChains)}
                className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-0.5 font-medium text-on-solid transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {bundling ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="h-3 w-3" aria-hidden="true" />
                )}
                <span>打包下载（{selectedChains.length}）</span>
              </button>
            </div>
          )}
        </div>
      )}

      {filteredChains.length === 0 ? (
        <div
          data-testid="im-library-list"
          className="flex min-h-[160px] flex-col items-center justify-center gap-2 px-3 py-8 text-center text-xs text-fg-muted"
        >
          <span data-testid="im-library-empty">
            {versionChains.length === 0 ? "暂无文件" : "无符合筛选条件的产物"}
          </span>
          {activeFilterCount > 0 && (
            <button
              type="button"
              onClick={() =>
                setFilter({ taskId: "all", botId: "all", category: "all", acceptance: "all" })
              }
              className="rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] text-fg hover:bg-hover"
            >
              重置筛选
            </button>
          )}
        </div>
      ) : (
        <div data-testid="im-library-list" className="space-y-1.5">
          {filteredChains.map((chain) => {
            const latest = chain.latest;
            const expanded = Boolean(expandedChains[chain.chainKey]);
            const checked = Boolean(selectedChainKeys[chain.chainKey]);
            const forwardSource: ForwardArtifactSource =
              latest.kind === "artifact" && latest.artifact
                ? {
                    kind: "artifact",
                    artifact: latest.artifact,
                    sourceSessionId: activeSession.id
                  }
                : {
                    kind: "file",
                    path: latest.file?.path ?? latest.sanitizedPath.internalPath,
                    name: latest.fileName,
                    mimeType: latest.mimeType,
                    sizeBytes: latest.file?.sizeBytes,
                    sessionId: activeSession.id
                  };

            return (
              <div
                key={chain.chainKey}
                data-testid="im-library-chain-card"
                data-chain-versions={String(chain.versions.length)}
                className="group/lib rounded-xl border border-subtle bg-elevated p-2 transition hover:border-strong"
              >
                <div className="flex items-start gap-1.5">
                  {bundleMode && (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={`选择产物 ${chain.title}`}
                      data-testid={`im-library-select-${chain.chainKey}`}
                      onClick={() =>
                        setSelectedChainKeys((prev) => ({
                          ...prev,
                          [chain.chainKey]: !prev[chain.chainKey]
                        }))
                      }
                      className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                        checked
                          ? "border-accent bg-accent text-on-solid"
                          : "border-strong bg-sidebar text-transparent"
                      }`}
                    >
                      <Check className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid="im-library-item"
                    data-library-category={chain.category}
                    title={latest.contextLabel}
                    onClick={() => openVersionItem(latest)}
                    className="flex min-w-0 flex-1 items-start gap-2 rounded-lg text-left"
                  >
                    <span className="mt-0.5 shrink-0">
                      <FileTypeIcon name={chain.iconName} mimeType={chain.mimeType} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1">
                        <span className="truncate text-xs font-medium text-fg">
                          {chain.title}
                        </span>
                        <span className="shrink-0 rounded bg-sidebar px-1 py-0.25 text-[9.5px] text-fg-secondary">
                          v{latest.version}
                        </span>
                        <span className="shrink-0 rounded-full bg-status-accent-bg px-1.5 py-0.25 text-[9.5px] font-medium text-status-accent-fg">
                          最新
                        </span>
                        {chain.acceptedVersion && (
                          <span
                            data-testid="im-library-accepted-badge"
                            className="shrink-0 rounded-full bg-status-success-bg px-1.5 py-0.25 text-[9.5px] font-medium text-status-success-fg"
                          >
                            已验收
                          </span>
                        )}
                      </span>
                      <span
                        data-testid="im-library-item-context"
                        className="mt-0.5 block truncate text-[10.5px] text-fg-muted"
                      >
                        {latest.contextLabel}
                      </span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-fg-muted">
                        <span>第 {latest.runIndex} 轮</span>
                        {latest.sourceBotName && <span>· {latest.sourceBotName}</span>}
                        {latest.createdAt && <span>· {formatCreatedTime(latest.createdAt)}</span>}
                      </span>
                    </span>
                  </button>

                  <button
                    type="button"
                    data-testid="im-library-item-forward-btn"
                    aria-label="转发"
                    title="转发"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenForward(chain.chainKey, forwardSource, e.currentTarget);
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted opacity-0 transition hover:bg-hover hover:text-fg group-hover/lib:opacity-100 focus:opacity-100"
                  >
                    <Forward className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10.5px] text-fg-muted">
                  <button
                    type="button"
                    data-testid={`im-library-accept-btn-${latest.id}`}
                    onClick={() => toggleAcceptance(latest)}
                    className={`rounded px-1.5 py-0.5 transition ${
                      latest.acceptanceStatus === "accepted"
                        ? "bg-status-success-bg text-status-success-fg"
                        : "hover:bg-hover hover:text-fg"
                    }`}
                  >
                    {latest.acceptanceStatus === "accepted" ? "已验收" : "验收"}
                  </button>
                  <button
                    type="button"
                    data-testid={`im-library-download-btn-${latest.id}`}
                    onClick={() => void handleDownloadVersion(latest)}
                    className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg"
                  >
                    下载
                  </button>
                  <button
                    type="button"
                    data-testid={`im-library-copy-path-btn-${latest.id}`}
                    onClick={() => void handleCopyRelativePath(latest)}
                    className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg"
                  >
                    复制路径
                  </button>
                  {latest.sourceTask && (
                    <button
                      type="button"
                      data-testid={`im-library-locate-task-${latest.id}`}
                      onClick={() => handleLocateSourceTask(latest)}
                      className="rounded px-1.5 py-0.5 text-accent hover:bg-accent-soft"
                    >
                      来源任务
                    </button>
                  )}
                  {latest.sourceMessageId && (
                    <button
                      type="button"
                      data-testid={`im-library-locate-msg-${latest.id}`}
                      onClick={() => handleLocateSourceMessage(latest)}
                      className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg"
                    >
                      定位对话
                    </button>
                  )}
                  {chain.versions.length > 1 && (
                    <button
                      type="button"
                      data-testid={`im-library-versions-toggle-${chain.chainKey}`}
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedChains((prev) => ({
                          ...prev,
                          [chain.chainKey]: !prev[chain.chainKey]
                        }))
                      }
                      className="ml-auto inline-flex items-center gap-0.5 rounded bg-sidebar px-1.5 py-0.5 text-fg-secondary hover:bg-hover hover:text-fg"
                    >
                      <span>版本链（{chain.versions.length}）</span>
                      {expanded ? (
                        <ChevronDown className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-3 w-3" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </div>

                {expanded && chain.versions.length > 1 && (
                  <div
                    data-testid={`im-library-versions-list-${chain.chainKey}`}
                    className="mt-1.5 space-y-1 rounded-lg border border-subtle bg-sidebar p-1.5 text-[10.5px]"
                  >
                    {[...chain.versions].reverse().map((v) => (
                      <div
                        key={v.id}
                        className="flex items-center justify-between gap-1.5 rounded px-1.5 py-1 hover:bg-hover"
                      >
                        <button
                          type="button"
                          onClick={() => openVersionItem(v)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1">
                            <span className="font-medium text-fg">v{v.version}</span>
                            <span className="text-fg-muted">第 {v.runIndex} 轮</span>
                            {v.isLatest && (
                              <span className="rounded bg-status-accent-bg px-1 text-[9.5px] text-status-accent-fg">
                                最新
                              </span>
                            )}
                            {v.acceptanceStatus === "accepted" && (
                              <span className="rounded bg-status-success-bg px-1 text-[9.5px] text-status-success-fg">
                                已验收
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[10px] text-fg-muted">
                            {v.sourceTask?.title ? `${v.sourceTask.title} · ` : ""}
                            {formatCreatedTime(v.createdAt)}
                          </div>
                        </button>
                        {v.id !== latest.id && (
                          <button
                            type="button"
                            data-testid={`im-library-compare-btn-${v.id}`}
                            onClick={() => openVersionItem(latest, v)}
                            className="shrink-0 rounded border border-subtle bg-elevated px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent-soft"
                          >
                            对比最新
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {isAdmin && latest.sanitizedPath.isInternalPath && (
                  <details
                    data-testid={`im-library-admin-debug-${latest.id}`}
                    className="mt-1.5 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[10px] text-fg-muted"
                  >
                    <summary className="cursor-pointer text-fg-secondary">
                      调试路径（仅管理员可见）
                    </summary>
                    <div className="font-code mt-0.5 break-all">
                      {latest.sanitizedPath.internalPath}
                    </div>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
