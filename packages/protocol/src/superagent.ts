import { z } from "zod";
import type { TICKET_STATES } from "@tracking-harness/superagent-core";

type CoreTicketState = (typeof TICKET_STATES)[number];

const PROTOCOL_TICKET_STATES = [
  "person/delivery",
  "person/answer",
  "person/review",
  "person/blocked",
  "person/failed",
  "working",
  "working/queued",
  "idle",
  "completed",
  "merged",
  "closed",
  "dropped",
  "stopped"
] as const satisfies readonly [CoreTicketState, ...CoreTicketState[]];

// 编译期双向完备性校验：确保协议列表与 superagent-core TICKET_STATES 严格一一对应，且前端零运行时引入 node:crypto
type _AssertAllTicketStatesCovered = Exclude<
  CoreTicketState,
  (typeof PROTOCOL_TICKET_STATES)[number]
> extends never
  ? true
  : never;
const _ticketStateCoverageCheck: _AssertAllTicketStatesCovered = true;
void _ticketStateCoverageCheck;

/**
 * Super-agent 任务工单、结构化提问（Attention）与 Router 运行态协议契约。
 * @author ding.shichen
 */
export const BotTicketStateSchema = z.enum(PROTOCOL_TICKET_STATES);
export type BotTicketState = z.infer<typeof BotTicketStateSchema>;

export const BotRouterStateSchema = z.enum(["idle", "thinking"]);
export type BotRouterState = z.infer<typeof BotRouterStateSchema>;

export const BotAttentionKindSchema = z.enum(["question", "browser_takeover"]);
export type BotAttentionKind = z.infer<typeof BotAttentionKindSchema>;

export const BotBrowserTakeoverMetaSchema = z.object({
  leaseId: z.string().min(1),
  reason: z.enum(["captcha", "login", "mfa", "manual"]),
  url: z.string(),
  channel: z.enum(["vnc", "cdp_screencast"]).optional(),
  screenshotBase64: z.string().optional(),
  /** 为 true 时表示中控已加密暂存接管截图，前端应按当前用户权限调用受保护接口拉取，避免向群聊广播明文截图。 */
  hasScreenshot: z.boolean().optional(),
  expiresAt: z.string().optional()
});
export type BotBrowserTakeoverMeta = z.infer<typeof BotBrowserTakeoverMetaSchema>;

export const BotTicketAttentionSchema = z.object({
  id: z.string().min(1),
  kind: BotAttentionKindSchema.optional(),
  ticketId: z.string().min(1),
  ticketTitle: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().min(1),
  sessionId: z.string().min(1),
  recipientUserId: z.string().min(1).optional(),
  threadRootId: z.string().optional(),
  triggerId: z.string().optional(),
  question: z.string().min(1),
  takeover: BotBrowserTakeoverMetaSchema.optional(),
  createdAt: z.string()
});
export type BotTicketAttention = z.infer<typeof BotTicketAttentionSchema>;

export const BotTicketAssignmentSummarySchema = z.object({
  id: z.string().min(1),
  state: z.enum(["pending", "running", "ended"]),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  endedReason: z.string().optional(),
  report: z
    .object({
      state: z.enum(["progress", "waiting", "ready", "blocked", "failed", "dropped"]),
      summary: z.string(),
      at: z.string()
    })
    .optional()
});
export type BotTicketAssignmentSummary = z.infer<typeof BotTicketAssignmentSummarySchema>;

export const BotTicketPrioritySchema = z.enum(["high", "medium", "low"]);
export type BotTicketPriority = z.infer<typeof BotTicketPrioritySchema>;

export const BotTicketDependencySchema = z.object({
  ticketId: z.string().min(1),
  title: z.string().optional(),
  state: BotTicketStateSchema.optional()
});
export type BotTicketDependency = z.infer<typeof BotTicketDependencySchema>;

export const BotTicketCardSchema = z.object({
  ticketId: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().min(1),
  assigneeName: z.string().optional(),
  priority: BotTicketPrioritySchema.optional(),
  dependsOn: z.array(BotTicketDependencySchema).optional(),
  blockedReason: z.string().optional(),
  checkpointLabel: z.string().optional(),
  goalKey: z.string().optional(),
  sessionId: z.string().optional(),
  threadRootId: z.string().optional(),
  title: z.string().min(1),
  shortName: z.string().min(1),
  state: BotTicketStateSchema,
  strength: z.enum(["explicit", "inferred"]),
  canRetry: z.boolean().default(false),
  preview: z.string().default(""),
  attention: z
    .object({
      id: z.string().min(1),
      kind: BotAttentionKindSchema.optional(),
      question: z.string().min(1),
      triggerId: z.string().optional(),
      takeover: BotBrowserTakeoverMetaSchema.optional()
    })
    .optional(),
  ended: z
    .object({
      at: z.string(),
      by: z.enum(["executor", "human"]),
      outcome: z.enum(["completed", "merged", "closed", "dropped", "stopped"]),
      reason: z.string().optional()
    })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type BotTicketCard = z.infer<typeof BotTicketCardSchema>;

export const BotTicketDetailSchema = BotTicketCardSchema.extend({
  scope: z.string(),
  requestedBy: z.string(),
  originTriggerId: z.string(),
  originText: z.string().optional(),
  threads: z.array(
    z.object({
      thread: z.string(),
      label: z.string().optional(),
      threadRootId: z.string().optional(),
      context: z.boolean().optional(),
      bound: z.boolean().optional()
    })
  ),
  assignments: z.array(BotTicketAssignmentSummarySchema),
  deliveryError: z
    .object({
      error: z.string(),
      at: z.string()
    })
    .optional()
});
export type BotTicketDetail = z.infer<typeof BotTicketDetailSchema>;
