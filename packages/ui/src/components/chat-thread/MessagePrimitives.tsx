import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Folder,
  Plug
} from "lucide-react";
import type {
  AttachmentRef
} from "@tracking-harness/protocol";
import {
  copyTextToClipboard
} from "../ContextMenu.js";
import {
  FileTypeIcon
} from "../FileTypeIcon.js";
import {
  LinkifiedText,
  MarkdownContent
} from "../MarkdownContent.js";
import { sanitizeImBotDisplayText } from "./chat-thread-helpers.js";

export const UserMessageTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return <p className="whitespace-pre-line"><LinkifiedText text={text} /></p>;
};

export const EditorialTextPart: React.FC<{ text: string }> = ({ text }) => {
  if (!text.trim()) return null;
  return (
    <div
      data-testid="editorial-prose-block"
      className="leading-[1.72] text-fg text-prose"
    >
      <MarkdownContent content={text} />
    </div>
  );
};

export const ImMessageTextPart: React.FC<{ text: string }> = ({ text }) => {
  const displayText = sanitizeImBotDisplayText(text);
  if (!displayText) return null;
  return (
    <div
      data-testid="im-message-prose"
      className="leading-relaxed text-fg text-chat-user"
    >
      <MarkdownContent content={displayText} />
    </div>
  );
};


/**
 * 按附件类型渲染克制的单色矢量图标，确保文件、图片、目录与连接器可一眼区分。
 *
 * @author ding.shichen
 */
export function renderAttachmentIcon(att: AttachmentRef): React.ReactNode {
  if (att.kind === "folder") {
    return <Folder className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />;
  }
  if (att.kind === "connector") {
    return <Plug className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />;
  }
  return <FileTypeIcon name={att.name} mimeType={att.mimeType ?? (att.kind === "image" ? "image/*" : undefined)} className="h-3.5 w-3.5" />;
}


export const ImDayDivider: React.FC<{ dayKey: string; label: string }> = ({ dayKey, label }) => (
  <div
    data-testid="im-timeline-day-divider"
    data-day-key={dayKey}
    className="my-3 flex items-center gap-3 select-none"
  >
    <span className="h-px flex-1 bg-subtle" aria-hidden="true" />
    <span className="text-[11px] text-fg-muted">{label}</span>
    <span className="h-px flex-1 bg-subtle" aria-hidden="true" />
  </div>
);


/**
 * 消息底部复用复制按钮，支持点击反馈与无障碍标签。
 *
 * @author ding.shichen
 */
export const MessageCopyActionButton: React.FC<{
  text: string;
  title: string;
  toastMessage: string;
  onToast: (msg: string) => void;
}> = ({ text, title, toastMessage, onToast }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextToClipboard(text, onToast, toastMessage);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <button
      type="button"
      data-testid="msg-action-copy"
      aria-label={copied ? "已复制" : "复制"}
      title={text ? title : "无可复制的文本内容"}
      disabled={!text}
      onClick={() => void handleCopy()}
      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary bg-transparent"
    >
      {copied ? (
        <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
      ) : (
        <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
      )}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  );
};
