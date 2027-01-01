import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import {
  filterFinalArtifacts,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type EnvironmentInfo,
  type FileDiffRecord,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type IEventLogStore,
  type IFileSystemDriver,
  type IHarnessDriver,
  type SessionDetail,
  type SessionSummary,
  type TodoItem,
  type ToolCategory,
  type TurnCheckpoint
} from "@tracking-harness/protocol";
import { normalizeWorkspaceVirtualPath } from "../backends/driver-backend-adapter.js";
import { EXIT_PLAN_MODE_TOOL_NAME } from "../middleware/plan-mode.js";
import { buildBackgroundTaskNotificationText } from "./background-task-manager.js";
import { aggregateTokenUsageFromEvents, extractTextContent } from "../utils/tokens.js";
import type { RestoredInterruptedTurnState } from "./engine-types.js";
import {
  formatAttachmentContextBlock,
  readImageAttachmentForVision,
  resolveFsForRoot
} from "./prompt-and-turn-input.js";

/** 按回退事件裁掉被撤销的历史，得到用户现在仍能看到的事件序列。 */
export function resolveEffectiveEvents(
  events: readonly HarnessEventEnvelope[]
): HarnessEventEnvelope[] {
  let effective: HarnessEventEnvelope[] = [];
  for (const env of events) {
    if (env.event.type === "session.rewound") {
      const toSeq = env.event.toSeq;
      effective = effective.filter((item) => item.seq <= toSeq);
      continue;
    }
    effective.push(env);
  }
  return effective;
}

const SIDE_CHAT_HISTORY_EVENT_TYPES = [
  "message.user",
  "message.completed",
  "background_task.completed"
] as const;

function isSideChatHistoryEvent(env: HarnessEventEnvelope): boolean {
  return (
    env.event.type === "message.user" ||
    env.event.type === "message.completed" ||
    (env.event.type === "background_task.completed" && !env.event.stoppedByUser)
  );
}

/**
 * 根据 `session.rewound` 事件计算仍然有效的 `seq` 不交区间列表（按从新到旧排序）。
 * 每段区间的语义为 `(afterSeq, maxSeqInclusive]`，`maxSeqInclusive` 省略表示无上界。
 *
 * @author ding.shichen
 */
export function computeEffectiveSeqIntervalsDesc(
  rewindEvents: readonly HarnessEventEnvelope[]
): Array<{ afterSeq: number; maxSeqInclusive?: number }> {
  const excluded: Array<{ startExclusive: number; endInclusive: number }> = [];
  for (const env of rewindEvents) {
    if (env.event.type !== "session.rewound") continue;
    const toSeq = Math.max(0, env.event.toSeq);
    if (toSeq < env.seq) {
      excluded.push({ startExclusive: toSeq, endInclusive: env.seq });
    }
  }
  if (excluded.length === 0) {
    return [{ afterSeq: 0 }];
  }

  // 按区间的上界倒序排序并合并重叠或相邻的被撤销区间
  excluded.sort(
    (a, b) => b.endInclusive - a.endInclusive || a.startExclusive - b.startExclusive
  );
  const merged: Array<{ startExclusive: number; endInclusive: number }> = [];
  for (const range of excluded) {
    const prev = merged[merged.length - 1];
    if (prev && range.endInclusive >= prev.startExclusive) {
      prev.startExclusive = Math.min(prev.startExclusive, range.startExclusive);
    } else {
      merged.push({ ...range });
    }
  }

  // 取被撤销区间的补集，按从新到旧生成存活区间
  const surviving: Array<{ afterSeq: number; maxSeqInclusive?: number }> = [];
  surviving.push({ afterSeq: merged[0]!.endInclusive });
  for (let i = 0; i < merged.length - 1; i += 1) {
    const newerExcl = merged[i]!;
    const olderExcl = merged[i + 1]!;
    if (newerExcl.startExclusive > olderExcl.endInclusive) {
      surviving.push({
        afterSeq: olderExcl.endInclusive,
        maxSeqInclusive: newerExcl.startExclusive
      });
    }
  }
  const oldestExcl = merged[merged.length - 1]!;
  if (oldestExcl.startExclusive > 0) {
    surviving.push({
      afterSeq: 0,
      maxSeqInclusive: oldestExcl.startExclusive
    });
  }
  return surviving;
}

