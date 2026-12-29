import React, { useEffect, useRef, useState } from "react";
import { Forward } from "lucide-react";
import {
  inferMimeTypeFromFilename,
  isMarkdownFilename,
  type ArtifactDeliveryRole,
  type ArtifactRecord,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type ForwardArtifactSource
} from "../store/useHarnessStore.js";
import { ARTIFACT_KIND_LABEL } from "../utils/artifact-preview.js";
import { sanitizeUserVisiblePath } from "../utils/library-provenance.js";
import {
  buildImagePreviewDataUrl,
  formatPreviewFileSize,
  loadWorkspaceFilePreview
} from "../utils/file-preview.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { ForwardArtifactPopover } from "./ForwardArtifactPopover.js";

/**
 * 推导文件或附件的简体中文类型标签，避免在卡片二级标题暴露裸英文枚举。
 * @author ding.shichen
 */
export function resolveFileCardTypeLabel(name: string, mimeType?: string): string {
  const inferredMime = inferMimeTypeFromFilename(name);
  const mime =
    inferredMime !== "application/octet-stream" && inferredMime !== "text/plain"
      ? inferredMime
      : mimeType?.split(";")[0]?.trim().toLowerCase() || inferredMime;
  if (isMarkdownFilename(name, mime)) return "Markdown";
  if (/\.(?:html?|xhtml)$/i.test(name) || mime === "text/html") return "网页";
  if (/\.(?:css|scss|sass|less)$/i.test(name) || mime === "text/css") return "样式表";
  if (/\.xml$/i.test(name) || mime === "application/xml" || mime === "text/xml") return "XML";
  if (/\.jsonl?$/i.test(name) || mime === "application/json") return "JSON";
  if (/\.ya?ml$/i.test(name) || /\/(?:x-)?yaml$/.test(mime)) return "YAML";
  if (/\.(?:toml|ini|conf|env)$/i.test(name)) return "配置";
  if (/\.(?:docx?|odt|rtf)$/i.test(name) || /msword|wordprocessingml|opendocument\.text|\/rtf$/.test(mime)) {
    return "文档";
  }
  if (/\.(?:xlsx?|ods|[ct]sv)$/i.test(name) || /excel|spreadsheet|\/csv$/.test(mime)) {
    return "表格";
  }
  if (/\.(?:pptx?|odp)$/i.test(name) || /powerpoint|presentation/.test(mime)) {
    return "演示文稿";
  }
  if (/\.pdf$/i.test(name) || mime === "application/pdf") return "PDF";
  if (/\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz)$/i.test(name) || /zip|rar|compressed|x-tar|x-xz/.test(mime)) {
    return "压缩包";
  }
  if (mime.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(name)) {
    return "图片";
  }
  if (mime.startsWith("audio/")) return "音频";
  if (mime.startsWith("video/")) return "视频";
  if (/\.(?:[cm]?[jt]sx?|vue|svelte|py|rs|go|java|kt|c|cpp|h|cs|rb|php|sh|ps1|sql)$/i.test(name)) {
    return "代码";
  }
  if (mime.startsWith("text/")) return "文本";
  return "文件";
}

/**
 * 构建结构化产物的单行二级标题（类型 + 可选语言/版本号）。
 * @author ding.shichen
 */
export function buildArtifactCardSubtitle(
  artifact: ArtifactRecord,
  options?: { showVersion?: boolean; projectName?: string; taskTitle?: string }
): string {
  const parts: string[] = [ARTIFACT_KIND_LABEL[artifact.kind] ?? "文档"];
  if (artifact.kind === "code" && artifact.language?.trim()) {
    parts.push(artifact.language.trim());
  }
  if (options?.taskTitle?.trim()) {
    parts.push(options.taskTitle.trim());
  } else if (options?.projectName?.trim()) {
    parts.push(options.projectName.trim());
  }
  if (options?.showVersion) {
    parts.push(`v${artifact.version}`);
  }
  return parts.join(" · ");
}

/**
 * 构建文件或附件产物的单行二级标题（中文类型 + 文件大小或脱敏后的项目相对路径）。
 * 彻底隐藏 `/work/...`、`/data/sandbox/...` 等沙箱内部路径。
 * @author ding.shichen
 */
export function buildFileCardSubtitle(
  name: string,
  options?: {
    mimeType?: string;
    sizeBytes?: number;
    path?: string;
    projectName?: string;
    taskTitle?: string;
    version?: number;
  }
): string {
  const typeLabel = resolveFileCardTypeLabel(name, options?.mimeType);
  const parts: string[] = [typeLabel];
  if (options?.taskTitle?.trim()) {
    parts.push(options.taskTitle.trim());
  } else if (options?.projectName?.trim()) {
    parts.push(options.projectName.trim());
  }
  const sizeLabel = formatPreviewFileSize(options?.sizeBytes);
  if (sizeLabel) {
    parts.push(sizeLabel);
  } else if (options?.path) {
    const sanitized = sanitizeUserVisiblePath(options.path, name);
    if (
      sanitized.relativePath &&
      sanitized.relativePath !== name &&
      sanitized.relativePath !== sanitized.fileName
    ) {
      parts.push(sanitized.relativePath);
    }
  }
  if (typeof options?.version === "number" && options.version > 1) {
    parts.push(`v${options.version}`);
  }
  return parts.join(" · ");
}

