import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  FileCode2,
  Link2,
  Loader2,
  Lock,
  ShieldAlert,
  Trash2,
  User,
  Wrench
} from "lucide-react";
import type {
  ArtifactRecord,
  OrgShareMessageSnapshot,
  OrgShareSnapshotPayload,
  OrgShareSummary
} from "@tracking-harness/protocol";
import { Button, Input, Select } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { enhanceArtifactSrcDoc } from "../utils/artifact-preview.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { ModalBackdrop } from "./Modals.js";
import { CodeBlock, MarkdownContent } from "./MarkdownContent.js";

const EXPIRY_OPTIONS: Array<{ value: string; label: string; hours: number | null }> = [
  { value: "24", label: "24 小时后过期", hours: 24 },
  { value: "168", label: "7 天后过期", hours: 168 },
  { value: "720", label: "30 天后过期", hours: 720 },
  { value: "never", label: "永久有效（直至手动撤销）", hours: null }
];

function isHttpProtocol(protocol: string): boolean {
  return protocol === "http:" || protocol === "https:";
}

function isTauriInternalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "tauri.localhost" || lower.endsWith(".tauri.localhost");
}

function deriveWorkbenchShareOrigin(candidate: string | null | undefined): string | null {
  const trimmed = candidate?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!isHttpProtocol(parsed.protocol) || isTauriInternalHostname(parsed.hostname)) {
      return null;
    }
    if (parsed.port === "17721" || parsed.port === "17722") {
      return `${parsed.protocol}//${parsed.hostname}:17723/`;
    }
    return `${parsed.origin}/`;
  } catch {
    return null;
  }
}

/**
 * 构建组织内只读分享链接：
 * - Web 端沿用当前可访问的 http(s) 地址；
 * - 桌面端或非 http(s) / tauri.localhost 场景优先基于中控/Web 门户可访问基地址生成，避免产生 `tauri://` 死链。
 * @author ding.shichen
 */
export function buildShareLink(
  shareId: string,
  options?: {
    isDesktop?: boolean;
    controlCenterUrl?: string | null;
    controlCenterPortalUrl?: string | null;
    currentHref?: string | null;
  }
): string {
  const href =
    options?.currentHref !== undefined
      ? options.currentHref
      : typeof window !== "undefined"
        ? window.location.href
        : null;

  let currentWebUrl: URL | null = null;
  if (href) {
    try {
      const parsed = new URL(href);
      if (isHttpProtocol(parsed.protocol) && !isTauriInternalHostname(parsed.hostname)) {
        currentWebUrl = parsed;
      }
    } catch {
      currentWebUrl = null;
    }
  }

  if (!options?.isDesktop && currentWebUrl) {
    currentWebUrl.search = "";
    currentWebUrl.hash = "";
    currentWebUrl.searchParams.set("share", shareId);
    return currentWebUrl.toString();
  }

  const resolvedBase =
    deriveWorkbenchShareOrigin(options?.controlCenterPortalUrl) ??
    deriveWorkbenchShareOrigin(options?.controlCenterUrl) ??
    (currentWebUrl ? `${currentWebUrl.origin}${currentWebUrl.pathname}` : null);

  if (resolvedBase) {
    const url = new URL(resolvedBase);
    url.search = "";
    url.hash = "";
    url.searchParams.set("share", shareId);
    return url.toString();
  }

  return `?share=${encodeURIComponent(shareId)}`;
}

/**
 * 判断当前用户是否具备撤销该分享链接的权限（仅有效链接的创建者、组织管理员或平台管理员可撤销）。
 * @author ding.shichen
 */
export function canRevokeOrgShare(
  item: Pick<OrgShareSummary, "status" | "creatorUserId">,
  currentUser: { id: string; platformRole?: string } | null | undefined,
  orgRole: string | null | undefined
): boolean {
  if (item.status !== "active" || !currentUser) {
    return false;
  }
  if (item.creatorUserId === currentUser.id) {
    return true;
  }
  return currentUser.platformRole === "platform_admin" || orgRole === "org_admin";
}

function summarizeToolResult(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  const raw = typeof result === "string" ? result : JSON.stringify(result);
  if (!raw) return undefined;
  return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw;
}

function buildOrgShareStatusLabel(item: OrgShareSummary): string {
  if (item.status === "revoked") return "已撤销";
  if (item.isExpired) return "已过期";
  return "有效";
}

