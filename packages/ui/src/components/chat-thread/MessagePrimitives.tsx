import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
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
  isBotOrGroupSession,
  resolveActiveSession,
  useHarnessStore
} from "../../store/useHarnessStore.js";
import {
  extractDirectoryPathSet,
  parseComposerInlineSegments
} from "../composer/composer-inline-tokens.js";
import { InlineTokenChip } from "../composer/InlineTokenChip.js";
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
  const {
    skills,
    workspaceTree,
    activeSessionId,
    activeSession,
    bots,
    orgMembers,
    openFilePreview
  } = useHarnessStore(
    useShallow((s) => ({
      skills: s.skills,
      workspaceTree: s.workspaceTree,
      activeSessionId: s.activeSessionId,
      activeSession: resolveActiveSession({
        sessions: s.sessions,
        activeSessionId: s.activeSessionId,
        activeEphemeralSession: s.activeEphemeralSession
      }),
      bots: s.bots,
      orgMembers: s.orgMembers,
      openFilePreview: s.openFilePreview
    }))
  );

  const isCloudImSession = isBotOrGroupSession(activeSession);
  const isGroupChatSession = activeSession?.kind === "group";
  const directoryPaths = useMemo(
    () => (text.includes("@/") ? extractDirectoryPathSet(workspaceTree) : undefined),
    [text, workspaceTree]
  );
  const participantNames = useMemo(() => {
    if (!isGroupChatSession || !text.includes("@")) return undefined;
    return (activeSession?.participants ?? [])
      .map((p) => {
        const liveBot = p.type === "bot" ? bots.find((b) => b.id === p.id) : undefined;
        const liveUser = p.type === "user" ? orgMembers.find((m) => m.userId === p.id) : undefined;
        return liveBot?.name || liveUser?.displayName || p.name;
      })
      .filter(Boolean);
  }, [isGroupChatSession, text, activeSession?.participants, bots, orgMembers]);

  const segments = useMemo(() => {
    if (!text.trim()) return [];
    return parseComposerInlineSegments(text, {
      mode: "display",
      skills,
      directoryPaths,
      isCloudImSession,
      isGroupChatSession,
      participantNames
    });
  }, [text, skills, directoryPaths, isCloudImSession, isGroupChatSession, participantNames]);

  if (!text.trim()) return null;

  const hasChips = segments.some((seg) => seg.type !== "text");
  if (!hasChips) {
    return (
      <p className="whitespace-pre-line">
        <LinkifiedText text={text} />
      </p>
    );
  }

  return (
    <p className="whitespace-pre-line">
      {segments.map((seg, idx) =>
        seg.type === "text" ? (
          <React.Fragment key={`t:${idx}`}>
            <LinkifiedText text={seg.text} />
          </React.Fragment>
        ) : (
          <span key={`c:${idx}:${seg.raw}`} className="mx-[1px] my-[1px] inline-block align-baseline">
            <InlineTokenChip
              segment={seg}
              editable={false}
              onPreviewFile={
                seg.type === "file" && !seg.isDirectory
                  ? (path, name) =>
                      openFilePreview({
                        path,
                        name,
                        sessionId: activeSessionId ?? undefined
                      })
                  : undefined
              }
            />
          </span>
        )
      )}
    </p>
  );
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
