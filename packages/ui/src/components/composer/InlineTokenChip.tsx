import React, { useEffect, useState } from "react";
import { Folder, Sparkles, Terminal, Users, X } from "lucide-react";
import {
  getLocalAttachmentMediaPreview,
  subscribeLocalMediaPreview
} from "../../utils/local-media-preview-cache.js";
import { FileTypeIcon } from "../FileTypeIcon.js";
import type {
  InlineFileSegment,
  InlineMentionSegment,
  InlineSlashSegment
} from "./composer-inline-tokens.js";

export type InlineTokenChipSegment =
  | InlineSlashSegment
  | InlineFileSegment
  | InlineMentionSegment;

export interface InlineTokenChipProps {
  segment: InlineTokenChipSegment;
  editable?: boolean;
  onRemove?: () => void;
  onPreviewFile?: (path: string, name: string) => void;
}

/**
 * 对话输入框与用户消息气泡共用的内联语义芯片（斜杠指令 / Skill、`@` 文件与目录、群聊 `@成员`）。
 * 严格使用 tokens.css 语义变量，低对比度温暖材质，不抢占主按钮视觉焦点。
 * @author ding.shichen
 */
export const InlineTokenChip: React.FC<InlineTokenChipProps> = ({
  segment,
  editable = false,
  onRemove,
  onPreviewFile
}) => {
  const [mediaTick, setMediaTick] = useState(0);
  const fileAttachmentId = segment.type === "file" ? segment.attachmentId : undefined;
  const filePath = segment.type === "file" ? segment.path : undefined;
  const isFileAttachment = segment.type === "file" && Boolean(segment.isAttachment);

  useEffect(() => {
    if (!isFileAttachment) return;
    return subscribeLocalMediaPreview(() => setMediaTick((n) => n + 1));
  }, [isFileAttachment]);

  const localThumbUrl =
    isFileAttachment && mediaTick >= 0
      ? getLocalAttachmentMediaPreview({ id: fileAttachmentId, path: filePath })?.thumbnailUrl
      : undefined;

  const renderRemoveButton = (ariaLabel: string) => {
    if (!editable || !onRemove) return null;
    return (
      <button
        type="button"
        tabIndex={-1}
        data-inline-chip-remove="true"
        aria-label={ariaLabel}
        onMouseDown={(e) => {
          // 阻止编辑器失焦，移除后光标平滑停留在原位
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onRemove();
        }}
        className="ml-0.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm text-fg-muted transition hover:bg-hover hover:text-fg"
      >
        <X className="h-2.5 w-2.5" aria-hidden="true" />
      </button>
    );
  };

  if (segment.type === "slash") {
    const isSkill = segment.kind === "skill";
    const tooltip = segment.description
      ? `${segment.label} · ${segment.description}`
      : segment.label;
    return (
      <span
        data-inline-chip-kind="slash"
        data-inline-chip-subtype={segment.kind}
        data-inline-chip-value={segment.raw}
        title={tooltip}
        className={`inline-flex max-w-full select-none items-center gap-1 rounded-md border px-1.5 py-[1px] align-baseline text-[13px] font-medium leading-[1.35] ${
          isSkill
            ? "border-accent/25 bg-status-accent-bg text-status-accent-fg"
            : "border-accent/20 bg-accent-soft text-status-accent-fg font-code"
        }`}
      >
        {isSkill ? (
          <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
        ) : (
          <Terminal className="h-3 w-3 shrink-0" aria-hidden="true" />
        )}
        <span className="max-w-[14rem] truncate">{segment.label}</span>
        {renderRemoveButton(`移除指令 ${segment.label}`)}
      </span>
    );
  }

  if (segment.type === "mention") {
    const label = `@${segment.name}`;
    return (
      <span
        data-inline-chip-kind="mention"
        data-inline-chip-value={segment.raw}
        title={label}
        className="inline-flex max-w-full select-none items-center gap-1 rounded-md border border-accent/20 bg-accent-soft px-1.5 py-[1px] align-baseline text-[13px] font-medium leading-[1.35] text-status-accent-fg"
      >
        {segment.isAll && <Users className="h-3 w-3 shrink-0" aria-hidden="true" />}
        <span className="max-w-[12rem] truncate">{label}</span>
        {renderRemoveButton(`移除提及 ${label}`)}
      </span>
    );
  }

  // file / directory / attachment chip
  const canPreview = !segment.isDirectory && Boolean(onPreviewFile);
  const renderFileLeadingIcon = () => {
    if (segment.isDirectory) {
      return <Folder className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />;
    }
    if (localThumbUrl) {
      return (
        <img
          src={localThumbUrl}
          alt=""
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 rounded-[3px] object-cover"
        />
      );
    }
    return (
      <FileTypeIcon
        name={segment.name}
        mimeType={segment.mimeType}
        className="h-3.5 w-3.5"
      />
    );
  };
  return (
    <span
      data-inline-chip-kind="file"
      data-inline-chip-value={segment.raw}
      data-inline-file-path={segment.path}
      data-inline-chip-attachment={segment.isAttachment ? "true" : undefined}
      title={segment.isAttachment ? segment.name : segment.path}
      className={`inline-flex max-w-full select-none items-center gap-1 rounded-md border border-strong bg-elevated px-1.5 py-[1px] align-baseline text-[13px] leading-[1.35] text-fg transition ${
        canPreview ? "hover:border-accent/50" : ""
      }`}
    >
      {canPreview ? (
        <button
          type="button"
          tabIndex={-1}
          data-inline-chip-preview="true"
          aria-label={`预览文件 ${segment.name}`}
          onMouseDown={(e) => {
            if (editable) {
              e.preventDefault();
            }
          }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onPreviewFile?.(segment.path, segment.name);
          }}
          className="inline-flex min-w-0 max-w-[16rem] cursor-pointer items-center gap-1 text-left transition hover:text-accent"
        >
          {renderFileLeadingIcon()}
          <span className="truncate">
            {segment.disambiguatedDir && !segment.isAttachment && (
              <span className="text-[11px] text-fg-muted">
                {segment.disambiguatedDir}/
              </span>
            )}
            <span className="font-medium">{segment.name}</span>
          </span>
        </button>
      ) : (
        <span className="inline-flex min-w-0 max-w-[16rem] items-center gap-1">
          {renderFileLeadingIcon()}
          <span className="truncate">
            {segment.disambiguatedDir && !segment.isAttachment && (
              <span className="text-[11px] text-fg-muted">
                {segment.disambiguatedDir}/
              </span>
            )}
            <span className="font-medium">{segment.name}</span>
          </span>
        </span>
      )}
      {renderRemoveButton(`移除引用 ${segment.name}`)}
    </span>
  );
};
