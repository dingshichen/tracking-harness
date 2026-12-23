import { createContext } from "react";
import type {
  AttachmentRef
} from "@tracking-harness/protocol";
import {
  useHarnessStore,
  type UiChatMessage,
  type UiToolCallRecord
} from "../../store/useHarnessStore.js";

export function extractFallbackActivityAndText(
  content: unknown
): {
  reasoning: string;
  toolCalls: UiToolCallRecord[];
  hasText: boolean;
} {
  if (!Array.isArray(content)) {
    return { reasoning: "", toolCalls: [], hasText: false };
  }
  const reasoningChunks: string[] = [];
  const toolCalls: UiToolCallRecord[] = [];
  let hasText = false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === "reasoning" && typeof rec.text === "string" && rec.text.trim()) {
      reasoningChunks.push(rec.text);
    } else if (rec.type === "tool-call" && typeof rec.toolCallId === "string") {
      const st = rec.status as { type?: string } | undefined;
      const isPending =
        st?.type === "running" ||
        st?.type === "requires-action" ||
        rec.isPreliminary === true;
      toolCalls.push({
        toolCallId: rec.toolCallId,
        toolName: typeof rec.toolName === "string" ? rec.toolName : "tool",
        args: (rec.args && typeof rec.args === "object"
          ? rec.args
          : {}) as Record<string, unknown>,
        category: "system",
        result:
          rec.result === undefined || rec.result === null
            ? undefined
            : typeof rec.result === "string"
              ? rec.result
              : JSON.stringify(rec.result),
        isError: Boolean(rec.isError),
        status: isPending ? "running" : "complete"
      });
    } else if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      hasText = true;
    }
  }
  return {
    reasoning: reasoningChunks.join("\n"),
    toolCalls,
    hasText
  };
}

export function extractAuiMessageText(msg: { id?: string; content?: ReadonlyArray<{ type?: string; text?: string }> } | undefined): string {
  if (!msg) return "";
  const stored = useHarnessStore.getState().messages.find((m) => m.id === msg.id);
  if (stored?.text) return stored.text;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n\n");
}

export const VIEW_DENSITY_LABEL: Record<string, string> = {
  summary: "摘要",
  normal: "标准",
  verbose: "详细"
};

export const EMPTY_ATTACHMENTS: AttachmentRef[] = [];

export function formatAttachmentSize(sizeBytes?: number): string | null {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return null;
  }
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    const kb = sizeBytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImageAttachment(att: AttachmentRef): boolean {
  if (att.kind === "image") return true;
  if ((att.mimeType ?? "").toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(att.name);
}


export interface AffectedFileSummary {
  filePath: string;
  additions: number;
  deletions: number;
  willDelete: boolean;
  diffId: string;
}

export interface MessageActionDialogState {
  kind: "edit" | "regenerate" | "rewind";
  title: string;
  description: string;
  confirmLabel: string;
  messageId: string;
  userMessageId?: string;
  editedContent?: string;
  attachments?: AttachmentRef[];
  checkpointId?: string;
  beforeMessageId?: string;
  affectedTurnCount: number;
  affectedFiles: AffectedFileSummary[];
  onConfirmedSuccess?: () => void;
}

export interface MessageActionsContextValue {
  openEditConfirm: (input: {
    userMessageId: string;
    content: string;
    attachments?: AttachmentRef[];
    onConfirmedSuccess?: () => void;
  }) => void;
  openRegenerateConfirm: (input: { messageId: string; userMessageId: string }) => void;
  openRewindConfirm: (input: {
    checkpointId?: string;
    beforeMessageId?: string;
    title?: string;
  }) => void;
  forkFromMessage: (input: {
    messageId?: string;
    userMessageId?: string;
    checkpointId?: string;
  }) => void;
  jumpToMessage?: (targetMessageId: string) => void;
  canFork?: boolean;
}

export const MessageActionsContext = createContext<MessageActionsContextValue | null>(null);

export function formatImMessageTime(isoOrDate?: string | Date): string {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : NaN;
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit"
  });
}

