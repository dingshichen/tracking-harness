import { z } from "zod";
import { AttachmentRefSchema } from "./models.js";
import { SessionStatusSchema } from "./state-machine.js";

export const TodoItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
  activeForm: z.string().optional()
});
export type TodoItem = z.infer<typeof TodoItemSchema>;

export const ClarifyingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().optional()
});
export type ClarifyingOption = z.infer<typeof ClarifyingOptionSchema>;

export const ClarifyingQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  multiSelect: z.boolean().default(false),
  allowFreeText: z.boolean().default(true),
  options: z.array(ClarifyingOptionSchema).min(1)
});
export type ClarifyingQuestion = z.infer<typeof ClarifyingQuestionSchema>;

export const FileDiffRecordSchema = z.object({
  diffId: z.string(),
  filePath: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string(),
  beforeContent: z.string().optional(),
  afterContent: z.string().optional(),
  timestamp: z.string()
});
export type FileDiffRecord = z.infer<typeof FileDiffRecordSchema>;

export const ArtifactRecordSchema = z.object({
  artifactId: z.string(),
  title: z.string(),
  kind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]),
  language: z.string().optional(),
  content: z.string(),
  version: z.number().int().positive().default(1),
  filePath: z.string().optional(),
  createdAt: z.string()
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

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
export type ContextCategoryUsage = z.infer<typeof ContextCategoryUsageSchema>;

export const ContextAssetItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string().optional(),
  tokens: z.number().int().nonnegative()
});
export type ContextAssetItem = z.infer<typeof ContextAssetItemSchema>;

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
  categories: z.array(ContextCategoryUsageSchema),
  mcpToolsList: z.array(ContextAssetItemSchema).default([]),
  memoryFilesList: z.array(ContextAssetItemSchema).default([]),
  skillsList: z.array(ContextAssetItemSchema).default([])
});
export type ContextSnapshot = z.infer<typeof ContextSnapshotSchema>;

export const ToolCategorySchema = z.enum([
  "filesystem",
  "shell",
  "browser",
  "mcp",
  "planning",
  "subagent",
  "system"
]);
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

export const HarnessEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.status"),
    status: SessionStatusSchema,
    previousStatus: SessionStatusSchema.optional(),
    reason: z.string().optional()
  }),
  z.object({
    type: z.literal("message.user"),
    messageId: z.string(),
    content: z.string(),
    attachments: z.array(AttachmentRefSchema).default([])
  }),
  z.object({
    type: z.literal("token.delta"),
    messageId: z.string(),
    delta: z.string()
  }),
  z.object({
    type: z.literal("reasoning.delta"),
    messageId: z.string(),
    delta: z.string()
  }),
  z.object({
    type: z.literal("message.completed"),
    messageId: z.string(),
    content: z.string(),
    reasoning: z.string().optional()
  }),
  z.object({
    type: z.literal("tool.started"),
    toolCallId: z.string(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()),
    category: ToolCategorySchema.default("system")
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
    result: z.string(),
    durationMs: z.number().nonnegative(),
    isError: z.boolean().default(false)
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
    allowedDecisions: z.array(z.enum(["approve", "edit", "reject"])).default(["approve", "reject"])
  }),
  z.object({
    type: z.literal("takeover.requested"),
    interruptId: z.string(),
    reason: z.enum(["captcha", "login", "mfa", "manual"]),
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
    artifact: ArtifactRecordSchema
  }),
  z.object({
    type: z.literal("context.snapshot"),
    snapshot: ContextSnapshotSchema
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
    type: z.literal("routine.triggered"),
    routineId: z.string(),
    routineName: z.string(),
    trigger: z.enum(["cron", "webhook", "manual"])
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
    recoverable: z.boolean().default(true)
  })
]);
export type HarnessEvent = z.infer<typeof HarnessEventSchema>;

export const HarnessEventEnvelopeSchema = z.object({
  seq: z.number().int().positive(),
  sessionId: z.string(),
  runId: z.string(),
  timestamp: z.string(),
  replay: z.boolean().optional(),
  event: HarnessEventSchema
});
export type HarnessEventEnvelope = z.infer<typeof HarnessEventEnvelopeSchema>;