function renderArtifactPreviewBody(artifact: ArtifactRecord, theme: "light" | "dark"): React.ReactNode {
  if (artifact.kind === "html" || artifact.kind === "svg") {
    return (
      <iframe
        title={artifact.title}
        sandbox="allow-scripts"
        srcDoc={enhanceArtifactSrcDoc(artifact.content, artifact.kind, theme)}
        className="h-80 w-full rounded-lg border-0 bg-canvas"
        style={{ colorScheme: theme }}
      />
    );
  }
  if (
    artifact.kind === "code" ||
    artifact.kind === "json" ||
    artifact.kind === "react" ||
    artifact.kind === "chart"
  ) {
    return (
      <CodeBlock
        code={artifact.content}
        language={
          artifact.language ||
          (artifact.kind === "react" ? "tsx" : artifact.kind === "chart" ? "json" : artifact.kind)
        }
      />
    );
  }
  return (
    <article
      className="font-editorial min-w-0 break-words text-sm leading-6 text-fg"
    >
      <MarkdownContent content={artifact.content} />
    </article>
  );
}

/**
 * 组织内受控只读分享弹窗：生成当前会话或指定 Artifact 的同组织只读分享链接并支持管理/撤销。
 * @author ding.shichen
 */
export const OrgShareModal: React.FC = () => {
  const {
    platformBridge,
    controlCenterUrl,
    controlCenterPortalUrl,
    currentUser,
    orgRole,
    shareModalOpen,
    shareModalKind,
    shareTargetArtifactId,
    closeShareModal,
    sessions,
    activeSessionId,
    activeWorkspaceId,
    messages,
    artifacts,
    environment,
    activeOrg,
    orgShares,
    orgSharesLoading,
    createOrgShare,
    loadOrgShares,
    revokeOrgShare,
    openSharedPreview,
    showToast
  } = useHarnessStore();

  const [scope, setScope] = useState<"mine" | "org">("org");
  const [expiryValue, setExpiryValue] = useState<string>("168");
  const [customTitle, setCustomTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [latestCreatedId, setLatestCreatedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [pendingRevokeShare, setPendingRevokeShare] = useState<OrgShareSummary | null>(null);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const targetArtifact = useMemo(() => {
    if (shareModalKind !== "artifact") return null;
    if (shareTargetArtifactId) {
      return artifacts.find((a) => a.artifactId === shareTargetArtifactId) ?? artifacts[0] ?? null;
    }
    return artifacts[0] ?? null;
  }, [shareModalKind, shareTargetArtifactId, artifacts]);

  useEffect(() => {
    if (!shareModalOpen) return;
    setErrorText(null);
    setLatestCreatedId(null);
    setPendingRevokeShare(null);
    const defaultTitle =
      shareModalKind === "artifact"
        ? targetArtifact?.title ?? "未命名产物"
        : activeSession?.title || "未命名对话";
    setCustomTitle(defaultTitle);
  }, [shareModalOpen, shareModalKind, targetArtifact?.artifactId, activeSession?.id]);

  useEffect(() => {
    if (!shareModalOpen) return;
    setPendingRevokeShare(null);
    void loadOrgShares(scope);
  }, [shareModalOpen, scope]);

  if (!shareModalOpen) return null;

  const resolveShareLink = (shareId: string) =>
    buildShareLink(shareId, {
      isDesktop: platformBridge?.isDesktop,
      controlCenterUrl: controlCenterUrl || platformBridge?.defaultControlCenterUrl,
      controlCenterPortalUrl:
        controlCenterPortalUrl || platformBridge?.defaultControlCenterPortalUrl
    });

  const canCreate =
    shareModalKind === "artifact"
      ? Boolean(targetArtifact)
      : Boolean(activeSessionId && messages.length > 0);

  const handleCopyLink = async (shareId: string) => {
    const ok = await copyTextToClipboard(resolveShareLink(shareId));
    if (ok) {
      setCopiedId(shareId);
      showToast("分享链接已复制到剪贴板");
      window.setTimeout(() => setCopiedId((prev) => (prev === shareId ? null : prev)), 1500);
    } else {
      showToast("复制失败，请手动复制分享链接。");
    }
  };

  const handleCreate = async () => {
    if (!canCreate || creating) return;
    setErrorText(null);
    setCreating(true);
    try {
      const chosenExpiry = EXPIRY_OPTIONS.find((item) => item.value === expiryValue);
      const expiresInHours = chosenExpiry ? chosenExpiry.hours : 168;
      const resolvedTitle = customTitle.trim() || (targetArtifact?.title ?? activeSession?.title ?? "只读分享");

      let snapshot: OrgShareSnapshotPayload;
      if (shareModalKind === "artifact" && targetArtifact) {
        snapshot = {
          kind: "artifact",
          artifact: targetArtifact
        };
      } else {
        const messageSnapshots: OrgShareMessageSnapshot[] = messages.map((msg) => ({
          id: msg.id,
          role: msg.role,
          text: msg.text,
          createdAt: msg.createdAt,
          toolCalls:
            msg.toolCalls && msg.toolCalls.length > 0
              ? msg.toolCalls.map((tc) => ({
                  toolName: tc.toolName,
                  status: tc.status,
                  durationMs: tc.durationMs,
                  isError: tc.isError,
                  resultPreview: summarizeToolResult(tc.result)
                }))
              : undefined
        }));
        snapshot = {
          kind: "session",
          sessionTitle: activeSession?.title || resolvedTitle,
          workspaceRoot: activeSession?.workspaceRoot ?? environment?.activeRoot,
          messages: messageSnapshots,
          artifacts
        };
      }

      const created = await createOrgShare({
        kind: shareModalKind,
        title: resolvedTitle,
        sourceWorkspaceId: activeWorkspaceId ?? undefined,
        sourceSessionId: activeSessionId ?? undefined,
        sourceArtifactId: targetArtifact?.artifactId,
        expiresInHours,
        snapshot
      });
      setLatestCreatedId(created.id);
      await handleCopyLink(created.id);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "创建只读分享失败。");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (shareId: string) => {
    setRevokingId(shareId);
    setErrorText(null);
    try {
      await revokeOrgShare(shareId);
      setPendingRevokeShare(null);
      showToast("分享链接已撤销");
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "撤销分享失败。");
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <>
    <ModalBackdrop
      title={shareModalKind === "artifact" ? "组织内分享产物（只读）" : "组织内分享会话（只读）"}
      onClose={closeShareModal}
      maxWidthClass="max-w-2xl"
    >
      <div className="space-y-4">
        <div
          className="flex items-start gap-2 rounded-xl p-3 text-xs bg-sidebar border border-subtle text-fg-secondary"
        >
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div>
            <div>
              仅限当前组织
              {activeOrg?.name ? `（${activeOrg.name}）` : ""}
              的已认证成员在登录后以只读方式查看。跨组织或未登录访问将被自动拦截并写入审计日志。
            </div>
          </div>
        </div>

        <div
          className="space-y-3 rounded-xl p-3.5 bg-canvas border border-subtle"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-xs font-medium">分享标题</span>
              <input
                type="text"
                data-testid="org-share-title-input"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="输入便于团队识别的分享标题"
                className="w-full rounded-lg px-2.5 py-1.5 text-xs outline-none bg-elevated border border-strong"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium">有效期</span>
              <Select
                aria-label="分享有效期"
                surface="elevated"
                controlSize="sm"
                fullWidth
                value={expiryValue}
                onValueChange={(val) => setExpiryValue(val)}
                className="border-strong"
                options={EXPIRY_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label
                }))}
              />
            </label>
          </div>

          {!canCreate && shareModalKind === "artifact" && (
            <div className="text-xs text-fg-muted">
              当前没有可分享的产物内容。
            </div>
          )}

          {errorText && (
            <div
              className="rounded-lg px-2.5 py-1.5 text-xs bg-danger/10 text-danger"
            >
              {errorText}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px] text-fg-muted">
              {shareModalKind === "artifact" && targetArtifact
                ? `目标产物：${targetArtifact.title}`
                : `包含 ${messages.length} 条消息、${artifacts.length} 个产物快照`}
            </div>
            <Button
              variant="primary"
              size="sm"
              data-testid="create-org-share-btn"
              disabled={!canCreate || creating}
              onClick={() => void handleCreate()}
              className="px-3"
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
              <span>生成只读链接</span>
            </Button>
          </div>

          {latestCreatedId && (
            <div
              data-testid="created-org-share-banner"
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs bg-sidebar border border-subtle"
            >
              <span className="font-code min-w-0 truncate">{resolveShareLink(latestCreatedId)}</span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleCopyLink(latestCreatedId)}
                  className="font-normal text-fg"
                >
                  {copiedId === latestCreatedId ? "已复制" : "复制"}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    closeShareModal();
                    void openSharedPreview(latestCreatedId);
                  }}
                  className="font-normal text-fg"
                >
                  打开预览
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium">分享记录</div>
            <div
              className="flex rounded-lg p-0.5 text-[11px] bg-hover"
            >
              <button
                type="button"
                onClick={() => setScope("org")}
                className={`rounded-md px-2 py-0.5 ${scope === "org" ? "bg-elevated" : "bg-transparent"}`}
              >
                全组织
              </button>
              <button
                type="button"
                onClick={() => setScope("mine")}
                className={`rounded-md px-2 py-0.5 ${scope === "mine" ? "bg-elevated" : "bg-transparent"}`}
              >
                我创建的
              </button>
            </div>
          </div>

          {orgSharesLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-fg-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>正在加载分享记录...</span>
            </div>
          ) : orgShares.length > 0 ? (
            <div className="space-y-2">
              {orgShares.map((item) => {
                const statusLabel = buildOrgShareStatusLabel(item);
                const isActive = item.status === "active" && !item.isExpired;
                return (
                  <div
                    key={item.id}
                    data-testid={`org-share-row-${item.id}`}
                    className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-xs bg-canvas border border-subtle"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium">{item.title}</span>
                        <span
                          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-elevated text-fg-secondary"
                        >
                          {item.kind === "artifact" ? "产物" : "会话"}
                        </span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                            isActive ? "bg-status-success-bg text-success" : "bg-hover text-fg-muted"
                          }`}
                        >
                          {statusLabel}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-fg-muted">
                        创建人：{item.creatorDisplayName} · 访问 {item.viewCount} 次 ·{" "}
                        {new Date(item.createdAt).toLocaleString("zh-CN")}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        title="只读预览"
                        aria-label={`预览分享 ${item.title}`}
                        disabled={!isActive}
                        onClick={() => {
                          closeShareModal();
                          void openSharedPreview(item.id);
                        }}
                        className="rounded-lg p-1.5 hover:bg-hover disabled:opacity-40"
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title="复制分享链接"
                        aria-label={`复制分享链接 ${item.title}`}
                        disabled={!isActive}
                        onClick={() => void handleCopyLink(item.id)}
                        className="rounded-lg p-1.5 hover:bg-hover disabled:opacity-40"
                      >
                        {copiedId === item.id ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                      {canRevokeOrgShare(item, currentUser, orgRole) && (
                        <button
                          type="button"
                          title="撤销分享链接"
                          aria-label={`撤销分享 ${item.title}`}
                          data-testid={`revoke-org-share-${item.id}`}
                          disabled={revokingId === item.id}
                          onClick={() => setPendingRevokeShare(item)}
                          className="rounded-lg p-1.5 hover:bg-hover disabled:opacity-50"
                        >
                          {revokingId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </ModalBackdrop>

    {pendingRevokeShare && (
      <ModalBackdrop
        title="确认撤销分享链接"
        onClose={() => {
          if (!revokingId) setPendingRevokeShare(null);
        }}
        maxWidthClass="max-w-md"
      >
        <div data-testid="org-share-revoke-confirm-dialog" className="space-y-4">
          <div className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/10 p-3 text-xs leading-relaxed text-danger">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              确定撤销分享「{pendingRevokeShare.title}」吗？撤销后，已分发的链接将立即失效，组织成员将无法继续查看。
            </span>
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={Boolean(revokingId)}
              data-testid="org-share-revoke-cancel-btn"
              onClick={() => setPendingRevokeShare(null)}
            >
              取消
            </Button>
            <Button
              variant="dangerSolid"
              size="sm"
              disabled={Boolean(revokingId)}
              data-testid="org-share-revoke-confirm-btn"
              onClick={() => void handleRevoke(pendingRevokeShare.id)}
            >
              {revokingId === pendingRevokeShare.id ? "正在撤销..." : "确认撤销"}
            </Button>
          </div>
        </div>
      </ModalBackdrop>
    )}
    </>
  );
};

/**
 * 组织内受控只读分享预览弹窗：展示跨成员只读会话轨迹或 Artifact 内容。
 * @author ding.shichen
 */
export const OrgSharePreviewModal: React.FC = () => {
  const {
    sharedPreviewOpen,
    sharedPreviewLoading,
    sharedPreviewError,
    sharedPreviewDetail,
    closeSharedPreview,
    theme
  } = useHarnessStore();

  if (!sharedPreviewOpen) return null;

  return (
    <ModalBackdrop
      title={sharedPreviewDetail ? `只读分享：${sharedPreviewDetail.title}` : "组织内只读分享预览"}
      onClose={closeSharedPreview}
      maxWidthClass="max-w-3xl"
    >
      {sharedPreviewLoading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在校验组织权限并加载只读快照...</span>
        </div>
      ) : sharedPreviewError ? (
        <div
          data-testid="org-share-preview-error"
          className="flex flex-col items-center gap-2 rounded-xl p-6 text-center text-xs bg-canvas border border-subtle"
        >
          <ShieldAlert className="h-6 w-6 text-warn" />
          <div className="text-sm font-medium">无法打开只读分享</div>
          <div className="text-fg-secondary">{sharedPreviewError}</div>
        </div>
      ) : sharedPreviewDetail ? (
        <div data-testid="org-share-preview-content" className="space-y-4">
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-sidebar border border-subtle text-fg-secondary"
          >
            <div className="flex items-center gap-1.5">
              <Lock className="h-3.5 w-3.5" />
              <span>只读快照 · 仅限当前组织成员查看</span>
            </div>
            <div className="flex items-center gap-3 text-[11px] text-fg-muted">
              <span className="flex items-center gap-1">
                <User className="h-3 w-3" />
                {sharedPreviewDetail.creatorDisplayName}
              </span>
              <span>查看 {sharedPreviewDetail.viewCount} 次</span>
              <span>{new Date(sharedPreviewDetail.createdAt).toLocaleString("zh-CN")}</span>
            </div>
          </div>

          {sharedPreviewDetail.snapshot.kind === "artifact" ? (
            <div
              className="rounded-xl p-4 bg-canvas border border-subtle"
            >
              <div className="mb-2 flex items-center gap-1.5 text-xs font-medium">
                <FileCode2 className="h-3.5 w-3.5" />
                <span>{sharedPreviewDetail.snapshot.artifact.title}</span>
              </div>
              {renderArtifactPreviewBody(sharedPreviewDetail.snapshot.artifact, theme)}
            </div>
          ) : (
            <div className="space-y-3">
              {sharedPreviewDetail.snapshot.messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`rounded-xl p-3 text-xs border border-subtle ${msg.role === "user" ? "bg-composer" : "bg-canvas"}`}
                >
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-fg-muted">
                    <span className="font-medium text-fg">
                      {msg.role === "user" ? "成员提问" : "智能体回复"}
                    </span>
                    <span>{new Date(msg.createdAt).toLocaleString("zh-CN")}</span>
                  </div>
                  <div className="min-w-0 break-words leading-6">
                    <MarkdownContent content={msg.text} />
                  </div>
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {msg.toolCalls.map((tc, idx) => (
                        <div
                          key={`${msg.id}-tc-${idx}`}
                          className="font-code flex items-center gap-1.5 rounded px-2 py-1 text-[11px] bg-elevated text-fg-secondary"
                        >
                          <Wrench className="h-3 w-3 shrink-0" />
                          <span className="truncate">{tc.toolName}</span>
                          {tc.durationMs !== undefined && (
                            <span className="text-fg-muted">{tc.durationMs}ms</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}

              {sharedPreviewDetail.snapshot.artifacts.length > 0 && (
                <div className="space-y-2 pt-2">
                  <div className="text-xs font-medium">关联产物快照</div>
                  {sharedPreviewDetail.snapshot.artifacts.map((art) => (
                    <div
                      key={art.artifactId}
                      className="rounded-xl p-3 bg-canvas border border-subtle"
                    >
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-medium">
                        <FileCode2 className="h-3.5 w-3.5" />
                        <span>{art.title}</span>
                      </div>
                      {renderArtifactPreviewBody(art, theme)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}
    </ModalBackdrop>
  );
};
