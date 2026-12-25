import React, { useEffect, useRef, useState } from "react";
import { Folder, Forward, Loader2, Play, Plug, X } from "lucide-react";
import type {
  AttachmentRef,
  WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type ForwardArtifactSource
} from "../store/useHarnessStore.js";
import {
  buildImagePreviewDataUrl,
  formatPreviewFileSize,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import {
  getLocalAttachmentMediaPreview,
  isVideoAttachment,
  subscribeLocalMediaPreview,
  type LocalAttachmentMediaEntry
} from "../utils/local-media-preview-cache.js";
import { isImageAttachment } from "./chat-thread/chat-thread-helpers.js";
import { resolveFileCardTypeLabel } from "./ChatArtifactCard.js";
import { FileTypeIcon, getFileIconKind, type FileIconKind } from "./FileTypeIcon.js";
import { ForwardArtifactPopover } from "./ForwardArtifactPopover.js";

export type FileCardTone =
  | "pdf"
  | "spreadsheet"
  | "word"
  | "presentation"
  | "markdown"
  | "code"
  | "data"
  | "archive"
  | "video"
  | "audio"
  | "image"
  | "neutral";

const ICON_KIND_TO_TONE: Record<FileIconKind, FileCardTone> = {
  pdf: "pdf",
  spreadsheet: "spreadsheet",
  word: "word",
  presentation: "presentation",
  markdown: "markdown",
  code: "code",
  html: "code",
  css: "code",
  xml: "code",
  data: "data",
  archive: "archive",
  video: "video",
  audio: "audio",
  image: "image",
  text: "neutral",
  unknown: "neutral"
};

const TONE_CLASS_MAP: Record<FileCardTone, string> = {
  pdf: "file-card-tone-pdf",
  spreadsheet: "file-card-tone-spreadsheet",
  word: "file-card-tone-word",
  presentation: "file-card-tone-presentation",
  markdown: "file-card-tone-markdown",
  code: "file-card-tone-code",
  data: "file-card-tone-data",
  archive: "file-card-tone-archive",
  video: "file-card-tone-video",
  audio: "file-card-tone-audio",
  image: "file-card-tone-image",
  neutral: "file-card-tone-neutral"
};

const EXT_ALIAS_MAP: Record<string, string> = {
  markdown: "MD",
  jpeg: "JPG",
  yaml: "YML",
  typescript: "TS",
  javascript: "JS",
  python: "PY",
  text: "TXT",
  quicktime: "MOV"
};

/**
 * 提取简短大写扩展名角标（最多 4 字符），用于文件类型小卡片的视觉识别。
 * @author ding.shichen
 */
export function extractFileExtBadge(name: string): string {
  const base = name.replaceAll("\\", "/").split("/").pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  const rawExt = base.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!rawExt) return "";
  const mapped = EXT_ALIAS_MAP[rawExt];
  if (mapped) return mapped;
  return rawExt.slice(0, 4).toUpperCase();
}

/**
 * 解析文件类型小卡片的语义色系类名、图标类别、角标与中文类型描述。
 * @author ding.shichen
 */
export function resolveFileCardVisualMeta(
  name: string,
  mimeType?: string
): {
  iconKind: FileIconKind;
  tone: FileCardTone;
  toneClass: string;
  extBadge: string;
  typeLabel: string;
} {
  const iconKind = getFileIconKind(name, mimeType);
  const tone = ICON_KIND_TO_TONE[iconKind];
  const extBadge = extractFileExtBadge(name);
  const typeLabel = resolveFileCardTypeLabel(name, mimeType);
  return {
    iconKind,
    tone,
    toneClass: TONE_CLASS_MAP[tone],
    extBadge,
    typeLabel
  };
}

export interface AttachmentThumbnailCardProps {
  attachment: AttachmentRef;
  /** composer: 输入框待发送区；message: 对话流中已发送用户消息 */
  mode: "composer" | "message";
  previewSessionId?: string;
  /** composer 模式下点击右上角 × 移除 */
  onRemove?: () => void;
  /** 点击卡片主体打开预览 */
  onOpenPreview?: (initialData?: WorkspaceFilePreviewResult | null) => void;
  /** message 模式下悬停浮现转发按钮 */
  forwardSource?: ForwardArtifactSource;
}

