import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Globe,
  Package,
  Search,
  X
} from "lucide-react";
import {
  resolveDownloadFileName,
  resolveEffectiveFileMimeType,
  type AdminBotDeliverableItem,
  type SandboxStatus,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import { SpreadsheetPreview } from "@tracking-harness/ui";
import { Button, Input, Switch } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  AdminModal,
  PanelCard,
  StatusBadge,
  TablePagination,
  formatDateTime
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

const DELIVERABLES_PAGE_SIZE = 20;

type DeliverableCategoryFilter = "all" | "docs" | "code_web" | "files";

function formatFileSize(bytes?: number): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function classifyDeliverable(item: AdminBotDeliverableItem): Exclude<DeliverableCategoryFilter, "all"> {
  if (item.kind === "artifact") {
    if (item.artifactKind === "markdown" || item.artifactKind === "json") {
      return "docs";
    }
    return "code_web";
  }
  if (item.fileCategory === "page" || item.fileCategory === "app") {
    return "code_web";
  }
  const lower = `${item.title} ${item.filePath ?? ""} ${item.mimeType ?? ""}`.toLowerCase();
  if (/\.(md|markdown|txt|doc|docx|pdf|csv|xlsx|xls|json|yaml|yml)\b/.test(lower)) {
    return "docs";
  }
  if (/\.(html|htm|svg|tsx|jsx|ts|js|py|go|rs|java|css|sh|sql)\b/.test(lower)) {
    return "code_web";
  }
  return "files";
}

function getDeliverableTypeLabel(item: AdminBotDeliverableItem): string {
  if (item.kind === "artifact") {
    switch (item.artifactKind) {
      case "markdown":
        return "Markdown 文档";
      case "html":
        return "HTML 网页";
      case "react":
        return "React 组件";
      case "svg":
        return "SVG 图形";
      case "chart":
        return "数据图表";
      case "code":
        return item.language ? `代码 · ${item.language}` : "代码";
      case "json":
        return "JSON 数据";
      default:
        return "结构化产物";
    }
  }
  if (item.fileCategory === "page") return "网页文件";
  if (item.fileCategory === "app") return "应用产物";
  const lower = `${item.title} ${item.filePath ?? ""} ${item.mimeType ?? ""}`.toLowerCase();
  if (/\.(?:xlsx?|ods)\b/.test(lower) || /excel|spreadsheet/.test(lower)) {
    return "表格文件";
  }
  return "文件";
}

function renderDeliverableIcon(item: AdminBotDeliverableItem) {
  if (item.kind === "artifact") {
    switch (item.artifactKind) {
      case "html":
        return <Globe className="h-4 w-4 text-accent" aria-hidden="true" />;
      case "svg":
        return <FileImage className="h-4 w-4 text-accent" aria-hidden="true" />;
      case "code":
      case "react":
        return <FileCode2 className="h-4 w-4 text-accent" aria-hidden="true" />;
      case "json":
        return <FileJson className="h-4 w-4 text-accent" aria-hidden="true" />;
      default:
        return <FileText className="h-4 w-4 text-accent" aria-hidden="true" />;
    }
  }
  if (item.fileCategory === "page" || item.fileCategory === "app") {
    return <Globe className="h-4 w-4 text-fg-secondary" aria-hidden="true" />;
  }
  if (item.mimeType?.startsWith("image/")) {
    return <FileImage className="h-4 w-4 text-fg-secondary" aria-hidden="true" />;
  }
  const lower = `${item.title} ${item.filePath ?? ""} ${item.mimeType ?? ""}`.toLowerCase();
  if (/\.(?:xlsx?|ods)\b/.test(lower) || /excel|spreadsheet/.test(lower)) {
    return <FileSpreadsheet className="h-4 w-4 text-fg-secondary" aria-hidden="true" />;
  }
  return <Package className="h-4 w-4 text-fg-secondary" aria-hidden="true" />;
}

function guessArtifactExtension(item: AdminBotDeliverableItem): string {
  if (item.filePath) {
    const seg = item.filePath.split("/").pop() ?? "";
    if (seg.includes(".")) return "";
  }
  switch (item.artifactKind) {
    case "markdown":
      return ".md";
    case "html":
      return ".html";
    case "svg":
      return ".svg";
    case "json":
      return ".json";
    case "react":
      return ".tsx";
    case "code":
      return ".txt";
    default:
      return ".txt";
  }
}

function triggerBlobDownload(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

function base64ToBlob(base64: string, mimeType = "application/octet-stream"): Blob {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function buildSandboxedSrcDoc(kind: "html" | "svg", content: string, isDark = false): string {
  if (kind === "svg") {
    const scheme = isDark ? "dark" : "light";
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="color-scheme" content="${scheme}" /><style>:root{color-scheme:${scheme};}html,body{margin:0;padding:12px;display:flex;align-items:center;justify-content:center;min-height:100%;box-sizing:border-box;background:transparent;}svg{max-width:100%;height:auto;}</style></head><body>${content}</body></html>`;
  }
  return content;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级尝试 execCommand
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      textarea.remove();
    }
  }
  return false;
}

interface ActivePreviewState {
  item: AdminBotDeliverableItem;
  mode: "artifact" | "sandbox_file";
  loading: boolean;
  error: string | null;
  filePreview?: WorkspaceFilePreviewResult | null;
}

/**
 * 单个 Bot 详情页的「产物库」视图与安全在线预览弹窗（HTML/SVG 采用无脚本 iframe sandbox 隔离，休眠沙箱不主动唤醒）。
 * @author ding.shichen
 */
export const BotDeliverablesPanel: React.FC<{
  client: AdminControlCenterClient;
  botId: string;
  deliverables: AdminBotDeliverableItem[];
  sandboxStatus: SandboxStatus;
  initialPreviewItemId?: string | null;
  onInitialPreviewConsumed?: () => void;
  onInspectTicket?: (ticketId: string) => void;
}> = ({
  client,
  botId,
  deliverables,
  sandboxStatus,
  initialPreviewItemId = null,
  onInitialPreviewConsumed,
  onInspectTicket
}) => {
  const [category, setCategory] = useState<DeliverableCategoryFilter>("all");
  const [includeIntermediate, setIncludeIntermediate] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [previewState, setPreviewState] = useState<ActivePreviewState | null>(null);
  const [renderMode, setRenderMode] = useState<"render" | "source">("render");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const previewReqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const toast = useAdminToast();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewReqSeqRef.current += 1;
    };
  }, []);

  const sandboxOnline = sandboxStatus === "running";
  const finalCount = useMemo(
    () => deliverables.filter((d) => d.deliveryRole === "final").length,
    [deliverables]
  );
  const intermediateCount = deliverables.length - finalCount;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return deliverables.filter((item) => {
      if (!includeIntermediate && item.deliveryRole !== "final") return false;
      if (category !== "all" && classifyDeliverable(item) !== category) return false;
      if (q) {
        const hay = `${item.title} ${item.filePath ?? ""} ${item.ticketTitle ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [deliverables, includeIntermediate, category, search]);

  useEffect(() => {
    setPage(1);
  }, [category, includeIntermediate, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / DELIVERABLES_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedDeliverables = useMemo(
    () =>
      filtered.slice(
        (safePage - 1) * DELIVERABLES_PAGE_SIZE,
        safePage * DELIVERABLES_PAGE_SIZE
      ),
    [filtered, safePage]
  );

  const closePreviewModal = () => {
    previewReqSeqRef.current += 1;
    setPreviewState(null);
  };

  const openDeliverablePreview = async (item: AdminBotDeliverableItem) => {
    const seq = ++previewReqSeqRef.current;
    setRenderMode("render");
    if (item.kind === "artifact" && typeof item.content === "string") {
      setPreviewState({
        item,
        mode: "artifact",
        loading: false,
        error: null
      });
      return;
    }

    if (!item.filePath) {
      toast.error("该产物缺少可读取的文件路径");
      return;
    }
    if (!sandboxOnline) {
      toast.warn("Bot 沙箱当前未运行，暂无法在线预览磁盘文件（不会自动唤醒休眠沙箱）");
      return;
    }
    if (typeof client.previewBotDeliverableFile !== "function") {
      toast.error("当前客户端暂不支持预览沙箱产物文件");
      return;
    }

    setPreviewState({
      item,
      mode: "sandbox_file",
      loading: true,
      error: null,
      filePreview: null
    });
    try {
      const res = await client.previewBotDeliverableFile(botId, item.filePath);
      if (!mountedRef.current || seq !== previewReqSeqRef.current) return;
      setPreviewState({
        item,
        mode: "sandbox_file",
        loading: false,
        error: null,
        filePreview: res
      });
    } catch (err) {
      if (!mountedRef.current || seq !== previewReqSeqRef.current) return;
      setPreviewState({
        item,
        mode: "sandbox_file",
        loading: false,
        error: err instanceof Error ? err.message : String(err),
        filePreview: null
      });
    }
  };

  React.useEffect(() => {
    if (!initialPreviewItemId) return;
    const matched = deliverables.find((d) => d.id === initialPreviewItemId);
    if (matched) {
      if (matched.deliveryRole === "intermediate") {
        setIncludeIntermediate(true);
      }
      void openDeliverablePreview(matched);
    }
    onInitialPreviewConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPreviewItemId]);

  const handleCopyArtifactContent = async (item: AdminBotDeliverableItem, text: string) => {
    const copied = await copyTextToClipboard(text);
    if (!copied) {
      toast.error("复制失败，请手动选中复制");
      return;
    }
    setCopiedId(item.id);
    toast.success("已复制产物内容");
    window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1800);
  };

  const handleDownloadDeliverable = async (item: AdminBotDeliverableItem) => {
    if (item.kind === "artifact" && typeof item.content === "string") {
      const baseName = item.filePath?.split("/").pop() || `${item.title}${guessArtifactExtension(item)}`;
      const mime =
        item.mimeType ||
        (item.artifactKind === "html"
          ? "text/html;charset=utf-8"
          : item.artifactKind === "svg"
            ? "image/svg+xml;charset=utf-8"
            : item.artifactKind === "json"
              ? "application/json;charset=utf-8"
              : "text/plain;charset=utf-8");
      triggerBlobDownload(baseName, new Blob([item.content], { type: mime }));
      toast.success(`已导出产物「${baseName}」`);
      return;
    }

    if (!item.filePath) {
      toast.error("该产物缺少可下载的文件路径");
      return;
    }
    if (!sandboxOnline) {
      toast.warn("Bot 沙箱当前未运行，暂无法下载磁盘文件（不会自动唤醒休眠沙箱）");
      return;
    }
    if (typeof client.downloadBotDeliverableFile !== "function") {
      toast.error("当前客户端暂不支持下载沙箱产物文件");
      return;
    }

    setDownloadingId(item.id);
    try {
      const res = await client.downloadBotDeliverableFile(botId, item.filePath);
      const downloadName = resolveDownloadFileName({
        name: res.name || item.title,
        path: item.filePath,
        mimeType: res.mimeType || item.mimeType
      });
      const resolvedMime = resolveEffectiveFileMimeType(
        downloadName,
        res.mimeType,
        item.mimeType
      );
      const blob =
        res.encoding === "base64"
          ? base64ToBlob(res.content, resolvedMime)
          : new Blob([res.content], {
              type: res.mimeType ?? "text/plain;charset=utf-8"
            });
      triggerBlobDownload(downloadName, blob);
      toast.success(`已下载产物「${downloadName}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloadingId(null);
    }
  };

  const categoryButtons: Array<{ id: DeliverableCategoryFilter; label: string }> = [
    { id: "all", label: "全部产物" },
    { id: "docs", label: "文档与报告" },
    { id: "code_web", label: "代码与网页" },
    { id: "files", label: "其他文件" }
  ];

  const isSandboxedVisualArtifact =
    previewState?.mode === "artifact" &&
    (previewState.item.artifactKind === "html" || previewState.item.artifactKind === "svg");
  const hasActiveFilter = category !== "all" || search.trim() !== "";
  const isDarkTheme =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  return (
    <div className="space-y-4" data-testid="admin-bot-deliverables-tab">
      <PanelCard
        title={`产物库（${filtered.length}）`}
        actions={
          intermediateCount > 0 ? (
            <label className="flex items-center gap-1.5 rounded-lg border border-subtle bg-sidebar px-2.5 py-1 text-xs text-fg-secondary">
              <Switch
                checked={includeIntermediate}
                onCheckedChange={setIncludeIntermediate}
                aria-label="包含过程文件"
              />
              <span>包含过程文件（{intermediateCount}）</span>
            </label>
          ) : undefined
        }
      >
        {/* 分类与搜索栏 */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {categoryButtons.map((btn) => (
              <button
                key={btn.id}
                type="button"
                aria-pressed={category === btn.id}
                data-testid={`bot-deliverables-filter-${btn.id}`}
                onClick={() => setCategory(btn.id)}
                className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                  category === btn.id
                    ? "bg-accent-soft text-accent"
                    : "bg-sidebar text-fg-secondary hover:bg-hover hover:text-fg"
                }`}
              >
                {btn.label}
              </button>
            ))}
          </div>

          <div className="relative w-56 max-w-full sm:w-64">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted"
            />
            <Input
              type="text"
              aria-label="搜索产物名称或所属任务"
              placeholder="搜索产物名或关联任务"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              surface="composer"
              controlSize="sm"
              fullWidth
              className={`pl-8 ${search ? "pr-7" : "pr-3"}`}
            />
            {search && (
              <button
                type="button"
                aria-label="清空产物搜索"
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>

        {filtered.length === 0 ? (
          <div
            data-testid="bot-deliverables-empty"
            className="flex flex-col items-center justify-center gap-2 py-8 text-center text-xs text-fg-muted"
          >
            <span>
              {hasActiveFilter
                ? "没有匹配的产物"
                : deliverables.length === 0
                  ? "暂无产物"
                  : "暂无最终交付产物"}
            </span>
            {hasActiveFilter && (
              <Button
                variant="secondary"
                size="xs"
                data-testid="bot-deliverables-reset-filter"
                onClick={() => {
                  setCategory("all");
                  setSearch("");
                }}
                className="font-normal"
              >
                重置筛选
              </Button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {pagedDeliverables.map((item) => {
              const sizeLabel = formatFileSize(item.sizeBytes);
              const canAccessContent = item.kind === "artifact" ? typeof item.content === "string" : sandboxOnline;
              const isDownloading = downloadingId === item.id;

              return (
                <div
                  key={item.id}
                  data-testid={`bot-deliverable-card-${item.id}`}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-subtle bg-sidebar p-3.5 text-xs transition hover:border-strong"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-subtle bg-elevated">
                          {renderDeliverableIcon(item)}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-medium text-fg" title={item.title}>
                            {item.title}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
                            <span>{getDeliverableTypeLabel(item)}</span>
                            {item.version && item.version > 1 && (
                              <span className="font-code">v{item.version}</span>
                            )}
                            {sizeLabel && <span className="font-code">{sizeLabel}</span>}
                          </div>
                        </div>
                      </div>
                      <StatusBadge
                        tone={item.deliveryRole === "final" ? "success" : "neutral"}
                        label={item.deliveryRole === "final" ? "最终交付" : "过程文件"}
                      />
                    </div>

                    {item.filePath && (
                      <div
                        className="truncate font-code text-[11px] text-fg-muted"
                        title={item.filePath}
                      >
                        {item.filePath}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-secondary">
                      {item.ticketId ? (
                        <button
                          type="button"
                          onClick={() => onInspectTicket?.(item.ticketId!)}
                          className="max-w-[70%] truncate text-left text-accent hover:underline"
                          title={item.ticketTitle ?? item.ticketId}
                        >
                          关联任务：{item.ticketTitle || item.ticketId}
                        </button>
                      ) : (
                        <span className="text-fg-muted">独立产出</span>
                      )}
                      <span className="shrink-0 text-fg-muted">{formatDateTime(item.createdAt)}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-subtle pt-2.5">
                    {!canAccessContent && (
                      <span className="text-[11px] text-fg-muted">沙箱未运行，暂不可读</span>
                    )}
                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={!canAccessContent}
                        aria-label={`预览产物 ${item.title}`}
                        onClick={() => void openDeliverablePreview(item)}
                        className="gap-1 whitespace-nowrap font-normal"
                      >
                        <Eye className="h-3 w-3" />
                        <span>预览</span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={!canAccessContent || isDownloading}
                        aria-label={`下载产物 ${item.title}`}
                        onClick={() => void handleDownloadDeliverable(item)}
                        className="gap-1 whitespace-nowrap font-normal"
                      >
                        <Download className="h-3 w-3" />
                        <span>{isDownloading ? "下载中..." : "下载"}</span>
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <TablePagination
          testId="bot-deliverables-pagination"
          page={safePage}
          pageSize={DELIVERABLES_PAGE_SIZE}
          total={filtered.length}
          itemCount={pagedDeliverables.length}
          onPageChange={setPage}
        />
      </PanelCard>

      {/* 产物安全预览弹窗 */}
      <AdminModal
        open={Boolean(previewState)}
        data-testid="bot-deliverable-preview-modal"
        maxWidthClass="max-w-4xl"
        title={previewState ? `产物预览 · ${previewState.item.title}` : "产物预览"}
        subtitle={
          previewState
            ? `${getDeliverableTypeLabel(previewState.item)}${
                previewState.item.filePath ? ` · ${previewState.item.filePath}` : ""
              }`
            : undefined
        }
        onClose={closePreviewModal}
      >
        {previewState && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle pb-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {isSandboxedVisualArtifact && (
                  <div className="inline-flex items-center rounded-lg border border-subtle bg-sidebar p-0.5">
                    <button
                      type="button"
                      aria-pressed={renderMode === "render"}
                      onClick={() => setRenderMode("render")}
                      className={`cursor-pointer rounded-md px-2 py-0.5 text-xs ${
                        renderMode === "render"
                          ? "bg-elevated font-medium text-fg shadow-xs"
                          : "text-fg-secondary hover:text-fg"
                      }`}
                    >
                      沙箱渲染
                    </button>
                    <button
                      type="button"
                      aria-pressed={renderMode === "source"}
                      onClick={() => setRenderMode("source")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-xs ${
                        renderMode === "source"
                          ? "bg-elevated font-medium text-fg shadow-xs"
                          : "text-fg-secondary hover:text-fg"
                      }`}
                    >
                      <Code2 className="h-3 w-3" />
                      <span>源码</span>
                    </button>
                  </div>
                )}
                {previewState.item.ticketId && onInspectTicket && (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      const tid = previewState.item.ticketId!;
                      closePreviewModal();
                      onInspectTicket(tid);
                    }}
                    className="whitespace-nowrap font-normal text-accent"
                  >
                    查看关联任务
                  </Button>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {previewState.mode === "artifact" && typeof previewState.item.content === "string" && (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      void handleCopyArtifactContent(previewState.item, previewState.item.content!)
                    }
                    className="gap-1 whitespace-nowrap font-normal"
                  >
                    {copiedId === previewState.item.id ? (
                      <Check className="h-3 w-3 text-status-success-fg" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{copiedId === previewState.item.id ? "已复制" : "复制内容"}</span>
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={downloadingId === previewState.item.id}
                  onClick={() => void handleDownloadDeliverable(previewState.item)}
                  className="gap-1 whitespace-nowrap font-normal"
                >
                  <Download className="h-3 w-3" />
                  <span>下载</span>
                </Button>
              </div>
            </div>

            {previewState.loading ? (
              <div className="py-10 text-center text-fg-muted">加载产物内容中...</div>
            ) : previewState.error ? (
              <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2.5 text-danger">
                {previewState.error}
              </div>
            ) : previewState.mode === "artifact" ? (
              isSandboxedVisualArtifact && renderMode === "render" ? (
                <div className="overflow-hidden rounded-xl border border-subtle bg-elevated">
                  <iframe
                    title={`安全预览 ${previewState.item.title}`}
                    sandbox=""
                    srcDoc={buildSandboxedSrcDoc(
                      previewState.item.artifactKind as "html" | "svg",
                      previewState.item.content ?? "",
                      isDarkTheme
                    )}
                    className="h-[420px] w-full border-0"
                  />
                </div>
              ) : (
                <pre
                  data-testid="bot-deliverable-preview-text"
                  className="slim-scroll max-h-[460px] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-subtle bg-sidebar p-3.5 font-code text-xs leading-relaxed text-fg"
                >
                  {previewState.item.content ?? ""}
                </pre>
              )
            ) : previewState.filePreview?.kind === "image" && previewState.filePreview.contentBase64 ? (
              <div className="flex justify-center rounded-xl border border-subtle bg-sidebar p-4">
                <img
                  src={`data:${previewState.filePreview.mimeType || "image/png"};base64,${previewState.filePreview.contentBase64}`}
                  alt={previewState.filePreview.name}
                  className="max-h-[440px] max-w-full rounded-lg object-contain"
                />
              </div>
            ) : previewState.filePreview?.kind === "spreadsheet" && previewState.filePreview.spreadsheet ? (
              <SpreadsheetPreview
                data={previewState.filePreview.spreadsheet}
                onCopySheet={async (tsv, sheetName) => {
                  const copied = await copyTextToClipboard(tsv);
                  if (copied) {
                    toast.success(`已复制工作表「${sheetName}」`);
                  } else {
                    toast.error("复制失败，请手动选中复制");
                  }
                }}
                onCopyCell={async (value, cellRef) => {
                  const copied = await copyTextToClipboard(value);
                  if (copied) {
                    toast.success(`已复制单元格 ${cellRef}`);
                  } else {
                    toast.error("复制失败，请手动选中复制");
                  }
                }}
                className="max-h-[460px] min-h-[260px]"
              />
            ) : previewState.filePreview?.kind === "text" ? (
              <div className="space-y-1.5">
                {previewState.filePreview.truncated && (
                  <div className="text-[11px] text-fg-muted">
                    内容较长，仅展示前部片段
                  </div>
                )}
                <pre
                  data-testid="bot-deliverable-preview-text"
                  className="slim-scroll max-h-[460px] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-subtle bg-sidebar p-3.5 font-code text-xs leading-relaxed text-fg"
                >
                  {previewState.filePreview.textContent ?? ""}
                </pre>
              </div>
            ) : (
              <div className="rounded-xl border border-subtle bg-sidebar px-4 py-6 text-center text-fg-muted">
                {previewState.filePreview?.reason || "暂不支持在线预览"}
              </div>
            )}
          </div>
        )}
      </AdminModal>
    </div>
  );
};
