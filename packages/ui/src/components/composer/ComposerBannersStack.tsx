import React, { useEffect, useState } from "react";
import {
  Clock,
  CornerUpLeft,
  Folder,
  FolderPlus,
  Loader2,
  Monitor,
  Users,
  WifiOff,
  X
} from "lucide-react";
import type {
  AttachmentRef,
  ModelConfig,
  SessionControlState,
  WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import { Button } from "../../primitives/index.js";
import type {
  PendingInterruptState,
  SessionControlRole,
  SettingsSection,
  TakenOverByInfo
} from "../../store/useHarnessStore.js";
import { formatPreviewFileSize } from "../../utils/file-preview.js";
import {
  getLocalAttachmentMediaPreview,
  subscribeLocalMediaPreview
} from "../../utils/local-media-preview-cache.js";
import {
  AttachmentThumbnailCard,
  resolveFileCardVisualMeta,
  UploadingAttachmentCard
} from "../AttachmentThumbnailCard.js";
import {
  buildEditableContextMenuItems,
  useOptionalContextMenu
} from "../ContextMenu.js";
import { BotIdentityTag, ParticipantAvatarView } from "../BotAvatar.js";
import { FileTypeIcon } from "../FileTypeIcon.js";
import type { AtCandidateItem, SlashPaletteItem } from "./composer-command-utils.js";
import { splitFilePathForDisplay } from "./composer-inline-tokens.js";

export interface ComposerBannersStackProps {
  activeSessionId: string | null;
  controlRole: SessionControlRole;
  isRemoteReadOnly: boolean;
  remoteTakeoverClosed: boolean;
  isAwaitingInterrupt: boolean;
  isRunning: boolean;
  awaitingKind: string;
  awaitingNoticeText: string;
  showBrowser: boolean;
  sessionControlTakenOverBy: TakenOverByInfo | null;
  activeSessionControl: SessionControlState | null;
  takeoverConfirmOpen: boolean;
  setTakeoverConfirmOpen: (open: boolean) => void;
  takingOverControl: boolean;
  takeoverSessionControl: () => Promise<boolean>;
  pendingInterrupt: PendingInterruptState | null;
  openBrowserPanel: (surface?: "browser" | "desktop") => void;
  isCloudOfflineReadOnly: boolean;
  retrySessionSync: () => Promise<void>;
  pendingAttachments: AttachmentRef[];
  uploadingCount: number;
  onCancelUpload?: () => void;
  removePendingAttachment: (id: string) => void;
  openFilePreview: (target: {
    path: string;
    name?: string;
    mimeType?: string;
    sizeBytes?: number;
    sessionId?: string;
    initialData?: WorkspaceFilePreviewResult;
  }) => void;
  uploadError: string | null;
  setUploadError: (err: string | null) => void;
  folderPromptOpen: boolean;
  folderInputRef: React.RefObject<HTMLInputElement | null>;
  folderInput: string;
  setFolderInput: (v: string) => void;
  folderError: string | null;
  setFolderError: (v: string | null) => void;
  mountingFolder: boolean;
  closeFolderPrompt: () => void;
  handleMountFolderSubmit: () => Promise<void>;
  visionUnsupported: boolean;
  activeModel: ModelConfig | undefined;
  visionModels: ModelConfig[];
  setActiveModel: (modelId: string) => Promise<void>;
  setModalOpen: (modal: "search" | "customize" | "routines" | "settings" | "sideChat", open: boolean) => void;
  showModelWarning: boolean;
  setModelWarning: (open: boolean) => void;
  openSettings: (section?: SettingsSection) => void;
  isCloudImSession: boolean;
  isSessionReadOnly: boolean;
  composerReplyTarget: {
    messageId: string;
    senderName: string;
    snippet: string;
  } | null;
  setComposerReplyTarget: (target: null) => void;
  focusComposerInput: (moveCaretToEnd?: boolean) => void;
  showToast: (msg: string) => void;
}

/**
 * 输入框上方提示与状态横幅栈（远端接管控制条、中断等待条、离线告警、附件队列、目录挂载条、模型校验及 IM 引用条）。
 * @author ding.shichen
 */
export const ComposerBannersStack: React.FC<ComposerBannersStackProps> = ({
  activeSessionId,
  controlRole,
  isRemoteReadOnly,
  remoteTakeoverClosed,
  isAwaitingInterrupt,
  isRunning,
  awaitingKind,
  awaitingNoticeText,
  showBrowser,
  sessionControlTakenOverBy,
  activeSessionControl,
  takeoverConfirmOpen,
  setTakeoverConfirmOpen,
  takingOverControl,
  takeoverSessionControl,
  pendingInterrupt,
  openBrowserPanel,
  isCloudOfflineReadOnly,
  retrySessionSync,
  pendingAttachments,
  uploadingCount,
  onCancelUpload,
  removePendingAttachment,
  openFilePreview,
  uploadError,
  setUploadError,
  folderPromptOpen,
  folderInputRef,
  folderInput,
  setFolderInput,
  folderError,
  setFolderError,
  mountingFolder,
  closeFolderPrompt,
  handleMountFolderSubmit,
  visionUnsupported,
  activeModel,
  visionModels,
  setActiveModel,
  setModalOpen,
  showModelWarning,
  setModelWarning,
  openSettings,
  isCloudImSession,
  isSessionReadOnly,
  composerReplyTarget,
  setComposerReplyTarget,
  focusComposerInput,
  showToast
}) => {
  const ctxMenu = useOptionalContextMenu();

  return (
    <>
      {/* 远端控制权状态条（只读跟随或已被其他设备接管；Human Takeover 挂起时允许跨设备直接接手，不弹控制权拦截） */}
      {isRemoteReadOnly && awaitingKind !== "takeover" && (
        <div
          role="status"
          data-testid={
            controlRole === "taken_over"
              ? "remote-control-taken-over-banner"
              : "remote-control-observer-banner"
          }
          className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3 py-1.5 text-xs bg-sidebar border border-strong text-fg-secondary"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Monitor className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0 truncate text-fg">
              {controlRole === "taken_over"
                ? sessionControlTakenOverBy?.deviceLabel
                  ? `已在其他设备（${sessionControlTakenOverBy.deviceLabel}）被接管`
                  : "已在其他设备被接管"
                : activeSessionControl?.controllerDeviceLabel
                  ? `正在其他设备（${activeSessionControl.controllerDeviceLabel}）${
                      isAwaitingInterrupt ? "等待处理" : "运行"
                    }`
                  : isAwaitingInterrupt
                    ? "正在其他设备等待处理"
                    : "正在其他设备运行"}
            </span>
          </div>
          {remoteTakeoverClosed ? (
            <span className="shrink-0 text-[11px] text-fg-muted">未开放远程接管</span>
          ) : !takeoverConfirmOpen ? (
            <Button
              variant="primary"
              size="xs"
              data-testid={
                controlRole === "taken_over"
                  ? "remote-control-reclaim-btn"
                  : "remote-control-takeover-btn"
              }
              disabled={takingOverControl}
              onClick={() => setTakeoverConfirmOpen(true)}
              className="shrink-0 px-2.5"
            >
              {controlRole === "taken_over" ? "重新接管此会话" : "接管此会话"}
            </Button>
          ) : (
            <div
              data-testid="remote-control-confirm-bar"
              className="flex shrink-0 items-center gap-1.5"
            >
              <span className="text-[11px] text-fg-muted">接管后原设备将变为只读</span>
              <Button
                variant="primary"
                size="xs"
                data-testid="remote-control-confirm-btn"
                disabled={takingOverControl}
                onClick={() => {
                  void takeoverSessionControl().then((ok) => {
                    if (ok) setTakeoverConfirmOpen(false);
                  });
                }}
                className="px-2.5"
              >
                {takingOverControl ? "接管中..." : "确认接管"}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                data-testid="remote-control-cancel-btn"
                disabled={takingOverControl}
                onClick={() => setTakeoverConfirmOpen(false)}
                className="font-normal"
              >
                取消
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Pending Interrupt Guidance Strip */}
      {isAwaitingInterrupt &&
        !isRunning &&
        (!isRemoteReadOnly || awaitingKind === "takeover") && (
        <div
          role="status"
          data-testid="composer-interrupt-guard"
          className="mb-2 flex items-center gap-2 rounded-2xl px-3 py-1.5 text-xs bg-sidebar border border-strong text-fg-secondary"
        >
          <Clock
            className="h-3.5 w-3.5 shrink-0 text-accent"
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate">{awaitingNoticeText}</span>
          {awaitingKind === "takeover" && !showBrowser && (
            <button
              type="button"
              data-testid="composer-reopen-takeover-btn"
              onClick={() =>
                openBrowserPanel(
                  pendingInterrupt?.kind === "takeover" && pendingInterrupt.target === "desktop"
                    ? "desktop"
                    : "browser"
                )
              }
              className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] font-medium text-accent transition hover:bg-hover"
            >
              打开接管画面
            </button>
          )}
        </div>
      )}

      {isCloudOfflineReadOnly && (
        <div
          role="status"
          data-testid="composer-offline-readonly-guard"
          className="mb-2 flex items-center justify-between gap-2 rounded-2xl border border-strong bg-status-warn-bg px-3 py-1.5 text-xs text-fg"
        >
          <span className="flex min-w-0 items-center gap-2">
            <WifiOff className="h-3.5 w-3.5 shrink-0 text-status-warn-fg" aria-hidden="true" />
            <span className="truncate">当前网络已离线，仅可查看已加载内容。</span>
          </span>
          <button
            type="button"
            data-testid="composer-offline-retry-btn"
            onClick={() => void retrySessionSync()}
            className="shrink-0 rounded-lg border border-subtle bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-hover"
          >
            重试连接
          </button>
        </div>
      )}

      {/* Pending Attachments & Upload Progress Bar */}
      {(pendingAttachments.length > 0 || uploadingCount > 0) && (
        <div className="mb-2 flex flex-wrap items-start gap-2 pt-1" data-testid="composer-attachments-bar">
          {pendingAttachments.map((att) => (
            <AttachmentThumbnailCard
              key={att.id}
              attachment={att}
              mode="composer"
              previewSessionId={activeSessionId ?? undefined}
              onRemove={() => removePendingAttachment(att.id)}
              onOpenPreview={(initialData) =>
                openFilePreview({
                  path: att.path,
                  name: att.name,
                  mimeType: att.mimeType,
                  sizeBytes: att.sizeBytes,
                  sessionId: activeSessionId ?? undefined,
                  ...(initialData ? { initialData } : {})
                })
              }
            />
          ))}
          {uploadingCount > 0 && (
            <UploadingAttachmentCard
              uploadingCount={uploadingCount}
              onCancel={onCancelUpload}
            />
          )}
        </div>
      )}

      {uploadError && (
        <div
          role="alert"
          data-testid="composer-upload-error"
          className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-diff-del-bg border border-diff-del-fg text-diff-del-fg"
        >
          <span className="min-w-0 break-words">{uploadError}</span>
          <button
            type="button"
            aria-label="关闭上传错误提示"
            title="关闭上传错误提示"
            onClick={() => setUploadError(null)}
            className="shrink-0 rounded-md p-0.5 transition hover:bg-hover"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {folderPromptOpen && (
        <div
          data-testid="folder-mount-bar"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeFolderPrompt();
            }
          }}
          className={`mb-2 space-y-1.5 rounded-xl px-3 py-2 text-xs bg-elevated border ${folderError ? "border-diff-del-fg" : "border-strong"}`}
        >
          <div className="flex items-center gap-2">
            <FolderPlus
              className="h-3.5 w-3.5 shrink-0 text-fg-muted"
              aria-hidden="true"
            />
            <input
              ref={folderInputRef}
              type="text"
              autoFocus
              readOnly={mountingFolder}
              aria-label="工作区目录路径"
              aria-invalid={Boolean(folderError)}
              aria-describedby={folderError ? "folder-mount-error" : undefined}
              value={folderInput}
              onChange={(e) => {
                setFolderInput(e.target.value);
                if (folderError) setFolderError(null);
              }}
              onContextMenu={(e) => {
                if (!ctxMenu) return;
                ctxMenu.openContextMenu(
                  e,
                  buildEditableContextMenuItems(e.currentTarget, { onToast: showToast })
                );
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleMountFolderSubmit();
                }
              }}
              placeholder="输入本地或容器内的工作区目录路径..."
              className="min-w-0 flex-1 bg-transparent outline-none text-fg"
            />
            <button
              type="button"
              disabled={mountingFolder}
              aria-busy={mountingFolder || undefined}
              onClick={() => void handleMountFolderSubmit()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 font-medium text-on-solid transition disabled:cursor-not-allowed disabled:opacity-60 bg-accent"
            >
              {mountingFolder && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              <span>{mountingFolder ? "正在挂载..." : "挂载"}</span>
            </button>
            <button
              type="button"
              disabled={mountingFolder}
              aria-label="取消挂载文件夹"
              title="取消挂载文件夹 (Esc)"
              onClick={closeFolderPrompt}
              className="shrink-0 rounded-md p-1 transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {folderError && (
            <div
              id="folder-mount-error"
              role="alert"
              data-testid="folder-mount-error"
              className="break-words rounded-lg px-2.5 py-1 text-[11px] bg-diff-del-bg text-diff-del-fg"
            >
              {folderError}
            </div>
          )}
        </div>
      )}

      {visionUnsupported && activeModel && (
        <div
          role="alert"
          data-testid="vision-unsupported-warning"
          className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-diff-del-bg border border-diff-del-fg text-fg"
        >
          <span>
            当前模型 <strong>{activeModel.label}</strong> 不支持读图，请切换支持读图的模型或在设置中开启读图能力。
          </span>
          <div className="flex items-center gap-1.5">
            {visionModels[0] && (
              <button
                type="button"
                onClick={() => void setActiveModel(visionModels[0]!.id)}
                className="shrink-0 rounded-lg px-2.5 py-1 font-medium text-on-solid bg-accent"
              >
                切换为 {visionModels[0]!.label}
              </button>
            )}
            <button
              type="button"
              onClick={() => openSettings("providers")}
              className="shrink-0 rounded-lg px-2.5 py-1 font-medium hover:bg-hover bg-elevated border border-subtle"
            >
              去设置开启读图
            </button>
          </div>
        </div>
      )}

      {showModelWarning && (
        <div
          className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-accent-soft border border-accent text-fg"
        >
          <span>暂未配置可用模型</span>
          <button
            type="button"
            onClick={() => {
              setModelWarning(false);
              openSettings("providers");
            }}
            className="shrink-0 rounded-lg px-2.5 py-1 font-medium text-on-solid bg-accent"
          >
            前往设置
          </button>
        </div>
      )}

      {/* #361 Bot 与群聊引用回复条（置于输入框上方，可一键取消，不写入 > 引用符） */}
      {isCloudImSession && !isSessionReadOnly && composerReplyTarget && (
        <div
          data-testid="composer-reply-bar"
          className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-1.5 text-xs text-fg-secondary"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
            <span className="min-w-0 truncate">
              <span className="font-medium text-fg">{composerReplyTarget.senderName}：</span>
              <span>{composerReplyTarget.snippet}</span>
            </span>
          </div>
          <button
            type="button"
            data-testid="composer-reply-cancel-btn"
            aria-label="取消引用"
            onClick={() => {
              setComposerReplyTarget(null);
              focusComposerInput();
            }}
            className="shrink-0 rounded-md p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  );
};

interface ComposerAutocompleteMenusProps {
  paletteDismissed: boolean;
  isGroupChatSession: boolean;
  atCandidates: AtCandidateItem[];
  activeMenu: "plus" | "at" | "slash" | null;
  slashItems: SlashPaletteItem[];
  slashMenuRef: React.RefObject<HTMLDivElement | null>;
  itemCls: (menu: "plus" | "at" | "slash", i: number, base: string) => string;
  onSelectAtCandidate: (candidate: AtCandidateItem) => void;
  handleSlashExecute: (item: SlashPaletteItem) => void;
}

/**
 * `@` 成员/文件路径补全浮层与 `/` 斜杠命令面板。
 * @author ding.shichen
 */
export const ComposerAutocompleteMenus: React.FC<ComposerAutocompleteMenusProps> = ({
  paletteDismissed,
  isGroupChatSession,
  atCandidates,
  activeMenu,
  slashItems,
  slashMenuRef,
  itemCls,
  onSelectAtCandidate,
  handleSlashExecute
}) => {
  const [mediaTick, setMediaTick] = useState(0);
  const hasAttachmentCandidates = atCandidates.some((c) => c.group === "attachment");

  useEffect(() => {
    if (activeMenu !== "at" || !hasAttachmentCandidates) return;
    return subscribeLocalMediaPreview(() => setMediaTick((n) => n + 1));
  }, [activeMenu, hasAttachmentCandidates]);

  return (
  <>
    {activeMenu === "at" && atCandidates.length > 0 && !paletteDismissed && (
      <div
        data-testid={isGroupChatSession ? "group-mention-menu" : "file-mention-menu"}
        className={
          isGroupChatSession
            ? "slim-scroll absolute bottom-16 left-10 z-30 max-h-64 w-72 overflow-y-auto rounded-xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
            : "slim-scroll absolute bottom-16 left-10 z-30 max-h-64 w-96 max-w-[calc(100%-2.5rem)] overflow-y-auto rounded-xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
        }
      >
        {atCandidates.map((cand, i) => {
          const prev = i > 0 ? atCandidates[i - 1] : undefined;
          const showGroupHeader = hasAttachmentCandidates && cand.group && cand.group !== prev?.group;
          const groupTitle =
            cand.group === "attachment"
              ? "当前附件"
              : cand.group === "member"
                ? "成员"
                : "工作区文件";

          const isAttachmentCand = cand.group === "attachment" && Boolean(cand.attachment);
          const fileParts =
            !cand.avatarKind && !isAttachmentCand ? splitFilePathForDisplay(cand.label) : null;
          const attVisual =
            isAttachmentCand && cand.attachment
              ? resolveFileCardVisualMeta(
                  cand.attachment.name,
                  cand.attachment.mimeType ?? (cand.attachment.kind === "image" ? "image/*" : undefined)
                )
              : null;
          const attLocalThumb =
            isAttachmentCand && cand.attachment && mediaTick >= 0
              ? getLocalAttachmentMediaPreview({
                  id: cand.attachment.id,
                  path: cand.attachment.path
                })?.thumbnailUrl
              : undefined;
          const attSizeLabel =
            isAttachmentCand && cand.attachment
              ? formatPreviewFileSize(cand.attachment.sizeBytes)
              : null;

          return (
            <React.Fragment key={cand.key}>
              {showGroupHeader && (
                <>
                  {i > 0 && <div className="my-1 border-t border-subtle" />}
                  <div
                    data-testid={`at-menu-group-${cand.group}`}
                    className="px-2.5 py-1 text-[10px] font-medium text-fg-muted"
                  >
                    {groupTitle}
                  </div>
                </>
              )}
              <button
                type="button"
                title={cand.avatarKind ? undefined : cand.label}
                data-file-path={cand.avatarKind ? undefined : cand.insertName}
                data-testid={
                  isAttachmentCand && cand.attachment
                    ? `at-attachment-option-${cand.attachment.id}`
                    : isGroupChatSession
                      ? `group-mention-option-${cand.insertName}`
                      : undefined
                }
                onMouseDown={(e) => {
                  // 防止点击候选按钮时输入框失焦导致选区丢失
                  e.preventDefault();
                }}
                onClick={() => onSelectAtCandidate(cand)}
                className={itemCls(
                  "at",
                  i,
                  "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
                )}
              >
                {isAttachmentCand && cand.attachment && attVisual ? (
                  <>
                    {attLocalThumb ? (
                      <img
                        src={attLocalThumb}
                        alt=""
                        aria-hidden="true"
                        className="h-5 w-5 shrink-0 rounded object-cover border border-subtle"
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded ${attVisual.toneClass}`}
                      >
                        <FileTypeIcon
                          name={cand.attachment.name}
                          mimeType={
                            cand.attachment.mimeType ??
                            (cand.attachment.kind === "image" ? "image/*" : undefined)
                          }
                          inheritColor
                          className="h-3 w-3"
                        />
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate font-medium text-fg">
                      {cand.attachment.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-fg-muted">
                      {[attVisual.typeLabel, attSizeLabel].filter(Boolean).join(" · ")}
                    </span>
                  </>
                ) : cand.avatarKind === "all" ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent"
                    >
                      <Users className="h-3 w-3" aria-hidden="true" />
                    </span>
                    <span className="truncate font-medium text-fg">{cand.label}</span>
                  </>
                ) : cand.avatarKind ? (
                  <>
                    <ParticipantAvatarView
                      type={cand.avatarKind}
                      seed={cand.seed}
                      avatar={cand.avatar}
                      name={cand.label}
                      size="sm"
                      className={cand.description ? "mt-0.5 self-start" : undefined}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-fg">{cand.label}</span>
                        {cand.avatarKind === "bot" && (
                          <BotIdentityTag testId={`group-mention-bot-badge-${cand.insertName}`} />
                        )}
                      </span>
                      {cand.description && (
                        <span
                          data-testid={`group-mention-bot-desc-${cand.insertName}`}
                          className="mt-0.5 block truncate text-[11px] text-fg-muted"
                        >
                          {cand.description}
                        </span>
                      )}
                    </span>
                  </>
                ) : (
                  <>
                    {cand.isDirectory ? (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />
                    ) : (
                      <FileTypeIcon name={fileParts!.name} className="h-3.5 w-3.5" />
                    )}
                    <span className="shrink-0 max-w-[55%] truncate font-medium text-fg">
                      {fileParts!.name}
                    </span>
                    {fileParts!.parentDir && (
                      <span className="min-w-0 flex-1 truncate text-right font-code text-[11px] text-fg-muted">
                        /{fileParts!.parentDir}
                      </span>
                    )}
                  </>
                )}
              </button>
            </React.Fragment>
          );
        })}
      </div>
    )}

    {activeMenu === "slash" && (
      <div
        ref={slashMenuRef}
        aria-label="斜杠命令面板"
        data-testid="composer-slash-palette"
        className="slim-scroll absolute bottom-16 left-10 z-30 max-h-72 w-96 max-w-[calc(100%-2.5rem)] overflow-y-auto rounded-xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
      >
        {slashItems.map((c, i) => {
          const prev = i > 0 ? slashItems[i - 1] : undefined;
          const isModeCommand = c.kind === "command" && c.group === "mode";
          const isFirstMode =
            isModeCommand && (prev?.kind !== "command" || prev.group !== "mode");
          const isFirstSkill =
            c.kind === "skill" && prev?.kind !== "skill";
          const primaryText = c.kind === "command" ? (c.label ?? c.cmd.trim()) : c.cmd;
          return (
            <React.Fragment key={c.key}>
              {isFirstMode && (
                <>
                  {i > 0 && <div className="my-1 border-t border-subtle" />}
                  <div className="flex items-center justify-between px-2.5 py-1 text-[10px] font-medium text-fg-muted">
                    <span>权限模式</span>
                  </div>
                </>
              )}
              {isFirstSkill && (
                <>
                  {i > 0 && <div className="my-1 border-t border-subtle" />}
                  <div className="px-2.5 py-1 text-[10px] font-medium text-fg-muted">
                    技能
                  </div>
                </>
              )}
              <button
                type="button"
                data-testid={
                  c.kind === "skill"
                    ? `slash-skill-item-${c.skillId}`
                    : isModeCommand
                      ? `slash-mode-item-${c.cmd.trim().replace(/^\//, "")}`
                      : undefined
                }
                data-policy-locked={c.kind === "command" && c.policyLocked ? "true" : undefined}
                onClick={() => void handleSlashExecute(c)}
                className={itemCls(
                  "slash",
                  i,
                  `flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left${
                    c.kind === "command" && c.policyLocked ? " opacity-65" : ""
                  }`
                )}
              >
                <span
                  className={`font-code shrink-0 whitespace-nowrap font-medium ${
                    c.kind === "skill" ? "max-w-[55%] truncate" : ""
                  }`}
                >
                  {primaryText}
                </span>
                <span className="flex min-w-0 items-center justify-end gap-1.5">
                  {c.kind === "command" && c.policyLocked && (
                    <span
                      data-testid={`slash-mode-locked-${c.cmd.trim().replace(/^\//, "")}`}
                      className="shrink-0 rounded border border-subtle bg-sidebar px-1.5 py-0.5 text-[10px] text-fg-muted"
                    >
                      策略已锁定
                    </span>
                  )}
                  {c.kind === "skill" && c.allowedTools && c.allowedTools.length > 0 && (
                    <span
                      data-testid={`slash-skill-tools-${c.skillId}`}
                      title={`allowed-tools: ${c.allowedTools.join(", ")}`}
                      className="font-code shrink-0 rounded border border-subtle bg-sidebar px-1 py-0.5 text-[10px] text-fg-secondary"
                    >
                      {c.allowedTools.length <= 2
                        ? c.allowedTools.join(", ")
                        : `${c.allowedTools.slice(0, 2).join(", ")} +${c.allowedTools.length - 2}`}
                    </span>
                  )}
                  <span className="min-w-0 truncate text-[11px] text-fg-muted">
                    {c.kind === "skill" && c.displayName ? `${c.displayName} · ${c.desc}` : c.desc}
                  </span>
                </span>
              </button>
            </React.Fragment>
          );
        })}
      </div>
    )}
  </>
  );
};