/**
 * 从会话事件流尾部按事件类型和有效历史区间读取侧边对话所需的最近主对话事件，
 * 避免全量读取并反序列化海量早期工具调用与流式增量事件；当底层存储不支持 `readByTypes` 时自动回退。
 *
 * @author ding.shichen
 */
export async function readRecentEffectiveEventsForSideChat(
  eventsStore: IEventLogStore,
  sessionId: string,
  limit = 30
): Promise<HarnessEventEnvelope[]> {
  const cappedLimit = Math.max(0, Math.floor(limit));
  if (cappedLimit === 0) return [];

  if (!eventsStore.readByTypes) {
    const existingEvents = await eventsStore.readAfter(sessionId, 0);
    return resolveEffectiveEvents(existingEvents)
      .filter(isSideChatHistoryEvent)
      .slice(-cappedLimit);
  }

  const rewindEvents = await eventsStore.readByTypes(sessionId, ["session.rewound"], {
    order: "desc"
  });
  const intervals = computeEffectiveSeqIntervalsDesc(rewindEvents);
  const collectedDesc: HarnessEventEnvelope[] = [];

  for (const interval of intervals) {
    if (collectedDesc.length >= cappedLimit) break;
    let cursorMaxSeq = interval.maxSeqInclusive;
    while (collectedDesc.length < cappedLimit) {
      if (cursorMaxSeq !== undefined && cursorMaxSeq <= interval.afterSeq) {
        break;
      }
      const need = cappedLimit - collectedDesc.length;
      const batch = await eventsStore.readByTypes(sessionId, SIDE_CHAT_HISTORY_EVENT_TYPES, {
        afterSeq: interval.afterSeq,
        maxSeqInclusive: cursorMaxSeq,
        limit: need,
        order: "desc"
      });
      if (batch.length === 0) break;

      for (const env of batch) {
        if (isSideChatHistoryEvent(env)) {
          collectedDesc.push(env);
          if (collectedDesc.length >= cappedLimit) break;
        }
      }
      if (batch.length < need) break;
      const oldestSeqInBatch = batch[batch.length - 1]!.seq;
      if (oldestSeqInBatch <= interval.afterSeq + 1) break;
      cursorMaxSeq = oldestSeqInBatch - 1;
    }
  }

  collectedDesc.reverse();
  return collectedDesc;
}

/** 找到当前有效历史里最后一条用户消息，用来定位正在进行的回合。 */
export function findLastUserMessageId(
  events: readonly HarnessEventEnvelope[]
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!.event;
    if (ev.type === "message.user") {
      return ev.messageId;
    }
  }
  return undefined;
}

/** 取最近一次已记录的检查点，作为续跑或回放的起点。 */
export function findLatestCheckpointId(
  events: readonly HarnessEventEnvelope[]
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!.event;
    if (ev.type === "checkpoint.recorded") {
      return ev.checkpointId;
    }
  }
  return undefined;
}

/** 从一条用户消息往后找本回合结束序号，停在下一条用户消息之前。 */
export function findTurnEndSeq(
  events: readonly HarnessEventEnvelope[],
  anchorIdx: number
): number {
  let endIdx = anchorIdx;
  for (let i = anchorIdx + 1; i < events.length; i += 1) {
    const ev = events[i]!.event;
    if (ev.type === "message.user") break;
    if (
      ev.type === "context.snapshot" ||
      (ev.type === "session.status" && (ev.status === "idle" || ev.status === "paused"))
    ) {
      endIdx = i;
      continue;
    }
    break;
  }
  return events[endIdx]!.seq;
}

/** 返回本回合最后一个事件的下标，供切片重放时包含完整边界。 */
export function findTurnBoundaryEndIndex(
  events: readonly HarnessEventEnvelope[],
  userIdx: number
): number {
  let endIdx = userIdx;
  for (let i = userIdx + 1; i < events.length; i += 1) {
    if (events[i]!.event.type === "message.user") break;
    endIdx = i;
  }
  return endIdx;
}

