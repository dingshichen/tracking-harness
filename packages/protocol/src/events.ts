import { z } from "zod";
import {
  ArtifactDeliveryRoleSchema,
  type ArtifactDeliveryRole
} from "./deliverables.js";
import {
  BackgroundTaskOutputStreamSchema,
  BackgroundTaskRecordSchema,
  BackgroundTaskStatusSchema
} from "./background-tasks.js";
import {
  DeliverableAcceptanceStatusSchema,
  SessionLibraryFileRecordSchema
} from "./library.js";
import {
  AttachmentRefSchema,
  LlmProviderIdSchema,
  MessageSenderSchema,
  PermissionModeSchema,
  TokenUsageSourceSchema,
  TokenUsageSummarySchema,
  ToolCategorySchema,
  type TokenUsageSource,
  type TokenUsageSummary,
  type ToolCategory
} from "./models.js";
import { SessionStatusSchema } from "./state-machine.js";
import {
  BotRouterStateSchema,
  BotTicketAttentionSchema,
  BotTicketCardSchema
} from "./superagent.js";
import { TraceRunSummarySchema, TraceSpanSummarySchema } from "./trace.js";

export {
  ArtifactDeliveryRoleSchema,
  TokenUsageSourceSchema,
  TokenUsageSummarySchema,
  ToolCategorySchema,
  type ArtifactDeliveryRole,
  type TokenUsageSource,
  type TokenUsageSummary,
  type ToolCategory
};

/**
 * 待办任务项数据结构 Schema。
 * @author ding.shichen
 */
export const TodoItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
  activeForm: z.string().optional()
});
/**
 * 待办任务项类型。
 * @author ding.shichen
 */
export type TodoItem = z.infer<typeof TodoItemSchema>;

/**
 * 澄清问题选项数据结构 Schema。
 * @author ding.shichen
 */
export const ClarifyingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().optional()
});
/**
 * 澄清问题选项类型。
 * @author ding.shichen
 */
export type ClarifyingOption = z.infer<typeof ClarifyingOptionSchema>;

/**
 * 澄清问题数据结构 Schema。
 * @author ding.shichen
 */
export const ClarifyingQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  multiSelect: z.boolean().default(false),
  allowFreeText: z.boolean().default(true),
  options: z.array(ClarifyingOptionSchema).min(1)
});
/**
 * 澄清问题类型。
 * @author ding.shichen
 */
export type ClarifyingQuestion = z.infer<typeof ClarifyingQuestionSchema>;

/**
 * 将澄清问题选项中的推荐项（`recommended === true`）稳定置顶，其余选项保持原始相对顺序。
 * @author ding.shichen
 */
export function sortClarifyingOptions<T extends ClarifyingOption>(
  options: readonly T[]
): T[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  const recommended: T[] = [];
  const others: T[] = [];
  for (const opt of options) {
    if (typeof opt === "object" && opt !== null && opt.recommended === true) {
      recommended.push(opt);
    } else {
      others.push(opt);
    }
  }
  return [...recommended, ...others];
}

/**
 * 规范化澄清问题列表，确保每道题的推荐选项永远排在最上面。
 * @author ding.shichen
 */
export function normalizeClarifyingQuestions<T extends ClarifyingQuestion>(
  questions: readonly T[]
): T[] {
  if (!Array.isArray(questions) || questions.length === 0) return [];
  return questions.map((question) => {
    if (
      typeof question !== "object" ||
      question === null ||
      !Array.isArray(question.options)
    ) {
      return question;
    }
    return {
      ...question,
      options: sortClarifyingOptions(question.options)
    };
  });
}

/**
 * 文件变更差异记录数据结构 Schema。
 * @author ding.shichen
 */
export const FileDiffRecordSchema = z.object({
  diffId: z.string(),
  filePath: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string(),
  beforeContent: z.string().optional(),
  afterContent: z.string().optional(),
  existedBefore: z.boolean().optional(),
  timestamp: z.string()
});
/**
 * 文件变更差异记录类型。
 * @author ding.shichen
 */
