import { z } from "zod";
import type {
  ArtifactRecord,
  FileDiffRecord,
  HarnessEventEnvelope,
  TodoItem,
  TokenUsageSummary,
  TurnCheckpoint
} from "./events.js";
import {
  getPermissionModeLabel,
  type AttachmentRef,
  type EnvironmentInfo,
  type MessageSender
} from "./models.js";
import type { SessionLibraryFileRecord } from "./library.js";
import type { SessionDetail } from "./rpc.js";
import type { SessionSummary } from "./state-machine.js";

/**
 * 会话导出格式枚举 Schema。
 * @author ding.shichen
 */
export const SessionExportFormatSchema = z.enum(["markdown", "json"]);
/**
 * 会话导出格式类型。
 * @author ding.shichen
 */
export type SessionExportFormat = z.infer<typeof SessionExportFormatSchema>;

/**
 * 会话导出接口返回结果 Schema。
 * @author ding.shichen
 */
export const SessionExportResultSchema = z.object({
  format: SessionExportFormatSchema,
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  content: z.string(),
  exportedAt: z.string().min(1)
});
/**
 * 会话导出接口返回结果类型。
 * @author ding.shichen
 */
export type SessionExportResult = z.infer<typeof SessionExportResultSchema>;

/**
 * 导出记录中的单个工具调用摘要结构。
 * @author ding.shichen
 */
export interface ExportedToolCallSummary {
  toolCallId: string;
  toolName: string;
  category: string;
  status: "running" | "complete" | "error";
  args: Record<string, unknown>;
  result?: string;
  durationMs?: number;
  isError?: boolean;
  seq: number;
  timestamp: string;
}

/**
 * 导出记录中的单条标准化对话消息结构。
 * @author ding.shichen
 */