/** 由消息编号反查它所属用户回合的起点；助手消息会回溯到前面的用户消息。 */
export function findTurnUserEventIndex(
  events: readonly HarnessEventEnvelope[],
  messageId: string,
  userMessageId?: string
): number {
  if (userMessageId) {
    const byUserId = events.findIndex(
      (env) => env.event.type === "message.user" && env.event.messageId === userMessageId
    );
    if (byUserId >= 0) return byUserId;
  }

  let matchIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!.event;
    if (
      (ev.type === "message.user" ||
        ev.type === "message.completed" ||
        ev.type === "token.delta" ||
        ev.type === "reasoning.delta" ||
        ev.type === "tool.started" ||
        ev.type === "tool.updated" ||
        ev.type === "tool.completed") &&
      ev.messageId === messageId
    ) {
      matchIdx = i;
      if (ev.type === "message.user" || ev.type === "message.completed") break;
    }
  }
  if (matchIdx < 0) return -1;

  for (let i = matchIdx; i >= 0; i -= 1) {
    if (events[i]!.event.type === "message.user") {
      return i;
    }
  }
  return -1;
}

/** 事件日志里没有原始模型消息时，用用户事件拼出可继续对话的人类消息（保留完整附件路径说明）。 */
export function buildFallbackHumanMessage(
  ev: Extract<HarnessEvent, { type: "message.user" }>
): HumanMessage {
  const attachmentBlock = formatAttachmentContextBlock(ev.attachments ?? []);
  const content = [ev.content, attachmentBlock].filter(Boolean).join("\n\n");
  return new HumanMessage({ id: ev.messageId, content });
}

/**
 * 异步从工作区驱动重新加载用户历史消息中的图片附件：
 * - 当当前模型支持读图且磁盘文件可读时，恢复多模态 `image_url`（带 `detail: "auto"`）与完整路径说明；
 * - 若图片已从磁盘移除或超出体积上限，保留精确路径并明确标注不可用，避免模型误扫仓库无关图片。
 *
 * @author ding.shichen
 */
export async function buildFallbackHumanMessageWithAttachments(
  ev: Extract<HarnessEvent, { type: "message.user" }>,
  options: {
    driver: IHarnessDriver;
    workspaceRoot?: string;
    supportsVision: boolean;
  }
): Promise<HumanMessage> {
  const attachments = ev.attachments ?? [];
  const imageAttachments = attachments.filter((a) => a.kind === "image");
  if (imageAttachments.length === 0 || !options.supportsVision) {
    return buildFallbackHumanMessage(ev);
  }

  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const sessionFs = resolveFsForRoot(options.driver, options.workspaceRoot);
  const imageParts: Array<{ type: "image_url"; image_url: { url: string; detail: "auto" } }> = [];
  const inlineImagePaths = new Set<string>();
  const missingImagePaths = new Set<string>();

  for (const att of imageAttachments) {
    let loaded = await readImageAttachmentForVision(sessionFs, att);
    if (!loaded && sessionFs !== options.driver.fs) {
      loaded = await readImageAttachmentForVision(options.driver.fs, att);
    }
    if (!loaded || loaded.byteLength > MAX_IMAGE_BYTES) {
      missingImagePaths.add(att.path);
      continue;
    }
    inlineImagePaths.add(att.path);
    imageParts.push({
      type: "image_url",
      image_url: {
        url: `data:${loaded.mimeType};base64,${loaded.b64}`,
        detail: "auto"
      }
    });
  }

  const attachmentBlock = formatAttachmentContextBlock(attachments, {
    inlineImagePaths,
    missingImagePaths
  });
  const fullText = [ev.content, attachmentBlock].filter(Boolean).join("\n\n");
  return imageParts.length > 0
    ? new HumanMessage({
        id: ev.messageId,
        content: [{ type: "text", text: fullText }, ...imageParts]
      })
    : new HumanMessage({ id: ev.messageId, content: fullText });
}

