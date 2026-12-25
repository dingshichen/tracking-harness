import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAuiState } from "@assistant-ui/react";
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
  const messageId = useAuiState((s) => s.message?.id);
  const {
    skills,
    workspaceTree,
    activeSessionId,
    activeSession,
    bots,
    orgMembers,
    messages,
    activeSearchHighlightQuery,
    openFilePreview,
    openImLibraryFile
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
      messages: s.messages,
      activeSearchHighlightQuery: s.activeSearchHighlightQuery,
      openFilePreview: s.openFilePreview,
      openImLibraryFile: s.openImLibraryFile
    }))
  );

  const isCloudImSession = isBotOrGroupSession(activeSession);
  const isGroupChatSession = activeSession?.kind === "group";
  const currentMessageAttachments = useMemo(() => {
    if (!messageId) return undefined;
    const found = messages.find((m) => m.id === messageId);
    return found?.attachments && found.attachments.length > 0 ? found.attachments : undefined;
  }, [messageId, messages]);
  const directoryPaths = useMemo(
    () => (text.includes("@/") ? extractDirectoryPathSet(workspaceTree) : undefined),
    [text, workspaceTree]
  );
  const participantNames = useMemo(() => {
    if (!isCloudImSession || !text.includes("@")) return undefined;
    const names = new Set<string>();
    for (const p of activeSession?.participants ?? []) {
      const liveBot = p.type === "bot" ? bots.find((b) => b.id === p.id) : undefined;
      const liveUser = p.type === "user" ? orgMembers.find((m) => m.userId === p.id) : undefined;
      if (liveBot?.name) names.add(liveBot.name);
      if (liveUser?.displayName) names.add(liveUser.displayName);
      if (p.name) names.add(p.name);
    }
    for (const b of bots) {
      if (b.name) names.add(b.name);
    }
    for (const m of orgMembers) {
      if (m.displayName) names.add(m.displayName);
    }
    for (const msg of messages) {
      if (msg.sender?.name) names.add(msg.sender.name);
    }
    return Array.from(names);
  }, [isCloudImSession, text, activeSession?.participants, bots, orgMembers, messages]);

  const segments = useMemo(() => {
    if (!text.trim()) return [];
    return parseComposerInlineSegments(text, {
      mode: "display",
      skills,
      directoryPaths,
      attachments: currentMessageAttachments,
      isCloudImSession,
      isGroupChatSession: isGroupChatSession || isCloudImSession,
      participantNames
    });
  }, [
    text,
    skills,
    directoryPaths,
    currentMessageAttachments,
    isCloudImSession,
    isGroupChatSession,
    participantNames
  ]);

  if (!text.trim()) return null;

  const hasChips = segments.some((seg) => seg.type !== "text");
  if (!hasChips) {
    return (
      <p className="whitespace-pre-line">
        <LinkifiedText text={text} highlightQuery={activeSearchHighlightQuery} />
      </p>
    );
  }

  return (
    <p className="whitespace-pre-line">
      {segments.map((seg, idx) =>
        seg.type === "text" ? (
          <React.Fragment key={`t:${idx}`}>
            <LinkifiedText text={seg.text} highlightQuery={activeSearchHighlightQuery} />
          </React.Fragment>
        ) : (
          <span key={`c:${idx}:${seg.raw}`} className="mx-[1px] my-[1px] inline-block align-baseline">
            <InlineTokenChip
              segment={seg}
              editable={false}
              onPreviewFile={
                seg.type === "file" && !seg.isDirectory
                  ? (filePath, fileName) => {
                      const matchedAtt = currentMessageAttachments?.find(
                        (att) => att.path === filePath || att.id === seg.attachmentId
                      );
                      const target = {
                        path: filePath,
                        name: matchedAtt?.name ?? fileName,
                        mimeType: matchedAtt?.mimeType ?? seg.mimeType,
                        sizeBytes: matchedAtt?.sizeBytes,
                        sessionId: activeSessionId ?? undefined
                      };
                      if (isCloudImSession) {
                        openImLibraryFile(target);
                      } else {
                        openFilePreview(target);
                      }
                    }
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
  const activeSearchHighlightQuery = useHarnessStore((s) => s.activeSearchHighlightQuery);
  if (!text.trim()) return null;
  return (
    <div
      data-testid="editorial-prose-block"
      className="leading-[1.72] text-fg text-prose"
    >
      <MarkdownContent content={text} highlightQuery={activeSearchHighlightQuery} />
    </div>
  );
};

export const ImMessageTextPart: React.FC<{ text: string }> = ({ text }) => {
  const {
    activeSearchHighlightQuery,
    activeSession,
    bots,
    orgMembers,
    messages
  } = useHarnessStore(
    useShallow((s) => ({
      activeSearchHighlightQuery: s.activeSearchHighlightQuery,
      activeSession: resolveActiveSession({
        sessions: s.sessions,
        activeSessionId: s.activeSessionId,
        activeEphemeralSession: s.activeEphemeralSession
      }),
      bots: s.bots,
      orgMembers: s.orgMembers,
      messages: s.messages
    }))
  );
  const displayText = sanitizeImBotDisplayText(text);
  const mentionNames = useMemo(() => {
    if (!displayText || !displayText.includes("@")) return undefined;
    const names = new Set<string>();
    for (const p of activeSession?.participants ?? []) {
      const liveBot = p.type === "bot" ? bots.find((b) => b.id === p.id) : undefined;
      const liveUser = p.type === "user" ? orgMembers.find((m) => m.userId === p.id) : undefined;
      if (liveBot?.name) names.add(liveBot.name);
      if (liveUser?.displayName) names.add(liveUser.displayName);
      if (p.name) names.add(p.name);
    }
    for (const b of bots) {
      if (b.name) names.add(b.name);
    }
    for (const m of orgMembers) {
      if (m.displayName) names.add(m.displayName);
    }
    for (const msg of messages) {
      if (msg.sender?.name) names.add(msg.sender.name);
    }
    return Array.from(names);
  }, [displayText, activeSession?.participants, bots, orgMembers, messages]);

  if (!displayText) return null;
  return (
    <div
      data-testid="im-message-prose"
      className="leading-relaxed text-fg text-chat-user"
    >
      <MarkdownContent
        content={displayText}
        highlightQuery={activeSearchHighlightQuery}
        mentionNames={mentionNames}
      />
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