export interface ChatArtifactCardProps {
  title: string;
  subtitle: string;
  iconName: string;
  mimeType?: string;
  isImage?: boolean;
  imagePath?: string;
  previewSessionId?: string;
  forwardSource: ForwardArtifactSource;
  onOpenPreview: (initialData?: WorkspaceFilePreviewResult | null) => void;
  sourceKind: "artifact" | "attachment" | "produced-file";
  pillKind?: "artifact";
  primaryTestId?: string;
  primaryTitle?: string;
  primaryAriaLabel?: string;
  attachmentId?: string;
  attachmentKind?: string;
  deliverableId?: string;
  deliveryRole?: ArtifactDeliveryRole;
}

/**
 * 对话时间线统一产物卡片：同时承载结构化产物、用户附件、助手/Bot 附件与对话写出文件。
 * 具备文件类型图标（图片自动加载缩略图）、主标题、单行二级标题与克制转发入口。
 *
 * @author ding.shichen
 */
export const ChatArtifactCard: React.FC<ChatArtifactCardProps> = ({
  title,
  subtitle,
  iconName,
  mimeType,
  isImage = false,
  imagePath,
  previewSessionId,
  forwardSource,
  onOpenPreview,
  sourceKind,
  pillKind,
  primaryTestId,
  primaryTitle,
  primaryAriaLabel,
  attachmentId,
  attachmentKind,
  deliverableId,
  deliveryRole
}) => {
  const client = useHarnessStore((s) => s.client);
  const [preview, setPreview] = useState<WorkspaceFilePreviewResult | null>(null);
  const [imgError, setImgError] = useState(false);
  const [forwardOpen, setForwardOpen] = useState(false);
  const forwardBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isImage || !imagePath) {
      setPreview(null);
      setImgError(false);
      return;
    }
    let cancelled = false;
    setImgError(false);
    void loadWorkspaceFilePreview(client, {
      path: imagePath,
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
  }, [client, imagePath, isImage, previewSessionId]);

  const dataUrl = isImage ? buildImagePreviewDataUrl(preview) : null;
  const subtitleParts = subtitle.split(" · ").filter(Boolean);

  return (
    <div
      data-testid="chat-artifact-card"
      data-artifact-card-source={sourceKind}
      data-attachment-id={attachmentId}
      data-attachment-kind={attachmentKind}
      data-deliverable-id={deliverableId}
      data-delivery-role={deliveryRole}
      title={primaryTitle ?? title}
      className="group/card relative flex w-[264px] max-w-full min-w-0 items-center gap-1 rounded-xl border border-subtle bg-elevated pr-1.5 transition hover:border-strong hover:bg-hover"
    >
      <button
        type="button"
        data-testid={primaryTestId}
        data-pill-kind={pillKind}
        title={primaryTitle ?? title}
        aria-label={primaryAriaLabel ?? `预览 ${title}`}
        onClick={() => onOpenPreview(preview)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-l-xl px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <span
          data-testid={isImage && dataUrl && !imgError ? "chat-image-thumbnail-frame" : undefined}
          className={`flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-subtle ${
            isImage && dataUrl && !imgError ? "image-checkerboard image-checkerboard-sm" : "bg-sidebar"
          }`}
        >
          {isImage && dataUrl && !imgError ? (
            <img
              data-testid="chat-image-thumbnail"
              src={dataUrl}
              alt={title}
              onError={() => setImgError(true)}
              className="h-full w-full object-cover"
            />
          ) : isImage ? (
            <span
              data-testid="chat-image-fallback"
              className="flex h-full w-full items-center justify-center"
            >
              <FileTypeIcon
                name={iconName}
                mimeType={mimeType ?? "image/*"}
                className="h-4 w-4"
              />
            </span>
          ) : (
            <FileTypeIcon name={iconName} mimeType={mimeType} className="h-4 w-4" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span
            data-testid="chat-artifact-card-title"
            className="block truncate text-[13px] font-medium leading-snug text-fg"
          >
            {title}
          </span>
          <span
            data-testid="chat-artifact-card-subtitle"
            className="mt-0.5 block truncate text-[11px] leading-tight text-fg-muted"
          >
            {subtitleParts.map((part, idx) => (
              <React.Fragment key={`${part}-${idx}`}>
                {idx > 0 && <span aria-hidden="true"> · </span>}
                <span>{part}</span>
              </React.Fragment>
            ))}
          </span>
        </span>
      </button>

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
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-muted transition hover:bg-sidebar hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <Forward className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      <ForwardArtifactPopover
        open={forwardOpen}
        anchorRef={forwardBtnRef}
        source={forwardSource}
        onClose={() => setForwardOpen(false)}
      />
    </div>
  );
};