/** 把有效事件还原成模型可消费的人类与助手消息，不含工具过程细节。 */
export function reconstructChatHistoryMessages(
  events: readonly HarnessEventEnvelope[]
): BaseMessage[] {
  const effective = resolveEffectiveEvents(events);
  const out: BaseMessage[] = [];
  for (const env of effective) {
    if (env.event.type === "message.user") {
      out.push(buildFallbackHumanMessage(env.event));
    } else if (env.event.type === "message.completed") {
      out.push(new AIMessage({ id: env.event.messageId, content: env.event.content }));
    } else if (env.event.type === "background_task.completed" && !env.event.stoppedByUser) {
      out.push(
        new HumanMessage({
          id: `bg_hist_${env.event.task.taskId}`,
          content: buildBackgroundTaskNotificationText(env.event.task)
        })
      );
    }
  }
  return out;
}

/**
 * 异步重建会话历史消息，并在支持读图时按需从工作区恢复历史用户消息的图片附件，
 * 避免 checkpoint 降级、回退/编辑重发、分叉或侧边对话后静默丢失图片与附件路径。
 *
 * @author ding.shichen
 */
export async function reconstructChatHistoryMessagesWithAttachments(
  events: readonly HarnessEventEnvelope[],
  options: {
    driver: IHarnessDriver;
    workspaceRoot?: string;
    supportsVision: boolean;
  }
): Promise<BaseMessage[]> {
  const effective = resolveEffectiveEvents(events);
  const out: BaseMessage[] = [];
  for (const env of effective) {
    if (env.event.type === "message.user") {
      out.push(await buildFallbackHumanMessageWithAttachments(env.event, options));
    } else if (env.event.type === "message.completed") {
      out.push(new AIMessage({ id: env.event.messageId, content: env.event.content }));
    } else if (env.event.type === "background_task.completed" && !env.event.stoppedByUser) {
      out.push(
        new HumanMessage({
          id: `bg_hist_${env.event.task.taskId}`,
          content: buildBackgroundTaskNotificationText(env.event.task)
        })
      );
    }
  }
  return out;
}

/** 把工具结果整理成事件里可读的文本；图片等二进制只保留类型和大小。 */
export function formatToolMessageResultForEvent(content: unknown): string {
  const text = extractTextContent(content);
  if (text) return text;
  if (Array.isArray(content)) {
    const summaries: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      const type = typeof rec.type === "string" ? rec.type : "";
      if (type === "image" || type === "file" || type === "audio" || type === "video") {
        const mimeType = typeof rec.mimeType === "string" ? rec.mimeType : "application/octet-stream";
        const data = typeof rec.data === "string" ? rec.data.replace(/\s+/g, "") : "";
        const byteCount = data ? Buffer.from(data, "base64").byteLength : 0;
        summaries.push(`已读取二进制文件（${mimeType}，${byteCount} 字节）`);
      } else if (type === "image_url") {
        const rawUrl =
          typeof rec.image_url === "string"
            ? rec.image_url
            : rec.image_url && typeof rec.image_url === "object" && typeof (rec.image_url as { url?: unknown }).url === "string"
              ? ((rec.image_url as { url: string }).url)
              : "";
        const dataMatch = /^data:([^;,]+);base64,(.+)$/i.exec(rawUrl);
        if (dataMatch) {
          const mimeType = dataMatch[1] ?? "image/png";
          const byteCount = Buffer.from((dataMatch[2] ?? "").replace(/\s+/g, ""), "base64").byteLength;
          summaries.push(`已读取二进制文件（${mimeType}，${byteCount} 字节）`);
        } else {
          summaries.push("已读取图片内容");
        }
      }
    }
    if (summaries.length > 0) return summaries.join("\n");
  }
  return "";
}

/** 按工具名归到文件、命令、浏览器、MCP 等类别，供时间线和权限展示使用。 */
export function classifyToolCategory(toolName: string): ToolCategory {
  if (["ls", "read_file", "write_file", "edit_file", "delete", "glob", "grep"].includes(toolName)) {
    return "filesystem";
  }
  if (toolName === "execute") return "shell";
  if (toolName === "web_search" || toolName === "web_fetch") return "web";
  if (toolName.startsWith("browser_")) return "browser";
  if (toolName === "write_todos" || toolName === EXIT_PLAN_MODE_TOOL_NAME) return "planning";
  if (toolName === "task" || toolName === "bg_subagent") return "subagent";
  if (toolName === "bg_output" || toolName === "bg_stop" || toolName === "bg_list") return "shell";
  if (toolName === "generate_image" || toolName === "generate_video") return "system";
  if (toolName.includes("__")) return "mcp";
  return "system";
}