export type FileDiffRecord = z.infer<typeof FileDiffRecordSchema>;

/**
 * 会话回合与 LangGraph Checkpointer 关联的检查点元数据 Schema。
 * @author ding.shichen
 */
export const TurnCheckpointSchema = z.object({
  checkpointId: z.string(),
  parentCheckpointId: z.string().optional(),
  userMessageId: z.string().optional(),
  assistantMessageId: z.string().optional(),
  seq: z.number().int().positive(),
  messageCount: z.number().int().nonnegative().optional(),
  timestamp: z.string()
});
/**
 * 会话回合检查点元数据类型。
 * @author ding.shichen
 */
export type TurnCheckpoint = z.infer<typeof TurnCheckpointSchema>;

/**
 * 生成产物记录数据结构 Schema。
 * @author ding.shichen
 */
export const ArtifactRecordSchema = z.object({
  artifactId: z.string(),
  title: z.string(),
  kind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]),
  language: z.string().optional(),
  content: z.string(),
  version: z.number().int().positive().default(1),
  filePath: z.string().optional(),
  deliveryRole: ArtifactDeliveryRoleSchema.optional(),
  deliverableId: z.string().min(1).optional(),
  botId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  runIndex: z.number().int().positive().optional(),
  acceptanceStatus: DeliverableAcceptanceStatusSchema.optional(),
  createdAt: z.string()
});
/**
 * 生成产物记录类型。
 * @author ding.shichen
 */
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

/**
 * 上下文分类 Token 占用统计数据结构 Schema。
 * @author ding.shichen
 */
export const ContextCategoryUsageSchema = z.object({
  key: z.enum([
    "messages",
    "mcp_tools",
    "system_tools",
    "system_prompt",
    "skills",
    "memory_files",
    "autocompact_buffer",
    "free_space"
  ]),
  label: z.string(),
  tokens: z.number().int().nonnegative(),
  percent: z.number().nonnegative(),
  color: z.string(),
  detail: z.string().optional()
});
/**
 * 上下文分类 Token 占用统计类型。
 * @author ding.shichen
 */
export type ContextCategoryUsage = z.infer<typeof ContextCategoryUsageSchema>;

/**
 * 上下文资产条目（如 MCP 工具、记忆文件、技能）数据结构 Schema。
 * @author ding.shichen
 */
export const ContextAssetItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string().optional(),
  tokens: z.number().int().nonnegative()
});
/**
 * 上下文资产条目类型。
 * @author ding.shichen
 */
export type ContextAssetItem = z.infer<typeof ContextAssetItemSchema>;

/**
 * 会话上下文窗口占用快照数据结构 Schema。
 * @author ding.shichen
 */
export const ContextSnapshotSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().positive(),
  usedPercent: z.number().nonnegative(),
  reservedTokens: z.number().int().nonnegative().optional(),
  reservedPercent: z.number().nonnegative().optional(),
  allocatedTokens: z.number().int().nonnegative().optional(),
  allocatedPercent: z.number().nonnegative().optional(),
  freeTokens: z.number().int().nonnegative().optional(),
  freePercent: z.number().nonnegative().optional(),
  autocompactThresholdRatio: z.number().min(0.4).max(0.95).optional(),
  thresholdTokens: z.number().int().nonnegative().optional(),
  categories: z.array(ContextCategoryUsageSchema),
  mcpToolsList: z.array(ContextAssetItemSchema).default([]),
  memoryFilesList: z.array(ContextAssetItemSchema).default([]),
  skillsList: z.array(ContextAssetItemSchema).default([]),
  groupReferencesList: z.array(ContextAssetItemSchema).optional()
});
/**
 * 会话上下文窗口占用快照类型。
 * @author ding.shichen
 */
export type ContextSnapshot = z.infer<typeof ContextSnapshotSchema>;

