import { z } from "zod";
import {
  LlmProviderIdSchema,
  TokenUsageSummarySchema,
  ToolCategorySchema
} from "./models.js";
import { TraceLevelSchema } from "./trace-policy.js";

export * from "./trace-policy.js";

/**
 * 追踪跨度类型枚举 Schema。
 * @author ding.shichen
 */
export const TraceSpanKindSchema = z.enum(["llm", "tool", "subagent", "interrupt"]);
/**
 * 追踪跨度类型。
 * @author ding.shichen
 */
export type TraceSpanKind = z.infer<typeof TraceSpanKindSchema>;

/**
 * 追踪执行主体枚举 Schema（主智能体 / 子智能体 / 自动压缩）。
 * @author ding.shichen
 */
export const TraceActorSchema = z.enum(["root", "subagent", "compaction"]);
/**
 * 追踪执行主体类型。
 * @author ding.shichen
 */
export type TraceActor = z.infer<typeof TraceActorSchema>;

/**
 * 追踪轮次运行状态枚举 Schema。
 * @author ding.shichen
 */
export const TraceRunStatusSchema = z.enum([
  "running",
  "completed",
  "interrupted",
  "error",
  "aborted"
]);
/**
 * 追踪轮次运行状态类型。
 * @author ding.shichen
 */
export type TraceRunStatus = z.infer<typeof TraceRunStatusSchema>;

/**
 * 追踪跨度节点状态枚举 Schema。
 * @author ding.shichen
 */
export const TraceSpanStatusSchema = z.enum(["running", "ok", "error", "interrupted"]);
/**
 * 追踪跨度节点状态类型。
 * @author ding.shichen
 */
export type TraceSpanStatus = z.infer<typeof TraceSpanStatusSchema>;

/**
 * 模型推理跨度的轻量摘要元数据 Schema。
 * @author ding.shichen
 */
export const TraceLlmMetaSchema = z.object({
  provider: LlmProviderIdSchema.optional(),
  modelKey: z.string().optional(),
  modelLabel: z.string().optional(),
  messageCount: z.number().int().nonnegative().default(0),
  toolDefCount: z.number().int().nonnegative().default(0),
  inputCharsEstimate: z.number().int().nonnegative().default(0),
  systemPromptChars: z.number().int().nonnegative().default(0),
  usage: TokenUsageSummarySchema.optional(),
  textPreview: z.string().optional(),
  reasoningPreview: z.string().optional(),
  toolCallNames: z.array(z.string()).default([]),
  errorMessage: z.string().optional()
});
/**
 * 模型推理跨度轻量摘要元数据类型。
 * @author ding.shichen
 */
export type TraceLlmMeta = z.infer<typeof TraceLlmMetaSchema>;

/**
 * 工具调用跨度的轻量摘要元数据 Schema。
 * @author ding.shichen
 */
export const TraceToolMetaSchema = z.object({
  toolCallId: z.string(),
  category: ToolCategorySchema.default("system"),
  argsBytes: z.number().int().nonnegative().default(0),
  resultBytes: z.number().int().nonnegative().default(0),
  argsPreview: z.string().optional(),
  resultPreview: z.string().optional(),
  isError: z.boolean().default(false),
  truncated: z.boolean().default(false)
});
/**
 * 工具调用跨度轻量摘要元数据类型。
 * @author ding.shichen
 */
export type TraceToolMeta = z.infer<typeof TraceToolMetaSchema>;

/**
 * 单条执行跨度（Span）摘要数据结构 Schema（不含大体积提示词或完整结果）。
 * @author ding.shichen
 */
export const TraceSpanSummarySchema = z.object({
  spanId: z.string(),
  runId: z.string(),
  sessionId: z.string(),
  parentSpanId: z.string().optional(),
  seq: z.number().int().positive(),
  kind: TraceSpanKindSchema,
  actor: TraceActorSchema.default("root"),
  name: z.string(),
  stepIndex: z.number().int().positive().optional(),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  durationMs: z.number().nonnegative().default(0),
  ttftMs: z.number().nonnegative().optional(),
  approvalWaitMs: z.number().nonnegative().optional(),
  status: TraceSpanStatusSchema,
  hasFullPayload: z.boolean().default(false),
  payloadBytes: z.number().int().nonnegative().default(0),
  llmMeta: TraceLlmMetaSchema.optional(),
  toolMeta: TraceToolMetaSchema.optional()
});
/**
 * 单条执行跨度（Span）摘要类型。
 * @author ding.shichen
 */
