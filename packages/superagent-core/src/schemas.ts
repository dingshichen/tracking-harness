import { z } from "zod";

/**
 * Router 工具、Worker 工具与 沙箱↔中控 内部通信协议的统一 Zod Schema。
 * @author ding.shichen
 */

/** sa_read：按资源路径分页读取被截断的正文。 */
export const SaReadSchema = z.object({
  resource: z.string().min(1).max(300),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(8000).optional()
});

/** sa_route 的单条裁决。字段是否必填由 kind 在执行期再校验。 */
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

/** sa_route：一次提交 1 到 20 条裁决。 */
export const SaRouteSchema = z.object({
  decisions: z.array(SaRouteItemSchema).min(1).max(20)
});

/** sa_reply：回答、交付结果，或原样转达待人工决定的问题。 */
export const SaReplySchema = z.object({
  trigger_id: z.string().min(1).optional(),
  ticket_id: z.string().min(1).optional(),
  purpose: z.enum(["answer", "result", "attention"]),
  question: z.string().min(1).max(1000).optional(),
  text: z.string().min(1).max(2000)
});

/** sa_ticket_note：给进行中的工单追加备注。 */
export const SaTicketNoteSchema = z.object({
  ticket_id: z.string().min(1),
  text: z.string().min(1).max(600)
});

/** 只携带工单 ID 的请求，用于查状态或重试。 */
export const SaTicketIdSchema = z.object({
  ticket_id: z.string().min(1)
});

/** 人工取消对某个话题的订阅。 */
export const SaThreadUnsubscribeSchema = z.object({
  thread: z.string().min(1)
});

/** 登记例行任务。cron、延迟分钟数和绝对时间三选一。 */
export const SaRoutineScheduleSchema = z.object({
  trigger_id: z.string().min(1),
  name: z.string().min(1).max(80),
  prompt: z.string().min(1).max(4000),
  schedule_cron: z.string().min(1).max(120).optional(),
  schedule_timezone: z.string().min(1).max(64).optional(),
  delay_minutes: z.number().positive().max(43_200).optional(),
  run_at: z.string().min(1).max(80).optional()
});

/** 取消一个例行任务。 */
export const SaRoutineCancelSchema = z.object({
  routine_id: z.string().min(1)
});

/** 覆盖 Bot 的长期记忆正文。 */
export const SaMemoryUpdateSchema = z.object({
  content: z.string().max(4000)
});

// --- Worker 工具 ---

/** sa_ack：Worker 对一条人类消息发送接单确认。 */
export const SaAckSchema = z.object({
  trigger_id: z.string().min(1),
  text: z.string().min(1).max(500)
});

/** sa_report：Worker 汇报进度、就绪、受阻、失败或放弃。 */
export const SaReportSchema = z.object({
  state: z.enum(["progress", "ready", "blocked", "failed", "dropped"]),
  summary: z.string().min(1).max(8000),
  human_action: z.string().max(1000).nullable().optional(),
  question_for_trigger_id: z.string().min(1).optional(),
  reply_to_trigger_id: z.string().min(1).optional(),
  deliverables: z
    .array(
      z.object({
        path: z.string().min(1).max(500).describe("已写入磁盘的交付文件路径（相对当前任务目录或 /work/<shortName>/...）"),
        deliverable_id: z.string().min(1).max(120).optional().describe("同一交付物跨版本修订时复用的稳定标识"),
        title: z.string().min(1).max(200).optional().describe("展示在资料库中的可选标题")
      })
    )
    .max(20)
    .optional()
    .describe("state='ready' 时本任务产出给用户查看或打开的文件列表；凡用户要求创建/写入的文件均应在此申报")
});

/** sa_handback：Worker 把超出范围的消息交回 Router。 */
export const SaHandbackSchema = z.object({
  trigger_id: z.string().min(1),
  reason: z.string().min(1).max(300)
});

/** Worker 声明某订阅话题与当前任务无关。 */
export const SaThreadUnrelatedSchema = z.object({
  thread: z.string().min(1),
  reason: z.string().min(1).max(300)
});

/** Worker 申请把某个话题作为只读上下文继续关注。 */
export const SaThreadFollowSchema = z.object({
  thread: z.string().min(1),
  reason: z.string().min(1).max(300)
});