/**
 * 按来源口径聚合的 Token 用量小计数据结构 Schema。
 * @author ding.shichen
 */
export const SessionUsageSourceTotalsSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  turns: z.number().int().nonnegative().default(0)
});
/**
 * 按来源口径聚合的 Token 用量小计类型。
 * @author ding.shichen
 */
export type SessionUsageSourceTotals = z.infer<typeof SessionUsageSourceTotalsSchema>;

/**
 * 按模型维度聚合的会话/本机 Token 消耗条目数据结构 Schema。
 * @author ding.shichen
 */
export const SessionUsageModelItemSchema = z.object({
  modelId: z.string().optional(),
  modelKey: z.string(),
  modelLabel: z.string(),
  source: TokenUsageSourceSchema,
  providerType: LlmProviderIdSchema.optional(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  turns: z.number().int().nonnegative().default(0)
});
/**
 * 按模型维度聚合的会话/本机 Token 消耗条目类型。
 * @author ding.shichen
 */
export type SessionUsageModelItem = z.infer<typeof SessionUsageModelItemSchema>;

/**
 * 会话级 Token 累计消耗与分来源/分模型汇总数据结构 Schema。
 * @author ding.shichen
 */
export const SessionUsageSummarySchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  turns: z.number().int().nonnegative().default(0),
  bySource: z.object({
    org_gateway: SessionUsageSourceTotalsSchema,
    local_direct: SessionUsageSourceTotalsSchema,
    mock: SessionUsageSourceTotalsSchema,
    unknown: SessionUsageSourceTotalsSchema
  }),
  byModel: z.array(SessionUsageModelItemSchema).default([])
});
/**
 * 会话级 Token 累计消耗汇总类型。
 * @author ding.shichen
 */
export type SessionUsageSummary = z.infer<typeof SessionUsageSummarySchema>;

/**
 * 本机守护进程跨会话本地直连/网关/Mock 用量汇总数据结构 Schema。
 * @author ding.shichen
 */
export const LocalUsageSummarySchema = z.object({
  range: z.enum(["today", "7d", "30d"]),
  from: z.string(),
  to: z.string(),
  totals: SessionUsageSourceTotalsSchema,
  bySource: z.object({
    org_gateway: SessionUsageSourceTotalsSchema,
    local_direct: SessionUsageSourceTotalsSchema,
    mock: SessionUsageSourceTotalsSchema,
    unknown: SessionUsageSourceTotalsSchema
  }),
  byModel: z.array(SessionUsageModelItemSchema).default([])
});
/**
 * 本机守护进程跨会话用量汇总类型。
 * @author ding.shichen
 */
export type LocalUsageSummary = z.infer<typeof LocalUsageSummarySchema>;

/**
 * 本机守护进程单日分来源 Token 消耗热力图条目数据结构 Schema。
 * @author ding.shichen
 */
export const LocalUsageHeatmapDaySchema = z.object({
  date: z.string(),
  bySource: z.object({
    org_gateway: SessionUsageSourceTotalsSchema,
    local_direct: SessionUsageSourceTotalsSchema,
    mock: SessionUsageSourceTotalsSchema,
    unknown: SessionUsageSourceTotalsSchema
  })
});
/**
 * 本机守护进程单日分来源 Token 消耗热力图条目类型。
 * @author ding.shichen
 */
export type LocalUsageHeatmapDay = z.infer<typeof LocalUsageHeatmapDaySchema>;

/**
 * 本机守护进程跨会话 Token 消耗热力图汇总数据结构 Schema。
 * @author ding.shichen
 */
export const LocalUsageHeatmapSchema = z.object({
  timezone: z.string(),
  earliestDate: z.string().nullable(),
  days: z.array(LocalUsageHeatmapDaySchema)
});
/**
 * 本机守护进程跨会话 Token 消耗热力图汇总类型。
 * @author ding.shichen
 */