export interface ExportedSessionMessage {
  id: string;
  role: "user" | "assistant";
  sender?: MessageSender;
  isNotice?: boolean;
  noticeReason?: string;
  content: string;
  reasoning?: string;
  attachments: AttachmentRef[];
  toolCalls: ExportedToolCallSummary[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  producedFiles?: SessionLibraryFileRecord[];
  usage?: TokenUsageSummary;
  seq: number;
  timestamp: string;
}

/**
 * 结构化 JSON 会话导出完整载荷结构。
 * @author ding.shichen
 */
export interface SessionExportJsonPayload {
  schemaVersion: 1;
  exportedAt: string;
  session: SessionSummary;
  messages: ExportedSessionMessage[];
  toolCalls: ExportedToolCallSummary[];
  artifacts: ArtifactRecord[];
  producedFiles?: SessionLibraryFileRecord[];
  todos: TodoItem[];
  diffs: FileDiffRecord[];
  checkpoints: TurnCheckpoint[];
  usage?: SessionDetail["usage"];
  environment?: EnvironmentInfo;
  events: HarnessEventEnvelope[];
}

const ARTIFACT_KIND_ZH: Record<string, string> = {
  markdown: "Markdown 文档",
  html: "HTML 页面",
  react: "React 组件",
  svg: "SVG 矢量图",
  mermaid: "Mermaid 图表",
  json: "JSON 数据",
  text: "文本",
  code: "代码片段"
};

const TODO_STATUS_ZH: Record<string, string> = {
  pending: "待处理",
  in_progress: "进行中",
  completed: "已完成",
  cancelled: "已取消"
};

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_SESSION_EXPORT_BASENAME_LENGTH = 80;

function escapeWindowsReservedBaseName(base: string): string {
  const firstSegment = base.split(".")[0] ?? base;
  return WINDOWS_RESERVED_DEVICE_NAME_RE.test(firstSegment) ? `_${base}` : base;
}

/**
 * 为会话导出生成安全跨平台文件名（保留中文与常见字母数字，过滤系统保留字符、截断超长标题并规避 Windows 保留设备名）。
 * @author ding.shichen
 */
export function buildSessionExportFileName(
  title: string,
  format: SessionExportFormat,
  sessionId?: string
): string {
  const ext = format === "json" ? "json" : "md";
  const cleaned = (title || "")
    .replace(/[<>:"/\\|?*\u0000-\u001F]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SESSION_EXPORT_BASENAME_LENGTH)
    .replace(/[. ]+$/g, "")
    .trim();
  const fallback = sessionId ? `会话_${sessionId.slice(0, 12)}` : "会话导出";
  const base = escapeWindowsReservedBaseName(cleaned || fallback);
  return `${base}.${ext}`;
}

/**
 * 按序号排序并依据回退（session.rewound）事件裁切事件流，兼容乱序事件，返回当前有效历史事件列表。
 * @author ding.shichen
 */
export function resolveEffectiveExportEvents(
  events: readonly HarnessEventEnvelope[]
): HarnessEventEnvelope[] {
  const ordered = events
    .map((env, idx) => ({ env, idx }))
    .sort((a, b) => a.env.seq - b.env.seq || a.idx - b.idx)
    .map((item) => item.env);

  let effective: HarnessEventEnvelope[] = [];
  for (const env of ordered) {
    if (env.event.type === "session.rewound") {
      const targetSeq = env.event.toSeq;
      effective = effective.filter((item) => item.seq <= targetSeq);
      continue;
    }
    effective.push(env);
  }
  return effective;
}

/**
 * 从有效事件流中重建有序对话消息与关联的工具调用摘要、Diff 及产物引用。
 * @author ding.shichen
 */
export function reconstructExportMessages(
  events: readonly HarnessEventEnvelope[]
): ExportedSessionMessage[] {
  const effective = resolveEffectiveExportEvents(events);
  const messages: ExportedSessionMessage[] = [];
  const toolOutputs = new Map<string, string[]>();
  const subagentToolCallIds = new Set<string>();

  const mergeAttachments = (target: AttachmentRef[], incoming: readonly AttachmentRef[]) => {
    for (const att of incoming) {
      const exists = target.some(
        (cur) =>
          (att.id && cur.id === att.id) ||
          (cur.path === att.path && cur.name === att.name)
      );
      if (!exists) {
        target.push(att);
      }
    }
  };

  const pushProducedFile = (msg: ExportedSessionMessage, file: SessionLibraryFileRecord) => {
    if (file.deliveryRole === "intermediate") return;
    if (!msg.producedFiles) {
      msg.producedFiles = [];
    }
    const existingIdx = msg.producedFiles.findIndex((item) => item.fileId === file.fileId);
    if (existingIdx >= 0) {
      msg.producedFiles[existingIdx] = file;
    } else {
      msg.producedFiles.push(file);
    }
  };

  const ensureAssistant = (
    messageId: string,
    seq: number,
    timestamp: string
  ): ExportedSessionMessage => {
    let found = messages.find((m) => m.id === messageId);
    if (!found) {
      const last = messages[messages.length - 1];
      if (last && last.role === "assistant" && last.id.startsWith("ast_export_")) {
        // 先于 token/message.completed 到达的 tool/artifact/diff 占位助手回合应并入真实 messageId
        last.id = messageId;
        found = last;
      }
    }
    if (!found) {
      found = {
        id: messageId,
        role: "assistant",
        content: "",
        attachments: [],
        toolCalls: [],
        diffs: [],
        artifacts: [],
        seq,
        timestamp
      };
      messages.push(found);
    }
    return found;
  };

  const ensureLatestAssistant = (seq: number, timestamp: string): ExportedSessionMessage => {
    const last = messages[messages.length - 1];
    if (last && last.role === "assistant" && !last.isNotice) {
      return last;
    }
    const created: ExportedSessionMessage = {
      id: `ast_export_${seq}`,
      role: "assistant",
      content: "",
      attachments: [],
      toolCalls: [],
      diffs: [],
      artifacts: [],
      seq,
      timestamp
    };
    messages.push(created);
    return created;
  };

  for (const env of effective) {
    const ev = env.event;
    switch (ev.type) {
      case "message.user":
        messages.push({
          id: ev.messageId,
          role: "user",
          ...(ev.sender ? { sender: ev.sender } : {}),
          content: ev.content,
          attachments: ev.attachments ?? [],
          toolCalls: [],
          diffs: [],
          artifacts: [],
          seq: env.seq,
          timestamp: env.timestamp
        });
        break;
      case "reasoning.delta": {
        const msg = ensureAssistant(ev.messageId, env.seq, env.timestamp);
        msg.reasoning = (msg.reasoning ?? "") + ev.delta;
        break;
      }
      case "token.delta": {
        const msg = ensureAssistant(ev.messageId, env.seq, env.timestamp);
        if (ev.sender && !msg.sender) {
          msg.sender = ev.sender;
        }
        msg.content += ev.delta;
        break;
      }
      case "message.reset": {
        const msg = ensureAssistant(ev.messageId, env.seq, env.timestamp);
        msg.content = ev.content;
        msg.reasoning = ev.reasoning;
        msg.timestamp = env.timestamp;
        break;
      }
      case "message.completed": {
        const msg = ensureAssistant(ev.messageId, env.seq, env.timestamp);
        msg.content = ev.content;
        if (ev.sender) {
          msg.sender = ev.sender;
        }
        if (ev.attachments && ev.attachments.length > 0) {
          mergeAttachments(msg.attachments, ev.attachments);
        }
        if (ev.reasoning) {
          msg.reasoning = ev.reasoning;
        }
        if (ev.usage) {
          msg.usage = ev.usage;
        }
        msg.timestamp = env.timestamp;
        break;
      }
      case "bot.notice": {
        messages.push({
          id: ev.noticeId,
          role: "assistant",
          ...(ev.botName
            ? {
                sender: {
                  kind: "bot" as const,
                  id: ev.botId ?? ev.noticeId,
                  name: ev.botName
                }
              }
            : {}),
          isNotice: true,
          noticeReason: ev.reason,
          content: ev.content,
          attachments: [],
          toolCalls: [],
          diffs: [],
          artifacts: [],
          seq: env.seq,
          timestamp: env.timestamp
        });
        break;
      }
      case "usage.recorded": {
        if (ev.messageId) {
          const msg = messages.find((m) => m.id === ev.messageId);
          if (msg) {
            msg.usage = ev.usage;
          }
        }
        break;
      }
      case "tool.started": {
        if (ev.parentToolCallId) {
          subagentToolCallIds.add(ev.toolCallId);
          break;
        }
        let existingTc: ExportedToolCallSummary | undefined;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i]!;
          if (m.role === "user") break;
          const hit = m.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
          if (hit) {
            existingTc = hit;
            break;
          }
        }
        if (existingTc) {
          if (ev.args && Object.keys(ev.args).length > 0) {
            existingTc.args = { ...existingTc.args, ...ev.args };
          }
          break;
        }
        const msg = ev.messageId
          ? ensureAssistant(ev.messageId, env.seq, env.timestamp)
          : ensureLatestAssistant(env.seq, env.timestamp);
        msg.toolCalls.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          category: ev.category,
          status: "running",
          args: ev.args ?? {},
          seq: env.seq,
          timestamp: env.timestamp
        });
        break;
      }
      case "tool.updated": {
        if (ev.parentToolCallId || subagentToolCallIds.has(ev.toolCallId)) {
          subagentToolCallIds.add(ev.toolCallId);
          break;
        }
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const tc = messages[i]!.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
          if (tc) {
            if (ev.toolName) tc.toolName = ev.toolName;
            if (ev.args && Object.keys(ev.args).length > 0) {
              tc.args = { ...tc.args, ...ev.args };
            }
            break;
          }
        }
        break;
      }
      case "tool.output": {
        if (subagentToolCallIds.has(ev.toolCallId)) {
          break;
        }
        if (ev.chunk) {
          const list = toolOutputs.get(ev.toolCallId) ?? [];
          list.push(ev.chunk);
          toolOutputs.set(ev.toolCallId, list);
        }
        break;
      }
      case "tool.completed": {
        if (ev.parentToolCallId || subagentToolCallIds.has(ev.toolCallId)) {
          subagentToolCallIds.add(ev.toolCallId);
          break;
        }
        let matched = false;
        const resolvedResult = ev.result || (toolOutputs.get(ev.toolCallId)?.join("") ?? "");
        const updateMatchingToolCalls = (stopAtUser: boolean) => {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const m = messages[i]!;
            if (stopAtUser && m.role === "user") break;
            for (const tc of m.toolCalls) {
              if (tc.toolCallId !== ev.toolCallId) continue;
              matched = true;
              if (ev.args && Object.keys(ev.args).length > 0) {
                tc.args = { ...tc.args, ...ev.args };
              }
              tc.result = resolvedResult;
              tc.durationMs = ev.durationMs;
              tc.isError = ev.isError;
              tc.status = ev.isError ? "error" : "complete";
            }
          }
        };
        updateMatchingToolCalls(true);
        if (!matched) {
          updateMatchingToolCalls(false);
        }
        if (!matched) {
          const msg = ev.messageId
            ? ensureAssistant(ev.messageId, env.seq, env.timestamp)
            : ensureLatestAssistant(env.seq, env.timestamp);
          msg.toolCalls.push({
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            category: "system",
            status: ev.isError ? "error" : "complete",
            args: ev.args ?? {},
            result: resolvedResult,
            durationMs: ev.durationMs,
            isError: ev.isError,
            seq: env.seq,
            timestamp: env.timestamp
          });
        }
        break;
      }
      case "diff.recorded": {
        const msg = ensureLatestAssistant(env.seq, env.timestamp);
        msg.diffs.push(ev.diff);
        break;
      }
      case "artifact.emitted": {
        if (ev.artifact.deliveryRole === "intermediate") {
          break;
        }
        const msg = ensureLatestAssistant(env.seq, env.timestamp);
        msg.artifacts.push(ev.artifact);
        break;
      }
      case "file.produced": {
        if (ev.file.deliveryRole === "intermediate") {
          break;
        }
        const msg = ev.messageId
          ? ensureAssistant(ev.messageId, env.seq, env.timestamp)
          : ensureLatestAssistant(env.seq, env.timestamp);
        pushProducedFile(msg, ev.file);
        break;
      }
      case "bot.file.produced": {
        if (ev.file.deliveryRole === "intermediate") {
          break;
        }
        const msg = ensureLatestAssistant(env.seq, env.timestamp);
        pushProducedFile(msg, ev.file);
        break;
      }
      case "session.status": {
        if (ev.status === "idle" || ev.status === "paused" || ev.status === "error") {
          for (const msg of messages) {
            for (const tc of msg.toolCalls) {
              if (tc.status === "running") {
                const streamed = toolOutputs.get(tc.toolCallId)?.join("");
                if (streamed && !tc.result) {
                  tc.result = streamed;
                }
                tc.status = ev.status === "error" ? "error" : "complete";
                if (ev.status === "error") {
                  tc.isError = true;
                }
              }
            }
          }
        }
        break;
      }
    }
  }

  return messages;
}

