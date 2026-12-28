import { z } from "zod";
import {
  PermissionModeSchema,
  ReasoningEffortSchema,
  SessionKindSchema,
  SessionParticipantSchema,
  SessionWorktreeInfoSchema
} from "./models.js";

/**
 * 会话状态枚举 Schema，定义会话在生命周期内可能处于的所有状态。
 * @author ding.shichen
 */
export const SessionStatusSchema = z.enum([
  "idle",
  "running",
  "awaiting_approval",
  "awaiting_clarification",
  "awaiting_takeover",
  "paused",
  "error"
]);
/**
 * 会话运行状态类型。
 * @author ding.shichen
 */
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/**
 * 会话状态机的合法状态迁移映射表，键为当前状态，值为允许迁移的目标状态列表。
 * @author ding.shichen
 */
export const ALLOWED_SESSION_TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
  idle: ["running", "error"],
  running: [
    "idle",
    "awaiting_approval",
    "awaiting_clarification",
    "awaiting_takeover",
    "paused",
    "error"
  ],
  awaiting_approval: ["running", "paused", "idle", "error"],
  awaiting_clarification: ["running", "paused", "idle", "error"],
  awaiting_takeover: ["running", "paused", "idle", "error"],
  paused: ["running", "idle", "error"],
  error: ["running", "idle"]
};

/**
 * 判断会话状态是否允许从 `from` 迁移到 `to`（同状态迁移视为合法）。
 * @author ding.shichen
 */
export function canTransitionSessionStatus(from: SessionStatus, to: SessionStatus): boolean {
  if (from === to) return true;
  return ALLOWED_SESSION_TRANSITIONS[from].includes(to);
}

/**
 * 断言会话状态迁移合法，若不合法则抛出异常。
 * @author ding.shichen
 */
export function assertValidSessionTransition(from: SessionStatus, to: SessionStatus): void {
  if (!canTransitionSessionStatus(from, to)) {
    throw new Error(`Invalid session status transition: ${from} -> ${to}`);
  }
}

/**
 * 会话分组关联参考资料条目数据结构 Schema（指向工作区内的文档或代码路径）。
 * @author ding.shichen
 */
export const SessionGroupReferenceSchema = z.object({
  id: z.string(),
  path: z.string().trim().min(1),
  label: z.string().trim().optional(),
  note: z.string().optional()
});
/**
 * 会话分组关联参考资料条目类型。
 * @author ding.shichen
 */
export type SessionGroupReference = z.infer<typeof SessionGroupReferenceSchema>;

/**
 * 会话自定义分组（轻量 Project）数据结构 Schema，支持专属系统指令与关联参考资料。
 * @author ding.shichen
 */
export const SessionGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  systemInstructions: z.string().optional(),
  references: z.array(SessionGroupReferenceSchema).optional(),
  sortOrder: z.number().int().default(0),
  createdAt: z.string(),
  updatedAt: z.string()
});
/**
 * 会话自定义分组信息类型。
 * @author ding.shichen
 */
export type SessionGroup = z.infer<typeof SessionGroupSchema>;

/**
 * 会话单用户多设备控制权状态数据结构 Schema（同一时刻仅允许一个活跃控制客户端）。
 * @author ding.shichen
 */
export const SessionControlStateSchema = z.object({
  controllerClientId: z.string().min(1),
  controllerDeviceLabel: z.string().optional(),
  controlledAt: z.string(),
  controlEpoch: z.number().int().positive(),
  allowRemoteControl: z.boolean().default(true)
});
/**
 * 会话单用户多设备控制权状态类型。
 * @author ding.shichen
 */
export type SessionControlState = z.infer<typeof SessionControlStateSchema>;

/**
 * 会话摘要信息数据结构 Schema。
 * @author ding.shichen
 */
export const SessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: SessionKindSchema.optional(),
  botId: z.string().optional(),
  ownerUserId: z.string().optional(),
  lastMessagePreview: z.string().optional(),
  participants: z.array(SessionParticipantSchema).optional(),
  status: SessionStatusSchema,
  /** 该会话当前仍在运行中的交互式后台任务数（Shell / 子代理），主回合完成后若大于 0 仍视为运行中。 */
  runningBackgroundTaskCount: z.number().int().nonnegative().optional(),
  permissionMode: PermissionModeSchema.default("auto"),
  workspaceRoot: z.string(),
  /** 所属本地项目 ID；缺失表示无项目工作或云端会话 */
  projectId: z.string().optional(),
  /** 当前会话是否运行于无项目/无目录的会话隔离临时空间 */
  isScratchWorkspace: z.boolean().optional(),
  modelId: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  lastSeq: z.number().int().nonnegative().default(0),
  /**
   * 会话是否为只读状态（如对方成员已禁用的现有一对一会话，允许查看历史记录但不可发送新消息）。
   * @author ding.shichen
   */
  readOnly: z.boolean().optional(),
  isUnread: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  isMuted: z.boolean().optional(),
  isEphemeral: z.boolean().optional(),
  groupId: z.string().optional(),
  worktree: SessionWorktreeInfoSchema.optional(),
  control: SessionControlStateSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * 普通会话中用户最后一次发送消息的时间（ISO 字符串），用于会话列表稳定降序排列。
   * 缺失时（例如新建但尚未发消息的会话）排序应回退至 `createdAt`。
   * @author ding.shichen
   */
  lastUserMessageAt: z.string().optional()
});
/**
 * 会话摘要信息类型。
 * @author ding.shichen
 */
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/**
 * 解析普通会话的排序时间戳（毫秒）：优先取用户最后一次发送消息时间，无则回退至创建时间。
 * @author ding.shichen
 */
export function resolveSessionSortTimestamp(
  session: Pick<SessionSummary, "lastUserMessageAt" | "createdAt">
): number {
  const ts = Date.parse(session.lastUserMessageAt || session.createdAt || "");
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * 解析会话在统一列表中的排序时间戳（毫秒）：
 * IM 会话（`bot_dm` / `user_dm` / `group`）保留按任意新消息时间（`updatedAt || createdAt`）降序；
 * 普通会话按用户最后一次发送消息时间（`lastUserMessageAt || createdAt`）降序。
 * @author ding.shichen
 */
export function resolveConversationSortTimestamp(
  session: {
    kind?: SessionSummary["kind"];
    lastUserMessageAt?: string;
    updatedAt?: string;
    createdAt?: string;
  }
): number {
  if (session.kind === "bot_dm" || session.kind === "user_dm" || session.kind === "group") {
    const ts = Date.parse(session.updatedAt || session.createdAt || "");
    return Number.isFinite(ts) ? ts : 0;
  }
  const ts = Date.parse(session.lastUserMessageAt || session.createdAt || "");
  return Number.isFinite(ts) ? ts : 0;
}
