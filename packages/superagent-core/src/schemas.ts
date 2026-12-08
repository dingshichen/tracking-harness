import { z } from "zod";

/**
 * Router 工具、Worker 工具与 沙箱↔中控 内部通信协议的统一 Zod Schema。
 * @author ding.shichen
 */

export const SaReadSchema = z.object({
  resource: z.string().min(1).max(300),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(8000).optional()
});

export const SaRouteItemSchema = z
  .object({
    kind: z.enum(["accept", "answer", "attach", "ignore", "stop"]),
    trigger_id: z.string().min(1),
    ticket_id: z.string().min(1).nullish(),
    title: z.string().min(1).max(200).nullish(),
    short_name: z.string().min(1).max(40).nullish(),
    acknowledgement: z.string().min(1).max(500).nullish(),
    text: z.string().min(1).max(2000).nullish(),
    note: z.string().min(1).max(300).nullish(),
    reason: z.string().min(1).max(500).nullish()
  })
  .strict();

export const SaRouteSchema = z.object({
  decisions: z.array(SaRouteItemSchema).min(1).max(20)
});

export const SaReplySchema = z.object({
  trigger_id: z.string().min(1).optional(),
  ticket_id: z.string().min(1).optional(),
  purpose: z.enum(["answer", "result", "attention"]),
  question: z.string().min(1).max(1000).optional(),
  text: z.string().min(1).max(2000)
});

export const SaTicketNoteSchema = z.object({
  ticket_id: z.string().min(1),
  text: z.string().min(1).max(600)
});

export const SaTicketIdSchema = z.object({
  ticket_id: z.string().min(1)
});

export const SaThreadUnsubscribeSchema = z.object({
  thread: z.string().min(1)
});

export const SaRoutineScheduleSchema = z.object({
  trigger_id: z.string().min(1),
  name: z.string().min(1).max(80),
  prompt: z.string().min(1).max(4000),
  schedule_cron: z.string().min(1).max(120).optional(),
  schedule_timezone: z.string().min(1).max(64).optional(),
  delay_minutes: z.number().positive().max(43_200).optional(),
  run_at: z.string().min(1).max(80).optional()
});

export const SaRoutineCancelSchema = z.object({
  routine_id: z.string().min(1)
});

export const SaMemoryUpdateSchema = z.object({
  content: z.string().max(4000)
});

// --- Worker 工具 ---

export const SaAckSchema = z.object({
  trigger_id: z.string().min(1),
  text: z.string().min(1).max(500)
});

export const SaReportSchema = z.object({
  state: z.enum(["progress", "ready", "blocked", "failed", "dropped"]),
  summary: z.string().min(1).max(8000),
  human_action: z.string().max(1000).nullable().optional(),
  question_for_trigger_id: z.string().min(1).optional(),
  reply_to_trigger_id: z.string().min(1).optional(),
  deliverables: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        deliverable_id: z.string().min(1).max(120).optional(),
        title: z.string().min(1).max(200).optional()
      })
    )
    .max(20)
    .optional()
});

export const SaHandbackSchema = z.object({
  trigger_id: z.string().min(1),
  reason: z.string().min(1).max(300)
});

export const SaThreadUnrelatedSchema = z.object({
  thread: z.string().min(1),
  reason: z.string().min(1).max(300)
});

export const SaThreadFollowSchema = z.object({
  thread: z.string().min(1),
  reason: z.string().min(1).max(300)
});

export const BgStartSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("shell"),
    command: z.string().min(1).max(8000),
    timeout_minutes: z.number().positive().max(30).optional()
  }),
  z.object({
    kind: z.literal("subagent"),
    description: z.string().min(1).max(200),
    prompt: z.string().min(1).max(16000)
  })
]);

export const BgStopSchema = z.object({
  job_id: z.string().min(1)
});

// --- 沙箱 ↔ 中控 内部 HTTP 负载 ---