export type LocalUsageHeatmap = z.infer<typeof LocalUsageHeatmapSchema>;

/**
 * 消息回复引用摘要数据结构 Schema（用于主时间线引用回复显示原发送人与摘要）。
 * @author ding.shichen
 */
export const MessageReplyPreviewSchema = z.object({
  messageId: z.string(),
  senderName: z.string(),
  snippet: z.string()
});
/**
 * 消息回复引用摘要类型。
 * @author ding.shichen
 */
export type MessageReplyPreview = z.infer<typeof MessageReplyPreviewSchema>;

/**
 * Harness 运行时可产生的各类事件联合 Schema（按 `type` 判别）。
 * @author ding.shichen
 */
export const HarnessEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.status"),
    status: SessionStatusSchema,
    previousStatus: SessionStatusSchema.optional(),
    reason: z.string().optional()
  }),
  z.object({
    type: z.literal("session.permission_mode_changed"),
    permissionMode: PermissionModeSchema,
    previousPermissionMode: PermissionModeSchema.optional(),
    reason: z.string().optional()
  }),
  z.object({
    type: z.literal("message.user"),
    messageId: z.string(),
    content: z.string(),
    attachments: z.array(AttachmentRefSchema).default([]),
    skillId: z.string().trim().min(1).optional(),
    sender: MessageSenderSchema.optional(),
    threadRootId: z.string().optional(),
    replyToMessageId: z.string().optional(),
    replyMode: z.enum(["thread", "quote"]).optional(),
    replyPreview: MessageReplyPreviewSchema.optional()
  }),
  z.object({
    type: z.literal("token.delta"),
    messageId: z.string(),
    delta: z.string(),
    segmentIndex: z.number().int().nonnegative().optional(),
    sender: MessageSenderSchema.optional()
  }),
  z.object({
    type: z.literal("reasoning.delta"),
    messageId: z.string(),
    delta: z.string(),
    segmentIndex: z.number().int().nonnegative().optional()
  }),
  z.object({
    type: z.literal("message.reset"),
    messageId: z.string(),
    content: z.string().default(""),
    reasoning: z.string().optional(),
    segmentIndex: z.number().int().nonnegative().optional(),
    segmentKind: z.enum(["none", "activity", "text"]).optional(),
    reason: z.enum(["model_fallback"]).optional()
  }),
  z.object({
    type: z.literal("message.completed"),
    messageId: z.string(),
    content: z.string(),
    reasoning: z.string().optional(),
    attachments: z.array(AttachmentRefSchema).optional(),
    usage: TokenUsageSummarySchema.optional(),
    sender: MessageSenderSchema.optional(),
    threadRootId: z.string().optional(),
    replyToMessageId: z.string().optional(),
    ticketId: z.string().optional()
  }),
  z.object({
    type: z.literal("usage.recorded"),
    messageId: z.string().optional(),
    usage: TokenUsageSummarySchema
  }),
  z.object({
    type: z.literal("tool.started"),
    toolCallId: z.string(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()),
    category: ToolCategorySchema.default("system"),
    messageId: z.string().optional(),
    parentToolCallId: z.string().optional(),
    segmentIndex: z.number().int().nonnegative().optional()
  }),
  z.object({
    type: z.literal("tool.updated"),
    toolCallId: z.string(),
    toolName: z.string().optional(),
    args: z.record(z.string(), z.unknown()),
    messageId: z.string().optional(),
    parentToolCallId: z.string().optional(),
    segmentIndex: z.number().int().nonnegative().optional()
  }),
  z.object({
    type: z.literal("tool.output"),
    toolCallId: z.string(),
    stream: z.enum(["stdout", "stderr", "info"]).default("stdout"),
    chunk: z.string()
  }),
  z.object({
    type: z.literal("tool.completed"),
    toolCallId: z.string(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()).optional(),
    result: z.string(),
    durationMs: z.number().nonnegative(),
    isError: z.boolean().default(false),
    messageId: z.string().optional(),
    parentToolCallId: z.string().optional()
  }),
  z.object({
    type: z.literal("todo.updated"),
    items: z.array(TodoItemSchema)
  }),
  z.object({
    type: z.literal("clarification.requested"),
    interruptId: z.string(),
    title: z.string(),
    description: z.string().optional(),
    questions: z.array(ClarifyingQuestionSchema)
  }),
  z.object({
    type: z.literal("approval.requested"),
    interruptId: z.string(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()),
    description: z.string(),
    allowedDecisions: z.array(z.enum(["approve", "edit", "reject"])).default(["approve", "reject"]),
    kind: z.enum(["tool", "plan"]).optional(),
    riskReason: z.string().optional(),
    riskSource: z
      .enum(["static_rule", "llm_classifier", "classifier_fallback", "mode_policy", "user_rule"])
      .optional(),
    planTitle: z.string().optional(),
    planFilePath: z.string().optional(),
    planContent: z.string().optional(),
    canAllowForSession: z.boolean().optional(),
    suggestSwitchMode: PermissionModeSchema.optional(),
    availableTargetModes: z.array(PermissionModeSchema).optional()
  }),
  z.object({
    type: z.literal("takeover.requested"),
    interruptId: z.string(),
    reason: z.enum(["captcha", "login", "mfa", "manual"]),
    target: z.enum(["browser", "desktop"]).optional(),
    url: z.string(),
    vncUrl: z.string().optional(),
    message: z.string(),
    screenshotBase64: z.string().optional()
  }),
  z.object({
    type: z.literal("takeover.resolved"),
    interruptId: z.string(),
    resolution: z.enum(["resumed", "aborted"]),
    note: z.string().optional()
  }),
  z.object({
    type: z.literal("diff.recorded"),
    diff: FileDiffRecordSchema
  }),
  z.object({
    type: z.literal("artifact.emitted"),
    artifact: ArtifactRecordSchema,
    ticketId: z.string().optional()
  }),
  z.object({
    type: z.literal("context.snapshot"),
    snapshot: ContextSnapshotSchema
  }),
  z.object({
    type: z.literal("context.compacted"),
    trigger: z.enum(["auto", "manual"]),
    focus: z.string().optional(),
    beforeTokens: z.number().int().nonnegative(),
    afterTokens: z.number().int().nonnegative(),
    summarizedCount: z.number().int().nonnegative(),
    preservedCount: z.number().int().nonnegative().default(0),
    summaryPreview: z.string().optional(),
    beforeCheckpointId: z.string().optional(),
    preCompactionItems: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          preview: z.string(),
          tokens: z.number().int().nonnegative()
        })
      )
      .optional()
  }),
  z.object({
    type: z.literal("steer.accepted"),
    steerId: z.string(),
    content: z.string()
  }),
  z.object({
    type: z.literal("sidechat.delta"),
    sideChatId: z.string(),
    delta: z.string(),
    done: z.boolean().default(false)
  }),
  z.object({
    type: z.literal("subagent.delta"),
    parentToolCallId: z.string(),
    channel: z.enum(["reasoning", "text"]),
    delta: z.string(),
    messageId: z.string().optional(),
    stepKey: z.string().optional()
  }),
  z.object({
    type: z.literal("routine.triggered"),
    routineId: z.string(),
    routineName: z.string(),
    trigger: z.enum(["cron", "webhook", "manual"])
  }),
  z.object({
    type: z.literal("checkpoint.recorded"),
    checkpointId: z.string(),
    parentCheckpointId: z.string().optional(),
    userMessageId: z.string().optional(),
    assistantMessageId: z.string().optional(),
    messageCount: z.number().int().nonnegative().optional()
  }),
  z.object({
    type: z.literal("session.rewound"),
    toSeq: z.number().int().nonnegative(),
    checkpointId: z.string().optional(),
    restoredFiles: z.array(z.string()).default([])
  }),
  z.object({
    type: z.literal("control.transferred"),
    controllerClientId: z.string().min(1),
    controllerDeviceLabel: z.string().optional(),
    previousControllerClientId: z.string().optional(),
    previousControllerDeviceLabel: z.string().optional(),
    controlEpoch: z.number().int().positive(),
    allowRemoteControl: z.boolean().optional(),
    reason: z.enum(["session_started", "remote_takeover", "manual_reclaim"]).default("remote_takeover")
  }),
  z.object({
    type: z.literal("mcp.warning"),
    failures: z
      .array(
        z.object({
          serverId: z.string(),
          serverName: z.string(),
          transport: z.enum(["stdio", "sse", "streamable_http"]).optional(),
          error: z.string()
        })
      )
      .min(1)
  }),
  z.object({
    type: z.literal("trace.run.updated"),
    run: TraceRunSummarySchema
  }),
  z.object({
    type: z.literal("trace.span.updated"),
    span: TraceSpanSummarySchema
  }),
  z.object({
    type: z.literal("bot.ticket.updated"),
    ticket: BotTicketCardSchema
  }),
  z.object({
    type: z.literal("bot.attention.requested"),
    attention: BotTicketAttentionSchema
  }),
  z.object({
    type: z.literal("bot.attention.resolved"),
    attentionId: z.string().min(1),
    ticketId: z.string().min(1),
    resolution: z.enum(["answered", "cleared", "ended"])
  }),
  z.object({
    type: z.literal("bot.router.state"),
    botId: z.string().min(1),
    botName: z.string().min(1),
    state: BotRouterStateSchema
  }),
  z.object({
    type: z.literal("bot.notice"),
    noticeId: z.string().min(1),
    recipientUserId: z.string().min(1).optional(),
    botId: z.string().optional(),
    botName: z.string().optional(),
    content: z.string().min(1),
    reason: z.enum(["delivery_failed", "run_failed", "abort_failed", "system"])
  }),
  z.object({
    type: z.literal("bot.file.produced"),
    file: SessionLibraryFileRecordSchema,
    ticketId: z.string().optional()
  }),
  z.object({
    type: z.literal("file.produced"),
    file: SessionLibraryFileRecordSchema,
    messageId: z.string().optional()
  }),
  z.object({
    type: z.literal("background_task.started"),
    task: BackgroundTaskRecordSchema
  }),
  z.object({
    type: z.literal("background_task.updated"),
    taskId: z.string().min(1),
    status: BackgroundTaskStatusSchema.optional(),
    latestLine: z.string().optional(),
    stepCount: z.number().int().nonnegative().optional(),
    totalOutputChars: z.number().int().nonnegative().optional(),
    truncatedInStream: z.boolean().optional()
  }),
  z.object({
    type: z.literal("background_task.output"),
    taskId: z.string().min(1),
    stream: BackgroundTaskOutputStreamSchema.default("stdout"),
    chunk: z.string(),
    totalOutputChars: z.number().int().nonnegative().optional()
  }),
  z.object({
    type: z.literal("background_task.completed"),
    task: BackgroundTaskRecordSchema,
    stoppedByUser: z.boolean().optional()
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
    recoverable: z.boolean().default(true)
  })
]);
/**
 * Harness 运行时事件联合类型。
 * @author ding.shichen
 */
export type HarnessEvent = z.infer<typeof HarnessEventSchema>;

/**
 * 带序号与会话上下文的事件信封数据结构 Schema。
 * @author ding.shichen
 */
export const HarnessEventEnvelopeSchema = z.object({
  seq: z.number().int().positive(),
  sessionId: z.string(),
  runId: z.string(),
  timestamp: z.string(),
  replay: z.boolean().optional(),
  event: HarnessEventSchema
});
/**
 * 事件信封类型。
 * @author ding.shichen
 */
export type HarnessEventEnvelope = z.infer<typeof HarnessEventEnvelopeSchema>;