/** 启动后台 shell 或子代理。 */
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

/** 停止一个后台任务。 */
export const BgStopSchema = z.object({
  job_id: z.string().min(1)
});

// --- 沙箱 ↔ 中控 内部 HTTP 负载 ---

/** 沙箱回调中控所需的地址、令牌和 Bot 身份。令牌只在内部传输。 */
export const SuperagentCallbackConfigSchema = z.object({
  baseUrl: z.string().min(1),
  token: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().min(1),
  botInstructions: z.string().default(""),
  botMemory: z.string().default("")
});

/** 向会话投递文本的方式：插话、排队或注入。 */
export const SandboxDeliveryModeSchema = z.enum(["steer", "queue", "inject"]);

/**
 * 向 Router 声明当前 Bot 已共享的云端连接只读摘要（私聊与群聊一致生效；严禁含令牌、密钥或内部端点）。
 * @author ding.shichen
 */
export const SandboxRouterConnectionHintSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  accountLabel: z.string().min(1).optional()
});

/** 中控请求沙箱把一条消息投递给常驻 Router。 */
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

/** 中控请求沙箱停止 Router 上的一轮评估或整个会话。 */
export const SandboxRouterStopRequestSchema = z.object({
  botId: z.string().min(1),
  sessionId: z.string().min(1).default("sa-router"),
  evalIds: z.array(z.string().min(1)).optional(),
  chatSessionId: z.string().min(1).optional(),
  reason: z.string().optional()
});

/** 已暂存、待注入沙箱的附件。支持中控库表 Base64 投递或已授权的 Bot 沙箱根目录上传文件复制。 */
export const SandboxStagedAttachmentSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    localPath: z.string().min(1),
    mimeType: z.string().optional(),
    contentBase64: z.string().optional(),
    sandboxSourcePath: z.string().min(1).optional()
  })
  .refine(
    (v) => v.contentBase64 !== undefined || v.sandboxSourcePath !== undefined,
    { message: "Attachment must provide either contentBase64 or sandboxSourcePath" }
  );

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

/** 中控请求沙箱为一条派工启动独立 Worker。 */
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

/** 中控请求沙箱把后续输入投递给已运行的 Worker。 */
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

/** 中控请求沙箱停止 Worker。keepInbox 为 true 时保留收件箱。 */
export const SandboxWorkerStopRequestSchema = z.object({
  botId: z.string().min(1),
  ticketId: z.string().min(1),
  assignmentId: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  reason: z.string().optional(),
  keepInbox: z.boolean().optional()
});

/** 中控请求沙箱恢复因浏览器人工接管挂起的 Worker。 */
export const SandboxWorkerTakeoverResolveRequestSchema = z.object({
  botId: z.string().min(1),
  ticketId: z.string().min(1),
  leaseId: z.string().min(1),
  resolution: z.enum(["resumed", "aborted"]),
  note: z.string().max(1000).optional()
});

/** 沙箱把 Router 或 Worker 的工具调用回传中控执行。 */
export const SuperagentToolCallRequestSchema = z.object({
  role: z.enum(["router", "worker"]),
  ticketId: z.string().min(1).optional(),
  assignmentId: z.string().min(1).optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({})
});

/** 沙箱上报的执行事实：派工、投递、轮次、文件和产物。 */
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

/** 沙箱按 Router 或 Worker 身份申请刷新模型令牌。 */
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

/** 刷新后的模型令牌及其过期时间。 */
export const SuperagentTokenRefreshResponseSchema = z.object({
  llmToken: z.string().min(1),
  tokenExpiresAt: z.string().min(1)
});

/** 由对应 Schema 推导的协议类型。 */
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
export type SandboxWorkerTakeoverResolveRequest = z.infer<typeof SandboxWorkerTakeoverResolveRequestSchema>;
export type SuperagentToolCallRequest = z.infer<typeof SuperagentToolCallRequestSchema>;
export type SuperagentFactEvent = z.infer<typeof SuperagentFactEventSchema>;
export type SuperagentTokenRefreshRequest = z.infer<typeof SuperagentTokenRefreshRequestSchema>;
export type SuperagentTokenRefreshResponse = z.infer<typeof SuperagentTokenRefreshResponseSchema>;