export const SuperagentCallbackConfigSchema = z.object({
  baseUrl: z.string().min(1),
  token: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().min(1),
  botInstructions: z.string().default(""),
  botMemory: z.string().default("")
});

export const SandboxDeliveryModeSchema = z.enum(["steer", "queue", "inject"]);

/**
 * 向 Router 声明当前 Bot 在创建者私聊中已共享的云端连接只读摘要（严禁含令牌、密钥或内部端点）。
 * @author ding.shichen
 */
export const SandboxRouterConnectionHintSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  accountLabel: z.string().min(1).optional()
});

export const SandboxRouterDeliverRequestSchema = z.object({
  botId: z.string().min(1),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  mode: SandboxDeliveryModeSchema,
  text: z.string().min(1),
  ownerConnections: z.array(SandboxRouterConnectionHintSchema).optional(),
  modelId: z.string().min(1).optional(),
  reasoningEffort: z.enum(["off", "low", "medium", "high", "xhigh", "max"]).optional(),
  callback: SuperagentCallbackConfigSchema
});

export const SandboxRouterStopRequestSchema = z.object({
  botId: z.string().min(1),
  sessionId: z.string().min(1).default("sa-router"),
  evalIds: z.array(z.string().min(1)).optional(),
  chatSessionId: z.string().min(1).optional(),
  reason: z.string().optional()
});

export const SandboxStagedAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  localPath: z.string().min(1),
  mimeType: z.string().optional(),
  contentBase64: z.string()
});

/**
 * 注入 Bot Worker 的云端受控一键连接描述符（不含任何令牌、命令或自定义请求头）。
 * @author ding.shichen
 */
export const SandboxCloudConnectionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  transport: z.literal("streamable_http"),
  url: z.string().url(),
  templateId: z.string().min(1),
  enabled: z.boolean().default(true),
  oauth: z.object({
    enabled: z.literal(true),
    scopes: z.array(z.string()).default([])
  })
});

export const SandboxWorkerLaunchRequestSchema = z.object({
  botId: z.string().min(1),
  ticketId: z.string().min(1),
  assignmentId: z.string().min(1),
  sessionId: z.string().min(1),
  shortName: z.string().min(1),
  title: z.string().min(1),
  messageId: z.string().min(1),
  text: z.string().min(1),
  attachments: z.array(SandboxStagedAttachmentSchema).optional(),
  connections: z.array(SandboxCloudConnectionSchema).optional(),
  removeInboxIds: z.array(z.string()).optional(),
  modelId: z.string().min(1).optional(),
  reasoningEffort: z.enum(["off", "low", "medium", "high", "xhigh", "max"]).optional(),
  callback: SuperagentCallbackConfigSchema
});

export const SandboxWorkerDeliverRequestSchema = z.object({
  botId: z.string().min(1),
  ticketId: z.string().min(1),
  assignmentId: z.string().min(1),
  sessionId: z.string().min(1),
  messages: z
    .array(
      z.object({
        messageId: z.string().min(1),
        inputId: z.string().min(1),
        text: z.string().min(1),
        mode: SandboxDeliveryModeSchema.default("steer")
      })
    )
    .min(1),
  attachments: z.array(SandboxStagedAttachmentSchema).optional(),
  connections: z.array(SandboxCloudConnectionSchema).optional(),
  modelId: z.string().min(1).optional(),
  reasoningEffort: z.enum(["off", "low", "medium", "high", "xhigh", "max"]).optional(),
  callback: SuperagentCallbackConfigSchema
});

export const SandboxWorkerStopRequestSchema = z.object({
  botId: z.string().min(1),
  ticketId: z.string().min(1),
  assignmentId: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  reason: z.string().optional(),
  keepInbox: z.boolean().optional()
});

export const SuperagentToolCallRequestSchema = z.object({
  role: z.enum(["router", "worker"]),
  ticketId: z.string().min(1).optional(),
  assignmentId: z.string().min(1).optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({})
});