/**
 * 为内嵌 JSON 或工具输出选择长度安全的 Markdown 代码围栏，避免内容中已有反引号破坏结构。
 * @author ding.shichen
 */
function wrapSafeCodeFence(text: string, lang = ""): string {
  let maxRun = 2;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  const fence = "`".repeat(maxRun + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

function escapeMarkdownTableCell(raw: string): string {
  return raw.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function summarizeToolResultText(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...（共 ${text.length} 字符，已截断展示）`;
}

/**
 * 将完整会话详情格式化为可下载的 UTF-8 Markdown 或结构化 JSON 导出内容。
 * 保证对话正文中的中文与代码块原样完整无损，并附带工具调用摘要与 Artifact 索引。
 * @author ding.shichen
 */
export function formatSessionExport(
  detail: SessionDetail,
  format: SessionExportFormat,
  exportedAt: string = new Date().toISOString()
): SessionExportResult {
  const effectiveEvents = resolveEffectiveExportEvents(detail.events);
  const messages = reconstructExportMessages(effectiveEvents);
  const allToolCalls = messages.flatMap((m) => m.toolCalls);
  const fileName = buildSessionExportFileName(
    detail.session.title,
    format,
    detail.session.id
  );

  const exportedArtifacts = detail.artifacts.filter(
    (artifact) => artifact.deliveryRole !== "intermediate"
  );
  const allProducedFiles = messages.flatMap((m) => m.producedFiles ?? []);
  if (format === "json") {
    const payload: SessionExportJsonPayload = {
      schemaVersion: 1,
      exportedAt,
      session: detail.session,
      messages,
      toolCalls: allToolCalls,
      artifacts: exportedArtifacts,
      ...(allProducedFiles.length > 0 ? { producedFiles: allProducedFiles } : {}),
      todos: detail.todos,
      diffs: detail.diffs,
      checkpoints: detail.checkpoints ?? [],
      usage: detail.usage,
      environment: detail.environment,
      events: effectiveEvents
    };
    return {
      format: "json",
      fileName,
      mimeType: "application/json;charset=utf-8",
      content: JSON.stringify(payload, null, 2),
      exportedAt
    };
  }

  const lines: string[] = [];
  lines.push(`# ${detail.session.title || "未命名对话"}`);
  lines.push("");
  lines.push("## 会话信息");
  lines.push("");
  lines.push(`- **会话 ID**: \`${detail.session.id}\``);
  if (detail.session.isEphemeral) {
    lines.push("- **会话模式**: 临时会话（本地记录在关闭或离开后清理）");
  }
  lines.push(`- **导出时间**: ${exportedAt}`);
  lines.push(`- **创建时间**: ${detail.session.createdAt}`);
  lines.push(`- **更新时间**: ${detail.session.updatedAt}`);
  lines.push(
    `- **权限模式**: ${getPermissionModeLabel(detail.session.permissionMode)}`
  );
  if (detail.session.modelId) {
    lines.push(`- **模型**: \`${detail.session.modelId}\``);
  }
  lines.push(`- **工作区路径**: \`${detail.session.workspaceRoot}\``);
  if (detail.session.worktree?.branch) {
    lines.push(`- **Git 分支**: \`${detail.session.worktree.branch}\``);
  }
  lines.push("");

  lines.push("## 对话记录");
  lines.push("");
  if (messages.length === 0) {
    lines.push("_暂无有效对话消息。_");
    lines.push("");
  } else {
    for (let idx = 0; idx < messages.length; idx += 1) {
      const msg = messages[idx]!;
      const roleLabel = msg.sender?.name
        ? msg.isNotice
          ? `${msg.sender.name}（系统通知）`
          : msg.sender.kind === "bot"
            ? `${msg.sender.name}（Bot）`
            : msg.sender.name
        : msg.isNotice
          ? "系统通知"
          : msg.role === "user"
            ? "用户"
            : "助手";
      lines.push(`### ${idx + 1}. ${roleLabel}（${msg.timestamp}）`);
      lines.push("");
      if (msg.attachments.length > 0) {
        const attachmentNames = msg.attachments.map((a) => `\`${a.name}\``).join("、");
        lines.push(`> 附件：${attachmentNames}`);
        lines.push("");
      }
      if (msg.reasoning) {
        lines.push("<details>");
        lines.push("<summary>思考过程</summary>");
        lines.push("");
        lines.push(msg.reasoning.trimEnd());
        lines.push("");
        lines.push("</details>");
        lines.push("");
      }
      if (msg.content) {
        // 原文保留用户与助手消息中的中文与 Markdown 代码块，避免二次转义破坏代码内容
        lines.push(msg.content);
        lines.push("");
      }
      if (msg.toolCalls.length > 0) {
        lines.push("#### 工具调用摘要");
        lines.push("");
        for (const tc of msg.toolCalls) {
          const statusLabel =
            tc.status === "error" || tc.isError
              ? "失败"
              : tc.status === "running"
                ? "执行中"
                : "完成";
          const durationText =
            typeof tc.durationMs === "number" ? ` · ${Math.round(tc.durationMs)}ms` : "";
          lines.push(`- **\`${tc.toolName}\`**（${statusLabel}${durationText}）`);
          if (tc.args && Object.keys(tc.args).length > 0) {
            lines.push("");
            lines.push(wrapSafeCodeFence(JSON.stringify(tc.args, null, 2), "json"));
          }
          if (tc.result !== undefined && tc.result !== "") {
            lines.push("");
            lines.push(wrapSafeCodeFence(summarizeToolResultText(tc.result), "text"));
          }
        }
        lines.push("");
      }
      if (msg.diffs.length > 0) {
        lines.push("#### 文件变更摘要");
        lines.push("");
        for (const diff of msg.diffs) {
          lines.push(`- \`${diff.filePath}\` (+${diff.additions} / -${diff.deletions})`);
        }
        lines.push("");
      }
      if (msg.producedFiles && msg.producedFiles.length > 0) {
        lines.push("#### 交付文件");
        lines.push("");
        for (const file of msg.producedFiles) {
          const metaParts = [file.path, file.mimeType].filter(Boolean).join(" · ");
          lines.push(`- \`${file.name}\`${metaParts ? `（${metaParts}）` : ""}`);
        }
        lines.push("");
      }
    }
  }

  if (exportedArtifacts.length > 0) {
    lines.push("## 产物索引");
    lines.push("");
    lines.push("| 标题 | 类型 | 版本 | 语言 / 路径 | 字符数 | 生成时间 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const art of exportedArtifacts) {
      const kindLabel = ARTIFACT_KIND_ZH[art.kind] ?? art.kind;
      const langOrPath = [art.language, art.filePath].filter(Boolean).join(" · ") || "-";
      lines.push(
        `| ${escapeMarkdownTableCell(art.title)} | ${escapeMarkdownTableCell(kindLabel)} | v${art.version} | ${escapeMarkdownTableCell(langOrPath)} | ${art.content.length} | ${escapeMarkdownTableCell(art.createdAt)} |`
      );
    }
    lines.push("");
  }

  if (detail.todos.length > 0) {
    lines.push("## 待办清单");
    lines.push("");
    for (const item of detail.todos) {
      const checked = item.status === "completed" ? "x" : " ";
      const statusLabel = TODO_STATUS_ZH[item.status] ?? item.status;
      lines.push(`- [${checked}] ${item.content}（${statusLabel}）`);
    }
    lines.push("");
  }

  return {
    format: "markdown",
    fileName,
    mimeType: "text/markdown;charset=utf-8",
    content: lines.join("\n"),
    exportedAt
  };
}