/**
 * 裁剪面向客户端 `session.get` 响应的 Diff 快照，剔除仅供服务端回滚使用的全量文件内容
 * （`beforeContent` / `afterContent`），避免在 `detail.events` 与 `detail.diffs` 中双倍传输大文件。
 *
 * @author ding.shichen
 */
function stripDiffContentSnapshots(diff: FileDiffRecord): FileDiffRecord {
  if (diff.beforeContent === undefined && diff.afterContent === undefined) {
    return diff;
  }
  return {
    diffId: diff.diffId,
    filePath: diff.filePath,
    additions: diff.additions,
    deletions: diff.deletions,
    patch: diff.patch,
    ...(diff.existedBefore !== undefined ? { existedBefore: diff.existedBefore } : {}),
    timestamp: diff.timestamp
  };
}

/**
 * 面向 `session.get` 响应做无损事件压紧：
 * 1. 将严格相邻、同 `runId` / `messageId` / `segmentIndex` 的 `reasoning.delta` 或 `token.delta` 合并为单条事件，
 *    保留末条事件的 `seq` 与 `timestamp`（保证 `afterSeq` 增量续接语义完全不变），
 *    并在思考分片以 `**` 开头时断开合并以完整保留前端加粗小节换行边界；
 * 2. 剔除 `diff.recorded` 中仅供服务端回滚使用的 `beforeContent` / `afterContent` 大字段。
 *
 * @author ding.shichen
 */
export function compactEventsForDetailResponse(
  events: readonly HarnessEventEnvelope[]
): HarnessEventEnvelope[] {
  if (events.length === 0) return [];
  const compacted: HarnessEventEnvelope[] = [];
  for (const env of events) {
    const ev = env.event;
    if (ev.type === "diff.recorded") {
      const slimDiff = stripDiffContentSnapshots(ev.diff);
      compacted.push(
        slimDiff === ev.diff ? env : { ...env, event: { ...ev, diff: slimDiff } }
      );
      continue;
    }

    const prev = compacted[compacted.length - 1];
    if (
      prev &&
      ev.type === "reasoning.delta" &&
      prev.event.type === "reasoning.delta" &&
      prev.runId === env.runId &&
      prev.event.messageId === ev.messageId &&
      prev.event.segmentIndex === ev.segmentIndex &&
      !ev.delta.startsWith("**")
    ) {
      compacted[compacted.length - 1] = {
        ...env,
        event: {
          ...prev.event,
          delta: prev.event.delta + ev.delta
        }
      };
      continue;
    }

    if (
      prev &&
      ev.type === "token.delta" &&
      prev.event.type === "token.delta" &&
      prev.runId === env.runId &&
      prev.event.messageId === ev.messageId &&
      prev.event.segmentIndex === ev.segmentIndex
    ) {
      compacted[compacted.length - 1] = {
        ...env,
        event: {
          ...prev.event,
          delta: prev.event.delta + ev.delta
        }
      };
      continue;
    }

    compacted.push(env);
  }
  return compacted;
}

/** 从会话摘要和事件日志组装详情：待办、差异、产物、检查点和用量都在这里还原。 */
export function reconstructSessionDetail(
  session: SessionSummary,
  events: HarnessEventEnvelope[],
  environment?: EnvironmentInfo
): SessionDetail {
  const effectiveEvents = resolveEffectiveEvents(events);
  let todos: TodoItem[] = [];
  const diffs: SessionDetail["diffs"] = [];
  const artifacts: SessionDetail["artifacts"] = [];
  const checkpoints: TurnCheckpoint[] = [];
  let context: SessionDetail["context"];

  for (const env of effectiveEvents) {
    switch (env.event.type) {
      case "todo.updated":
        todos = env.event.items;
        break;
      case "diff.recorded":
        diffs.push(stripDiffContentSnapshots(env.event.diff));
        break;
      case "artifact.emitted":
        artifacts.push(env.event.artifact);
        break;
      case "checkpoint.recorded":
        checkpoints.push({
          checkpointId: env.event.checkpointId,
          parentCheckpointId: env.event.parentCheckpointId,
          userMessageId: env.event.userMessageId,
          assistantMessageId: env.event.assistantMessageId,
          seq: env.seq,
          messageCount: env.event.messageCount,
          timestamp: env.timestamp
        });
        break;
      case "context.snapshot":
        context = env.event.snapshot;
        break;
    }
  }

  return {
    session,
    events: compactEventsForDetailResponse(events),
    todos,
    diffs,
    artifacts: filterFinalArtifacts(artifacts),
    checkpoints,
    context,
    environment,
    usage: aggregateTokenUsageFromEvents(events)
  };
}