export const SuperagentFactEventSchema = z.discriminatedUnion("fact", [
  z.object({
    fact: z.literal("assignment.started"),
    ticketId: z.string().min(1),
    assignmentId: z.string().min(1)
  }),
  z.object({
    fact: z.literal("inputs.delivered"),
    ticketId: z.string().min(1),
    assignmentId: z.string().min(1),
    inputIds: z.array(z.string().min(1))
  }),
  z.object({
    fact: z.literal("inputs.read"),
    ticketId: z.string().min(1),
    inputIds: z.array(z.string().min(1))
  }),
  z.object({
    fact: z.literal("turn.ended"),
    ticketId: z.string().min(1),
    assignmentId: z.string().min(1),
    lastAssistantText: z.string().optional(),
    hadReport: z.boolean().default(false)
  }),
  z.object({
    fact: z.literal("turn.failed"),
    ticketId: z.string().min(1),
    assignmentId: z.string().min(1),
    error: z.string(),
    transient: z.boolean().default(false)
  }),
  z.object({
    fact: z.literal("router.state"),
    state: z.enum(["idle", "thinking"])
  }),
  z.object({
    fact: z.literal("worker.file.produced"),
    ticketId: z.string().min(1),
    file: z.object({
      fileId: z.string().min(1),
      path: z.string().min(1),
      name: z.string().min(1),
      category: z.string().min(1),
      mimeType: z.string().min(1),
      sizeBytes: z.number().int().nonnegative(),
      deliveryRole: z.enum(["final", "intermediate"]).optional(),
      deliverableId: z.string().min(1).optional(),
      createdAt: z.string().min(1)
    })
  }),
  z.object({
    fact: z.literal("worker.artifact.emitted"),
    ticketId: z.string().min(1),
    artifact: z.object({
      artifactId: z.string().min(1),
      title: z.string().min(1),
      kind: z.enum(["markdown", "html", "react", "svg", "chart", "code", "json"]),
      language: z.string().optional(),
      content: z.string(),
      version: z.number().int().positive(),
      filePath: z.string().optional(),
      deliveryRole: z.enum(["final", "intermediate"]).optional(),
      deliverableId: z.string().min(1).optional(),
      createdAt: z.string().min(1)
    })
  })
]);

export const SuperagentTokenRefreshRequestSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("router")
  }),
  z.object({
    role: z.literal("worker"),
    ticketId: z.string().min(1),
    assignmentId: z.string().min(1)
  })
]);

export const SuperagentTokenRefreshResponseSchema = z.object({
  llmToken: z.string().min(1),
  tokenExpiresAt: z.string().min(1)
});

export type SuperagentCallbackConfig = z.infer<typeof SuperagentCallbackConfigSchema>;
export type SandboxDeliveryMode = z.infer<typeof SandboxDeliveryModeSchema>;
export type SandboxRouterConnectionHint = z.infer<typeof SandboxRouterConnectionHintSchema>;
export type SandboxRouterDeliverRequest = z.infer<typeof SandboxRouterDeliverRequestSchema>;
export type SandboxRouterStopRequest = z.infer<typeof SandboxRouterStopRequestSchema>;
export type SandboxStagedAttachment = z.infer<typeof SandboxStagedAttachmentSchema>;
export type SandboxCloudConnection = z.infer<typeof SandboxCloudConnectionSchema>;
export type SandboxWorkerLaunchRequest = z.infer<typeof SandboxWorkerLaunchRequestSchema>;
export type SandboxWorkerDeliverRequest = z.infer<typeof SandboxWorkerDeliverRequestSchema>;
export type SandboxWorkerStopRequest = z.infer<typeof SandboxWorkerStopRequestSchema>;
export type SuperagentToolCallRequest = z.infer<typeof SuperagentToolCallRequestSchema>;
export type SuperagentFactEvent = z.infer<typeof SuperagentFactEventSchema>;
export type SuperagentTokenRefreshRequest = z.infer<typeof SuperagentTokenRefreshRequestSchema>;
export type SuperagentTokenRefreshResponse = z.infer<typeof SuperagentTokenRefreshResponseSchema>;
