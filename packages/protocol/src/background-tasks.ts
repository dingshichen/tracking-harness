import { z } from "zod";

/**
 * 交互式会话后台任务类型枚举 Schema：Shell 命令或后台子代理。
 * @author ding.shichen
 */
export const BackgroundTaskKindSchema = z.enum(["shell", "subagent"]);
export type BackgroundTaskKind = z.infer<typeof BackgroundTaskKindSchema>;

/**
 * 后台任务生命周期状态枚举 Schema。
 * @author ding.shichen
 */
export const BackgroundTaskStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "stopped"
]);
export type BackgroundTaskStatus = z.infer<typeof BackgroundTaskStatusSchema>;

/**
 * 后台任务输出流分类 Schema。
 * @author ding.shichen
 */
export const BackgroundTaskOutputStreamSchema = z.enum(["stdout", "stderr", "info"]);
export type BackgroundTaskOutputStream = z.infer<typeof BackgroundTaskOutputStreamSchema>;

/**
 * 单条后台任务的元数据与状态摘要数据结构 Schema。
 * @author ding.shichen
 */
export const BackgroundTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  kind: BackgroundTaskKindSchema,
  label: z.string(),
  command: z.string().optional(),
  subagentType: z.string().optional(),
  prompt: z.string().optional(),
  toolCallId: z.string().optional(),
  autoBackgrounded: z.boolean().optional(),
  status: BackgroundTaskStatusSchema,
  startedAt: z.string(),
  endedAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  exitCode: z.number().int().nullable().optional(),
  latestLine: z.string().optional(),
  stepCount: z.number().int().nonnegative().optional(),
  outputPreview: z.string().optional(),
  totalOutputChars: z.number().int().nonnegative().optional(),
  truncatedInStream: z.boolean().optional(),
  logAvailable: z.boolean().optional(),
  error: z.string().optional()
});
export type BackgroundTaskRecord = z.infer<typeof BackgroundTaskRecordSchema>;

/**
 * 后台任务日志页返回的状态枚举 Schema：
 * 除任务常规生命周期状态外，在进程重启且无法从持久化事件恢复任务终态时返回 `"unknown"`。
 * @author ding.shichen
 */
export const BackgroundTaskOutputStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "stopped",
  "unknown"
]);
export type BackgroundTaskOutputStatus = z.infer<typeof BackgroundTaskOutputStatusSchema>;

/**
 * 按需分页或尾部读取后台任务日志的返回数据结构 Schema。
 * @author ding.shichen
 */
export const BackgroundTaskOutputPageSchema = z.object({
  taskId: z.string().min(1),
  content: z.string(),
  totalChars: z.number().int().nonnegative(),
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  availableStartOffset: z.number().int().nonnegative().optional(),
  hasMore: z.boolean(),
  status: BackgroundTaskOutputStatusSchema
});
export type BackgroundTaskOutputPage = z.infer<typeof BackgroundTaskOutputPageSchema>;