export type TraceSpanSummary = z.infer<typeof TraceSpanSummarySchema>;

/**
 * 单轮 Agent 任务执行的汇总摘要数据结构 Schema。
 * @author ding.shichen
 */
export const TraceRunSummarySchema = z.object({
  runId: z.string(),
  sessionId: z.string(),
  traceLevel: TraceLevelSchema.default("summary"),
  status: TraceRunStatusSchema,
  userPromptPreview: z.string().default(""),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  totalDurationMs: z.number().nonnegative().default(0),
  activeDurationMs: z.number().nonnegative().default(0),
  waitDurationMs: z.number().nonnegative().default(0),
  llmCallCount: z.number().int().nonnegative().default(0),
  llmDurationMs: z.number().nonnegative().default(0),
  toolCallCount: z.number().int().nonnegative().default(0),
  toolDurationMs: z.number().nonnegative().default(0),
  usage: TokenUsageSummarySchema.optional(),
  payloadBytes: z.number().int().nonnegative().default(0),
  errorMessage: z.string().optional()
});
/**
 * 单轮 Agent 任务执行汇总摘要类型。
 * @author ding.shichen
 */
export type TraceRunSummary = z.infer<typeof TraceRunSummarySchema>;

/**
 * 深度追踪捕获的提示词消息条目数据结构 Schema。
 * @author ding.shichen
 */
export const TracePromptMessageSchema = z.object({
  index: z.number().int().nonnegative(),
  role: z.string(),
  name: z.string().optional(),
  toolCallId: z.string().optional(),
  content: z.string(),
  reasoning: z.string().optional(),
  toolCalls: z
    .array(
      z.object({
        id: z.string().optional(),
        name: z.string(),
        args: z.string()
      })
    )
    .optional(),
  truncated: z.boolean().optional()
});
/**
 * 深度追踪提示词消息条目类型。
 * @author ding.shichen
 */
export type TracePromptMessage = z.infer<typeof TracePromptMessageSchema>;

/**
 * 深度追踪捕获的模型可用工具定义摘要数据结构 Schema。
 * @author ding.shichen
 */
export const TraceToolDefSummarySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  schemaPreview: z.string().optional()
});
/**
 * 深度追踪模型可用工具定义摘要类型。
 * @author ding.shichen
 */
export type TraceToolDefSummary = z.infer<typeof TraceToolDefSummarySchema>;

/**
 * 跨度节点按需懒加载的完整详细载荷 Schema（模型提示词消息栈或工具完整输入输出）。
 * @author ding.shichen
 */
export const TraceSpanPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("llm"),
    systemPrompt: z.string().optional(),
    messages: z.array(TracePromptMessageSchema).default([]),
    tools: z.array(TraceToolDefSummarySchema).default([]),
    responseText: z.string().optional(),
    responseReasoning: z.string().optional(),
    responseToolCalls: z
      .array(
        z.object({
          id: z.string().optional(),
          name: z.string(),
          args: z.string()
        })
      )
      .optional(),
    truncated: z.boolean().default(false),
    originalBytes: z.number().int().nonnegative().default(0)
  }),
  z.object({
    kind: z.literal("tool"),
    args: z.string(),
    result: z.string(),
    truncated: z.boolean().default(false),
    originalBytes: z.number().int().nonnegative().default(0)
  })
]);
/**
 * 跨度节点详细载荷类型。
 * @author ding.shichen
 */
export type TraceSpanPayload = z.infer<typeof TraceSpanPayloadSchema>;

/**
 * 本地/沙箱详细追踪载荷磁盘占用统计数据结构 Schema。
 * @author ding.shichen
 */
export const TraceStorageStatsSchema = z.object({
  runCount: z.number().int().nonnegative(),
  spanCount: z.number().int().nonnegative(),
  fullSpanCount: z.number().int().nonnegative(),
  payloadBytes: z.number().int().nonnegative(),
  maxStorageBytes: z.number().int().nonnegative(),
  traceLogPath: z.string().optional()
});
/**
 * 详细追踪载荷存储统计类型。
 * @author ding.shichen
 */
export type TraceStorageStats = z.infer<typeof TraceStorageStatsSchema>;