/**
 * 对话待发送区与已发送用户消息共用的 72×72 缩略预览小卡片：
 * - 图片：铺满缩略图预览（本地即时缓存优先，历史回放走预览接口）；
 * - 视频：当次上传会话铺满首帧缩略图 + 播放角标，刷新/历史降级为视频类型语义小卡片；
 * - 其他文件：彩色双主题语义文档小卡片（图标 + 扩展名角标 + 底部单行截断文件名）。
 *
 * @author ding.shichen
 */
export const AttachmentThumbnailCard: React.FC<AttachmentThumbnailCardProps> = ({
  attachment,
  mode,
  previewSessionId,
  onRemove,
  onOpenPreview,
  forwardSource
}) => {
  const client = useHarnessStore((s) => s.client);
  const isImage = isImageAttachment(attachment);
  const isVideo = !isImage && isVideoAttachment(attachment);
  const canPreview =
    Boolean(onOpenPreview) &&
    (isImage || isVideo || attachment.kind === "file");

  const [localMedia, setLocalMedia] = useState<LocalAttachmentMediaEntry | null>(() =>
    getLocalAttachmentMediaPreview({ id: attachment.id, path: attachment.path })
  );
  const [preview, setPreview] = useState<WorkspaceFilePreviewResult | null>(null);
  const [imgError, setImgError] = useState(false);
  const [forwardOpen, setForwardOpen] = useState(false);
  const forwardBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const refresh = () => {
      setLocalMedia(
        getLocalAttachmentMediaPreview({ id: attachment.id, path: attachment.path })
      );
    };
    refresh();
    return subscribeLocalMediaPreview(refresh);
  }, [attachment.id, attachment.path]);

  useEffect(() => {
    if (!isImage || !attachment.path || localMedia?.thumbnailUrl) {
      if (!isImage) setPreview(null);
      setImgError(false);
      return;
    }
    let cancelled = false;
    setImgError(false);
    void loadWorkspaceFilePreview(client, {
      path: attachment.path,
      sessionId: previewSessionId
    })
      .then((res) => {
        if (!cancelled) {
          setPreview(res);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreview(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attachment.path, client, isImage, localMedia?.thumbnailUrl, previewSessionId]);

  const effectiveImageSrc = isImage
    ? localMedia?.thumbnailUrl || buildImagePreviewDataUrl(preview)
    : null;
  const hasImageThumb = Boolean(isImage && effectiveImageSrc && !imgError);
  const hasVideoPoster = Boolean(isVideo && localMedia?.thumbnailUrl && !imgError);
  const visualMeta = resolveFileCardVisualMeta(
    attachment.name,
    attachment.mimeType ?? (isImage ? "image/*" : undefined)
  );
  const sizeLabel = formatPreviewFileSize(attachment.sizeBytes);
  const mediaKind = isImage ? "image" : isVideo ? "video" : attachment.kind;

  const primaryTestId =
    mode === "composer"
      ? "composer-attachment-preview-btn"
      : isImage
        ? "chat-image-attachment"
        : "chat-file-attachment";

  const primaryAriaLabel = isImage
    ? `预览图片 ${attachment.name}`
    : isVideo
      ? `预览视频 ${attachment.name}`
      : `预览附件 ${attachment.name}`;

  const nameTestId = mode === "message" ? "chat-artifact-card-title" : "attachment-card-name";

  const renderCardContent = () => {
    // 1. 图片全幅缩略图
    if (hasImageThumb && effectiveImageSrc) {
      return (
        <span
          data-testid="chat-image-thumbnail-frame"
          className="image-checkerboard image-checkerboard-sm relative flex h-full w-full items-center justify-center overflow-hidden rounded-[11px]"
        >
          <img
            data-testid="chat-image-thumbnail"
            src={effectiveImageSrc}
            alt={attachment.name}
            onError={() => setImgError(true)}
            className="h-full w-full object-cover transition-transform duration-200 group-hover/att:scale-[1.03]"
          />
          <span
            data-testid={nameTestId}
            className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-scrim px-1.5 py-0.5 text-center text-[10px] leading-tight text-on-solid opacity-0 transition-opacity group-hover/att:opacity-100 group-focus-within/att:opacity-100"
          >
            {attachment.name}
          </span>
        </span>
      );
    }

    // 2. 视频首帧缩略图 + 播放角标
    if (hasVideoPoster && localMedia?.thumbnailUrl) {
      return (
        <span
          data-testid="chat-video-thumbnail-frame"
          className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-[11px] bg-sidebar"
        >
          <img
            data-testid="chat-video-thumbnail"
            src={localMedia.thumbnailUrl}
            alt={attachment.name}
            onError={() => setImgError(true)}
            className="h-full w-full object-cover transition-transform duration-200 group-hover/att:scale-[1.03]"
          />
          <span
            aria-hidden="true"
            data-testid="chat-video-play-badge"
            className="pointer-events-none absolute flex h-6 w-6 items-center justify-center rounded-full bg-scrim text-on-solid"
          >
            <Play className="ml-0.5 h-3 w-3 fill-current" aria-hidden="true" />
          </span>
          <span
            data-testid={nameTestId}
            className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-scrim px-1.5 py-0.5 text-center text-[10px] leading-tight text-on-solid opacity-0 transition-opacity group-hover/att:opacity-100 group-focus-within/att:opacity-100"
          >
            {attachment.name}
          </span>
        </span>
      );
    }

    // 3. 目录 / 连接器等特殊非文件附件兜底
    if (attachment.kind === "folder" || attachment.kind === "connector") {
      return (
        <span className="flex h-full w-full flex-col items-center justify-between p-1.5">
          <span className="file-card-tone-neutral flex h-9 w-9 items-center justify-center rounded-lg">
            {attachment.kind === "folder" ? (
              <Folder className="h-4 w-4 text-current" aria-hidden="true" />
            ) : (
              <Plug className="h-4 w-4 text-current" aria-hidden="true" />
            )}
          </span>
          <span
            data-testid={nameTestId}
            className="w-full truncate text-center text-[10px] leading-tight text-fg-secondary"
          >
            {attachment.name}
          </span>
        </span>
      );
    }

    // 4. 彩色语义文档小卡片（含视频无首帧降级与图片加载失败降级）
    return (
      <span
        data-testid={isImage ? "chat-image-fallback" : isVideo ? "chat-video-fallback" : "chat-file-type-card"}
        className="flex h-full w-full flex-col items-center justify-between p-1.5"
      >
        <span
          className={`relative flex h-10 w-full items-center justify-center rounded-lg ${visualMeta.toneClass}`}
        >
          {isVideo ? (
            <span className="relative inline-flex items-center justify-center">
              <FileTypeIcon
                name={attachment.name}
                mimeType={attachment.mimeType ?? "video/*"}
                inheritColor
                className="h-5 w-5"
              />
              {localMedia?.videoUrl && (
                <span
                  aria-hidden="true"
                  data-testid="chat-video-play-badge"
                  className="absolute -bottom-1 -right-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-scrim text-on-solid"
                >
                  <Play className="ml-[1px] h-2 w-2 fill-current" aria-hidden="true" />
                </span>
              )}
            </span>
          ) : (
            <FileTypeIcon
              name={attachment.name}
              mimeType={attachment.mimeType ?? (isImage ? "image/*" : undefined)}
              inheritColor
              className="h-5 w-5"
            />
          )}
          {visualMeta.extBadge && (
            <span
              data-testid="attachment-card-ext-badge"
              className="absolute bottom-0.5 right-1 rounded px-1 text-[8px] font-semibold leading-tight tracking-tight bg-elevated/85 text-current"
            >
              {visualMeta.extBadge}
            </span>
          )}
        </span>
        <span
          data-testid={nameTestId}
          className="w-full truncate text-center text-[10px] font-medium leading-tight text-fg-secondary"
        >
          {attachment.name}
        </span>
      </span>
    );
  };

  return (
    <div
      data-testid={mode === "message" ? "chat-artifact-card" : "composer-attachment-card"}
      data-artifact-card-source={mode === "message" ? "attachment" : undefined}
      data-attachment-id={attachment.id}
      data-attachment-kind={attachment.kind}
      data-attachment-media-kind={mediaKind}
      data-attachment-tone={visualMeta.tone}
      data-video-poster={isVideo ? (hasVideoPoster ? "true" : "false") : undefined}
      title={attachment.name}
      className="group/att relative h-[72px] w-[72px] shrink-0 rounded-xl border border-subtle bg-elevated transition hover:border-strong"
    >
      {canPreview ? (
        <button
          type="button"
          data-testid={primaryTestId}
          title={attachment.name}
          aria-label={primaryAriaLabel}
          onClick={() => onOpenPreview?.(preview)}
          className="flex h-full w-full cursor-pointer items-center justify-center overflow-hidden rounded-[11px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {renderCardContent()}
          {sizeLabel && <span className="sr-only">{sizeLabel}</span>}
        </button>
      ) : (
        <div
          data-testid={mode === "message" ? primaryTestId : undefined}
          className="flex h-full w-full items-center justify-center overflow-hidden rounded-[11px]"
        >
          {renderCardContent()}
          {sizeLabel && <span className="sr-only">{sizeLabel}</span>}
        </div>
      )}

      {mode === "composer" && onRemove && (
        <button
          type="button"
          data-testid="composer-attachment-remove-btn"
          aria-label={`移除附件 ${attachment.name}`}
          title={`移除附件 ${attachment.name}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="absolute -right-1.5 -top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-strong bg-elevated text-fg-secondary opacity-0 shadow-popover transition hover:bg-hover hover:text-fg focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent group-hover/att:opacity-100 group-focus-within/att:opacity-100"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      )}

      {mode === "message" && forwardSource && (
        <>
          <button
            ref={forwardBtnRef}
            type="button"
            data-testid="artifact-card-forward-btn"
            aria-label="转发"
            title="转发"
            aria-expanded={forwardOpen}
            onClick={(e) => {
              e.stopPropagation();
              setForwardOpen((v) => !v);
            }}
            className={`absolute -right-1.5 -top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-strong bg-elevated text-fg-secondary shadow-popover transition hover:bg-hover hover:text-fg focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              forwardOpen
                ? "opacity-100"
                : "opacity-0 group-hover/att:opacity-100 group-focus-within/att:opacity-100"
            }`}
          >
            <Forward className="h-2.5 w-2.5" aria-hidden="true" />
          </button>

          <ForwardArtifactPopover
            open={forwardOpen}
            anchorRef={forwardBtnRef}
            source={forwardSource}
            onClose={() => setForwardOpen(false)}
          />
        </>
      )}
    </div>
  );
};

export interface UploadingAttachmentCardProps {
  uploadingCount: number;
  onCancel?: () => void;
}

/**
 * 上传中同尺寸 72×72 加载占位小卡片，带旋转状态与右上角取消按钮。
 * @author ding.shichen
 */
export const UploadingAttachmentCard: React.FC<UploadingAttachmentCardProps> = ({
  uploadingCount,
  onCancel
}) => {
  const statusLabel =
    uploadingCount <= 1 ? "上传中" : `上传 ${uploadingCount} 项`;
  const srLabel =
    uploadingCount <= 1 ? "正在上传文件..." : `正在上传 ${uploadingCount} 个文件...`;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={srLabel}
      data-testid="composer-upload-loading"
      className="group/att relative flex h-[72px] w-[72px] shrink-0 flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-strong bg-sidebar px-1.5 text-fg-secondary"
    >
      <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
      <span className="w-full truncate text-center text-[10px] leading-tight text-fg-secondary">
        {statusLabel}
      </span>
      <span className="sr-only">{srLabel}</span>
      {onCancel && (
        <button
          type="button"
          data-testid="composer-upload-cancel-btn"
          aria-label="取消上传"
          title="取消上传"
          onClick={onCancel}
          className="absolute -right-1.5 -top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-strong bg-elevated text-fg-muted shadow-popover transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      )}
    </div>
  );
};