export function getLocalCalendarDayKey(isoOrDate?: string | Date): string | null {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : NaN;
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatImDayDividerLabel(isoOrDate?: string | Date): string {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : NaN;
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((todayStart - targetStart) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

const IM_RAW_TOOL_SUMMARY_RE =
  /^(?:已完成[：:]\s*)?(?:已完成操作|已执行工具)\s*[（(]([a-zA-Z0-9_.:-]+)[）)]\s*[：:]\s*(.*)$/s;

/**
 * 清洗云端 Bot IM 气泡与引用条文本，消除重复前缀、内部工具名与截断 JSON 载荷，
 * 保证面向用户的消息流与引用摘要展示口径一致。
 *
 * @author ding.shichen
 */
export function sanitizeImBotDisplayText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";

  const normalized = trimmed.replace(/^已完成[：:]\s*(?=已完成)/, "");
  const toolMatch = normalized.match(IM_RAW_TOOL_SUMMARY_RE);
  if (toolMatch) {
    const toolName = (toolMatch[1] ?? "").trim().toLowerCase();
    const payload = (toolMatch[2] ?? "").trim();

    if (toolName === "emit_artifact") {
      const titleMatch = payload.match(/"title"\s*:\s*"([^"]+)"/);
      const title = titleMatch?.[1]?.trim();
      return title ? `已生成「${title}」` : "已生成产物";
    }

    if (toolName === "write_file" || toolName === "edit_file" || toolName === "deliver_file") {
      const pathMatch =
        payload.match(/['"`]([^'"`\n]+)['"`]/) ??
        payload.match(/(?:\/[^\s，。；,;]+)+/);
      const rawPath = pathMatch?.[1] ?? pathMatch?.[0] ?? "";
      const cleanPath = rawPath
        .replace(/\\/g, "/")
        .replace(/^\/work\/task-[^/]+(?:\/|$)/i, "/")
        .replace(/^\/+/, "")
        .trim();
      const fileName = cleanPath.split("/").filter(Boolean).pop() ?? "";
      return fileName ? `已写入 ${fileName}` : "已更新文件";
    }

    if (!payload || payload.startsWith("{") || payload.startsWith("[")) {
      return "已处理完成";
    }
    return payload;
  }

  return normalized;
}

export function formatReplySnippet(rawText: string, attachments?: AttachmentRef[]): string {
  const cleaned = sanitizeImBotDisplayText(rawText).replace(/\s+/g, " ").trim();
  if (cleaned) {
    return cleaned.length > 120 ? `${cleaned.slice(0, 120)}...` : cleaned;
  }
  if (attachments && attachments.length > 0) {
    const first = attachments[0]!;
    return first.kind === "image" ? `[图片] ${first.name}` : `[附件] ${first.name}`;
  }
  return "引用消息";
}

export function resolveImDayDividerForMessage(
  messages: UiChatMessage[],
  messageId: string,
  fallbackCreatedAt?: string | Date
): { dayKey: string; label: string } | null {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return null;
  const currentCreatedAt = messages[idx]?.createdAt ?? fallbackCreatedAt;
  const dayKey = getLocalCalendarDayKey(currentCreatedAt);
  if (!dayKey) return null;
  if (idx > 0) {
    const prevDayKey = getLocalCalendarDayKey(messages[idx - 1]?.createdAt);
    if (prevDayKey === dayKey) return null;
  }
  const label = formatImDayDividerLabel(currentCreatedAt);
  return label ? { dayKey, label } : null;
}


/**
 * 汇总消息切片内涉及的文件差异，统计增删行数及是否因新建文件而将在还原时删除。
 *
 * @author ding.shichen
 */
export function summarizeAffectedFiles(slice: UiChatMessage[]): AffectedFileSummary[] {
  const map = new Map<string, AffectedFileSummary>();
  for (const msg of slice) {
    for (const diff of msg.diffs ?? []) {
      const existing = map.get(diff.filePath);
      if (!existing) {
        map.set(diff.filePath, {
          filePath: diff.filePath,
          additions: diff.additions,
          deletions: diff.deletions,
          willDelete: diff.existedBefore === false,
          diffId: diff.diffId
        });
      } else {
        existing.additions += diff.additions;
        existing.deletions += diff.deletions;
        existing.diffId = diff.diffId;
      }
    }
  }
  return Array.from(map.values());
}

/**
 * 查找指定消息之前的最近一条用户消息 ID。
 *
 * @author ding.shichen
 */
export function findPrecedingUserMessageId(
  messages: UiChatMessage[],
  messageId: string
): string | undefined {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return undefined;
  for (let i = idx; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      return messages[i]!.id;
    }
  }
  return undefined;
}

/**
 * 判断助手消息是否为其所在回合的最后一条助手回复，用于避免在工具调用过渡气泡重复渲染操作栏。
 *
 * @author ding.shichen
 */
export function isLastAssistantInTurn(messages: UiChatMessage[], messageId: string): boolean {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return false;
  const current = messages[idx]!;
  if (current.role !== "assistant") return false;
  const next = messages[idx + 1];
  return !next || next.role === "user";
}

function getLocalMinuteBucket(input?: string | Date): string | null {
  if (!input) return null;
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}-${date.getHours()}-${date.getMinutes()}`;
}

function isSimplePlainImMessage(msg: UiChatMessage): boolean {
  if (msg.isNotice) return false;
  if (msg.replyToMessageId) return false;
  if ((msg.attachments?.length ?? 0) > 0) return false;
  if ((msg.artifacts?.length ?? 0) > 0) return false;
  if ((msg.toolCalls?.length ?? 0) > 0) return false;
  if ((msg.diffs?.length ?? 0) > 0) return false;
  return Boolean(msg.text?.trim());
}

function resolveImSenderGroupingKey(msg: UiChatMessage, currentUserId?: string): string | null {
  if (msg.role === "user") {
    const uid = msg.sender?.id || currentUserId;
    return uid ? `user:${uid}` : "user:self";
  }
  if (msg.role === "assistant") {
    const botId = msg.sender?.id || "bot:default";
    return `bot:${botId}`;
  }
  return null;
}

/**
 * 判断 IM 消息是否应与紧邻的上一条同发言者、同分钟纯文本消息合并（折叠重复头像、姓名与时间戳）。
 *
 * @author ding.shichen
 */
export function shouldGroupImMessageWithPrevious(
  messages: readonly UiChatMessage[],
  messageId: string,
  currentUserId?: string
): boolean {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx <= 0) return false;
  const current = messages[idx]!;
  const prev = messages[idx - 1]!;
  if (!isSimplePlainImMessage(current) || !isSimplePlainImMessage(prev)) {
    return false;
  }
  if (current.role !== prev.role) return false;
  const currentKey = resolveImSenderGroupingKey(current, currentUserId);
  const prevKey = resolveImSenderGroupingKey(prev, currentUserId);
  if (!currentKey || currentKey !== prevKey) return false;
  const curMinute = getLocalMinuteBucket(current.createdAt);
  const prevMinute = getLocalMinuteBucket(prev.createdAt);
  return Boolean(curMinute && curMinute === prevMinute);
}