async function readCurrentFileSnapshotForRestore(
  fsDriver: IFileSystemDriver,
  filePath: string
): Promise<{ exists: boolean; content: string }> {
  const exists = await fsDriver.exists(filePath);
  if (!exists) {
    return { exists: false, content: "" };
  }
  try {
    const raw = await fsDriver.readRaw(filePath);
    return { exists: true, content: raw.content.join("\n") };
  } catch {
    return { exists: true, content: await fsDriver.read(filePath, 0, 5000) };
  }
}

/**
 * 按 cutoffSeq 之后的 diff.recorded 快照逆向还原或删除工作区文件；
 * 还原前核对磁盘当前内容是否仍等于 Agent 最后一次记录的改动，若存在外部后续编辑则保留当前文件并返回冲突。
 *
 * @author ding.shichen
 */
export async function restoreDiffFilesAfterSeq(
  fsDriver: IFileSystemDriver,
  events: readonly HarnessEventEnvelope[],
  cutoffSeq: number
): Promise<{
  restoredFiles: string[];
  failedFiles: Array<{ filePath: string; error: string }>;
}> {
  const diffRangeByFile = new Map<
    string,
    { earliest: FileDiffRecord; latest: FileDiffRecord }
  >();
  for (const env of events) {
    if (env.seq <= cutoffSeq || env.event.type !== "diff.recorded") continue;
    const diff = env.event.diff;
    const existing = diffRangeByFile.get(diff.filePath);
    if (!existing) {
      diffRangeByFile.set(diff.filePath, { earliest: diff, latest: diff });
    } else {
      existing.latest = diff;
    }
  }

  const restoredFiles: string[] = [];
  const failedFiles: Array<{ filePath: string; error: string }> = [];

  for (const [filePath, { earliest, latest }] of diffRangeByFile.entries()) {
    try {
      if (latest.afterContent === undefined) {
        failedFiles.push({
          filePath,
          error: "缺少 Agent 修改后的文件快照，无法校验外部改动冲突，已保留当前文件。"
        });
        continue;
      }

      const current = await readCurrentFileSnapshotForRestore(fsDriver, filePath);
      if (!current.exists) {
        if (earliest.existedBefore === false) {
          // Agent 新建的文件已被移除，磁盘已处于回退前的不存在状态，无需再次写入或删除
          restoredFiles.push(filePath);
        } else {
          failedFiles.push({
            filePath,
            error: "文件在 Agent 修改后已被外部删除，存在冲突，已跳过还原。"
          });
        }
        continue;
      }

      if (current.content !== latest.afterContent) {
        failedFiles.push({
          filePath,
          error: "文件在 Agent 修改后已被外部修改，存在冲突，已保留当前文件内容。"
        });
        continue;
      }

      if (earliest.existedBefore === false) {
        if (fsDriver.delete) {
          const res = await fsDriver.delete(filePath);
          if (res.error) {
            failedFiles.push({ filePath, error: res.error });
          } else {
            restoredFiles.push(filePath);
          }
        } else {
          const res = await fsDriver.write(filePath, "");
          if (res.error) {
            failedFiles.push({ filePath, error: res.error });
          } else {
            restoredFiles.push(filePath);
          }
        }
        continue;
      }

      if (earliest.beforeContent !== undefined) {
        const res = await fsDriver.write(filePath, earliest.beforeContent);
        if (res.error) {
          failedFiles.push({ filePath, error: res.error });
        } else {
          restoredFiles.push(filePath);
        }
      } else {
        failedFiles.push({
          filePath,
          error: "缺少 Agent 修改前的文件快照，无法还原。"
        });
      }
    } catch (err) {
      failedFiles.push({
        filePath,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  return { restoredFiles, failedFiles };
}

/**
 * 校验并解析拟通过 `deliver_file` 对外交付的本地/沙箱文件元数据。
 * 复用 `normalizeWorkspaceVirtualPath` 统一解析物理绝对路径、工单虚拟前缀、相对路径与历史嵌套路径，
 * 确保返回给上层的始终是规范的当前工作区/工单内路径（不会重复拼接物理根或工单前缀）。
 *
 * @author ding.shichen
 */
export async function resolveDeliverableFileForFs(
  fsDriver: IFileSystemDriver,
  rawFilePath: string,
  options?: { stripWorkPrefix?: string; title?: string }
): Promise<{ path: string; name: string; sizeBytes: number; mimeType: string } | { error: string }> {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { error: "该路径属于受保护或内部目录，无法作为交付物。" };
  }
  const normalizedVirtual = await normalizeWorkspaceVirtualPath(trimmed, fsDriver, {
    allowWorkspaceAlias: true,
    ...(options?.stripWorkPrefix ? { stripVirtualPrefix: options.stripWorkPrefix } : {})
  });
  // 拒绝越出当前根的 Windows 绝对路径或包含路径穿越的归一化结果
  if (
    /^\/?[A-Za-z]:(?:\/|$)/.test(normalizedVirtual) ||
    normalizedVirtual.split("/").some((seg) => seg === "..")
  ) {
    return { error: "该路径属于受保护或内部目录，无法作为交付物。" };
  }

  const resolvedPath = normalizeLibraryFilePath(normalizedVirtual);
  if (!resolvedPath || resolvedPath === "/" || isExcludedLibraryFilePath(resolvedPath)) {
    return { error: "该路径属于受保护或内部目录，无法作为交付物。" };
  }

  const probe = async (
    targetPath: string
  ): Promise<{ sizeBytes: number } | { isDir: true } | null> => {
    try {
      if (fsDriver.stat) {
        const st = await fsDriver.stat(targetPath);
        if (!st) return null;
        if (st.isDir) return { isDir: true };
        return { sizeBytes: st.size };
      }
      const raw = await fsDriver.readRaw(targetPath);
      return { sizeBytes: Buffer.byteLength(raw.content.join("\n"), "utf8") };
    } catch {
      return null;
    }
  };

  const probed = await probe(resolvedPath);
  if (!probed) {
    return { error: `文件 ${resolvedPath} 不存在或无法读取，请先生成文件。` };
  }
  if ("isDir" in probed) {
    return { error: `路径 ${resolvedPath} 是目录，无法作为文件交付。` };
  }

  const baseName = resolvedPath.split("/").pop() || resolvedPath;
  const name = options?.title?.trim() || baseName;
  const mimeType = inferMimeTypeFromFilename(baseName);
  return { path: resolvedPath, name, sizeBytes: probed.sizeBytes, mimeType };
}

/**
 * 从中断前已持久化的事件日志中恢复当前未完结回合的助手消息上下文，
 * 确保审批/澄清/接管续跑时继续沿用同一 `assistantMessageId` 与时间线分段状态。
 *
 * @author ding.shichen
 */
export function restoreInterruptedTurnState(
  effectiveEvents: readonly HarnessEventEnvelope[],
  preferredAssistantMessageId?: string
): RestoredInterruptedTurnState | null {
  let lastUserIdx = -1;
  for (let i = effectiveEvents.length - 1; i >= 0; i -= 1) {
    if (effectiveEvents[i]!.event.type === "message.user") {
      lastUserIdx = i;
      break;
    }
  }
  const turnEvents = effectiveEvents.slice(lastUserIdx + 1);
  if (turnEvents.length === 0) {
    return null;
  }
  if (turnEvents.some((env) => env.event.type === "message.completed")) {
    return null;
  }

  let assistantMessageId = preferredAssistantMessageId;
  if (!assistantMessageId) {
    for (let i = turnEvents.length - 1; i >= 0; i -= 1) {
      const ev = turnEvents[i]!.event;
      if (
        (ev.type === "reasoning.delta" ||
          ev.type === "token.delta" ||
          ev.type === "tool.started" ||
          ev.type === "tool.updated" ||
          ev.type === "tool.completed") &&
        ev.messageId
      ) {
        assistantMessageId = ev.messageId;
        break;
      }
    }
  }
  if (!assistantMessageId) {
    return null;
  }

  let accumulatedText = "";
  let accumulatedReasoning = "";
  let currentSegmentIndex = 0;
  let currentSegmentKind: "none" | "activity" | "text" = "none";
  const startedTools = new Map<
    string,
    {
      toolName: string;
      args: Record<string, unknown>;
      startedAtMs: number;
      parentToolCallId?: string;
    }
  >();
  const completedToolIds = new Set<string>();
  const activeTaskToolCallIds: string[] = [];

  const advanceSegment = (kind: "activity" | "text", explicitSegmentIndex?: number): void => {
    if (typeof explicitSegmentIndex === "number" && Number.isFinite(explicitSegmentIndex)) {
      currentSegmentIndex = Math.max(currentSegmentIndex, explicitSegmentIndex);
      currentSegmentKind = kind;
      return;
    }
    if (currentSegmentKind === "none") {
      currentSegmentKind = kind;
    } else if (currentSegmentKind !== kind) {
      currentSegmentIndex += 1;
      currentSegmentKind = kind;
    }
  };

  for (const env of turnEvents) {
    const ev = env.event;
    const belongsToAssistant = !("messageId" in ev) || !ev.messageId || ev.messageId === assistantMessageId;
    if (!belongsToAssistant) continue;

    switch (ev.type) {
      case "reasoning.delta": {
        if (ev.delta) {
          accumulatedReasoning += ev.delta;
          advanceSegment("activity", ev.segmentIndex);
        }
        break;
      }
      case "token.delta": {
        if (ev.delta) {
          accumulatedText += ev.delta;
          advanceSegment("text", ev.segmentIndex);
        }
        break;
      }
      case "message.reset": {
        accumulatedText = ev.content;
        accumulatedReasoning = ev.reasoning ?? "";
        if (ev.segmentIndex !== undefined) {
          currentSegmentIndex = ev.segmentIndex;
        }
        if (ev.segmentKind !== undefined) {
          currentSegmentKind = ev.segmentKind;
        }
        break;
      }
      case "tool.started": {
        advanceSegment("activity", ev.segmentIndex);
        const existing = startedTools.get(ev.toolCallId);
        const parsedTs = Date.parse(env.timestamp);
        const startedAtMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
        startedTools.set(ev.toolCallId, {
          toolName: ev.toolName,
          args: existing ? { ...existing.args, ...ev.args } : { ...ev.args },
          startedAtMs: existing ? existing.startedAtMs : startedAtMs,
          ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
        });
        if (!ev.parentToolCallId && ev.toolName === "task" && !activeTaskToolCallIds.includes(ev.toolCallId)) {
          activeTaskToolCallIds.push(ev.toolCallId);
        }
        break;
      }
      case "tool.updated": {
        const existing = startedTools.get(ev.toolCallId);
        if (existing) {
          startedTools.set(ev.toolCallId, {
            ...existing,
            ...(ev.toolName ? { toolName: ev.toolName } : {}),
            args: { ...existing.args, ...ev.args }
          });
        }
        break;
      }
      case "tool.completed": {
        completedToolIds.add(ev.toolCallId);
        const taskIdx = activeTaskToolCallIds.lastIndexOf(ev.toolCallId);
        if (taskIdx >= 0) {
          activeTaskToolCallIds.splice(taskIdx, 1);
        }
        break;
      }
    }
  }

  return {
    assistantMessageId,
    accumulatedText,
    accumulatedReasoning,
    currentSegmentIndex,
    currentSegmentKind,
    startedTools,
    activeTaskToolCallIds: activeTaskToolCallIds.filter((id) => !completedToolIds.has(id))
  };
}
